/**
 * TAFSD-675: the Defaulters list as it stood on a past day, and what changed
 * between two days. Two days are captured with the same builder the nightly
 * cron uses, with the data changed in between, then read back over HTTP.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import type { PrismaService } from '../../prisma/prisma.service';
import { buildDefaulterSnapshotRows, writeDefaulterSnapshot } from '../../src/modules/financial-reports/defaulter-history';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_B, FEE, issueVoucher, seedSchool, STUDENT, USERS, YEAR } from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
});

afterAll(async () => {
    await app?.close();
});

const fee = (studentId: number, month: number, amount: number) =>
    prisma.student_fees.create({
        data: {
            student_id: studentId,
            fee_type_id: FEE.MTF,
            academic_year: YEAR,
            target_month: month,
            month,
            fee_date: new Date(`2026-${String(month).padStart(2, '0')}-01`),
            amount: new Prisma.Decimal(amount),
            status: 'NOT_ISSUED',
            term_start_month: 8,
        },
    });

/** A voucher carrying September as an arrear: a one-month ARREARS defaulter. */
async function arrearsDefaulter(studentId: number) {
    const sep = await fee(studentId, 9, 18995);
    const oct = await fee(studentId, 10, 18995);
    const voucherId = await issueVoucher(prisma, studentId, [sep.id, oct.id]);
    await prisma.voucher_arrear_surcharges.create({
        data: {
            voucher_id: voucherId,
            arrear_fee_date: new Date('2026-09-01'),
            arrear_month: 9,
            arrear_year: YEAR,
            amount: new Prisma.Decimal(1000),
        },
    });
    return voucherId;
}

const capture = async (day: string) =>
    writeDefaulterSnapshot(prisma, day, await buildDefaulterSnapshotRows(prisma, day), 'manual');

let a2Voucher: number;

beforeAll(async () => {
    await seedSchool(prisma);
    await prisma.$executeRawUnsafe('TRUNCATE TABLE defaulter_snapshots, defaulter_snapshot_runs');

    // 15 Nov: A1 owes September as an arrear; A2's one bill has expired unpaid.
    await arrearsDefaulter(STUDENT.A1);
    const nov = await fee(STUDENT.A2, 10, 18995);
    a2Voucher = await issueVoucher(prisma, STUDENT.A2, [nov.id]);
    await prisma.vouchers.update({ where: { id: a2Voucher }, data: { status: 'EXPIRED' } });
    expect(await capture('2026-11-15')).toBe(2);

    // 18 Nov: A2 paid up; B1 (campus B) fell behind.
    await prisma.vouchers.update({ where: { id: a2Voucher }, data: { status: 'PAID' } });
    await prisma.student_fees.updateMany({ where: { student_id: STUDENT.A2 }, data: { status: 'PAID', amount_paid: 18995 } });
    await arrearsDefaulter(STUDENT.B1);
    expect(await capture('2026-11-18')).toBe(2);
});

const admin = () => client(app, tokenFor(jwt, USERS.admin));

describe('Defaulters as of a past day (TAFSD-675)', () => {
    it('lists the captured days', async () => {
        const res = await admin().get('/financial-reports/defaulters/snapshot-dates');
        expect(res.status).toBe(200);
        expect(res.body.data.dates).toEqual([
            { date: '2026-11-15', row_count: 2, source: 'manual' },
            { date: '2026-11-18', row_count: 2, source: 'manual' },
        ]);
        expect(res.body.data.first).toBe('2026-11-15');
    });

    it('reads a past day from the snapshot, not from today', async () => {
        const res = await admin().get('/financial-reports/defaulters/as-of?date=2026-11-15');
        expect(res.status).toBe(200);
        expect(res.body.data.source).toBe('snapshot');
        const items = res.body.data.items;
        expect(items.map((r: { student_id: number }) => r.student_id).sort()).toEqual([STUDENT.A1, STUDENT.A2]);
        const a1 = items.find((r: { student_id: number }) => r.student_id === STUDENT.A1);
        expect(a1).toMatchObject({
            category: 'ARREARS',
            months_behind: 1,
            arrear_months: ['2026-09'],
            arrears_outstanding: 37990,
            lps: 1000,
            severity: 'WATCH',
        });
        expect(res.body.data.totals).toEqual({ students: 2, arrears_outstanding: 37990 + 18995, lps: 1000 });
    });

    it('filters a past day on the stored row', async () => {
        const res = await admin().get(`/financial-reports/defaulters/as-of?date=2026-11-18&campus_id=${CAMPUS_B}`);
        expect(res.body.data.items.map((r: { student_id: number }) => r.student_id)).toEqual([STUDENT.B1]);
        const expired = await admin().get('/financial-reports/defaulters/as-of?date=2026-11-15&category=EXPIRING');
        expect(expired.body.data.items.map((r: { student_id: number }) => r.student_id)).toEqual([STUDENT.A2]);
    });

    it('a day that was never captured is a plain 404', async () => {
        const res = await admin().get('/financial-reports/defaulters/as-of?date=2026-11-16');
        expect(res.status).toBe(404);
        expect(res.body.message).toMatch(/No defaulter list was saved for 16 Nov 2026/);
    });

    it('no date is the live list', async () => {
        const res = await admin().get('/financial-reports/defaulters/as-of');
        expect(res.status).toBe(200);
        expect(res.body.data.source).toBe('live');
        expect(res.body.data.items.map((r: { student_id: number }) => r.student_id).sort()).toEqual([STUDENT.A1, STUDENT.B1]);
    });
});

describe('Compare two days (TAFSD-675)', () => {
    it('splits into became, cleared and changed', async () => {
        const res = await admin().get('/financial-reports/defaulters/compare?from=2026-11-15&to=2026-11-18');
        expect(res.status).toBe(200);
        const d = res.body.data;
        expect(d.became.map((c: { student_id: number }) => c.student_id)).toEqual([STUDENT.B1]);
        expect(d.cleared.map((c: { student_id: number }) => c.student_id)).toEqual([STUDENT.A2]);
        expect(d.changed).toEqual([]);
        expect(d.totals).toEqual({ became: 1, cleared: 1, changed: 0, net_arrears_change: 37990 - 18995 });
    });

    it('refuses dates the wrong way round', async () => {
        const res = await admin().get('/financial-reports/defaulters/compare?from=2026-11-18&to=2026-11-15');
        expect(res.status).toBe(400);
    });

    it('exports three sheets', async () => {
        const res = await admin()
            .get('/financial-reports/defaulters/compare/export?from=2026-11-15&to=2026-11-18')
            .buffer(true)
            .parse((r, cb) => {
                const chunks: Buffer[] = [];
                r.on('data', (c: Buffer) => chunks.push(c));
                r.on('end', () => cb(null, Buffer.concat(chunks)));
            });
        expect(res.status).toBe(200);
        expect(res.headers['content-disposition']).toContain('defaulters-compare-2026-11-15-to-2026-11-18.xlsx');
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(res.body as Buffer);
        expect(wb.worksheets.map((w) => w.name)).toEqual(['Became defaulters', 'Cleared', 'Amount changed']);
        expect(String(wb.getWorksheet('Became defaulters')!.getCell('A1').value)).toContain('(1)');
    });

    it('exports the as-of list as CSV', async () => {
        const res = await admin().get('/financial-reports/defaulters/as-of/export?date=2026-11-15&format=csv');
        expect(res.status).toBe(200);
        expect(res.text.split('\r\n')[0]).toContain('Arrears outstanding');
        expect(res.text).toContain('Sep 26');
    });
});
