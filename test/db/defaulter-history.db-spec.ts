/**
 * TAFSD-675: saved Defaulters lists, each with its exact time, and what changed
 * between two. Three lists are saved with the builder the nightly cron uses,
 * the data changed in between, then read back over HTTP.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import type request from 'supertest';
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

const capture = async (takenAt: string, source: 'backup' | 'nightly') => {
    const at = new Date(takenAt);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(at);
    return writeDefaulterSnapshot(prisma, { takenAt: at, source, backupKey: source === 'backup' ? `backups/test-${takenAt}` : null }, await buildDefaulterSnapshotRows(prisma, day));
};

let a2Voucher: number;
let run15: number; // 15 Nov, 4:00 PM backup
let run18pm: number; // 18 Nov, 4:00 PM backup
let run18night: number; // 18 Nov, 11:30 PM nightly

beforeAll(async () => {
    await seedSchool(prisma);
    await prisma.$executeRawUnsafe('TRUNCATE TABLE defaulter_snapshots, defaulter_snapshot_runs RESTART IDENTITY');

    // 15 Nov: A1 owes September as an arrear; A2's one bill has expired unpaid.
    await arrearsDefaulter(STUDENT.A1);
    const nov = await fee(STUDENT.A2, 10, 18995);
    a2Voucher = await issueVoucher(prisma, STUDENT.A2, [nov.id]);
    await prisma.vouchers.update({ where: { id: a2Voucher }, data: { status: 'EXPIRED' } });
    run15 = (await capture('2026-11-15T11:00:12Z', 'backup')).runId;

    // 18 Nov afternoon: A2 paid up; B1 (campus B) fell behind.
    await prisma.vouchers.update({ where: { id: a2Voucher }, data: { status: 'PAID' } });
    await prisma.student_fees.updateMany({ where: { student_id: STUDENT.A2 }, data: { status: 'PAID', amount_paid: 18995 } });
    await arrearsDefaulter(STUDENT.B1);
    run18pm = (await capture('2026-11-18T11:00:30Z', 'backup')).runId;

    // 18 Nov evening: A1 paid 5,000 towards September.
    await prisma.student_fees.updateMany({ where: { student_id: STUDENT.A1, month: 9 }, data: { amount_paid: 5000, status: 'PARTIALLY_PAID' } });
    run18night = (await capture('2026-11-18T18:30:00Z', 'nightly')).runId;
});

const admin = () => client(app, tokenFor(jwt, USERS.admin));
const ids = (items: Array<{ student_id: number }>) => items.map((r) => r.student_id).sort();

const binary = (r: request.Test) =>
    r.buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

describe('Saved defaulter lists, each with its exact time (TAFSD-675)', () => {
    it('lists every saved list by Pakistan day, oldest first', async () => {
        const res = await admin().get('/financial-reports/defaulters/snapshots');
        expect(res.status).toBe(200);
        expect(res.body.data.set_up).toBe(true);
        expect(res.body.data.days).toEqual([
            { date: '2026-11-15', snapshots: [{ id: run15, taken_at: '2026-11-15T11:00:00.000Z', source: 'backup', row_count: 2 }] },
            {
                date: '2026-11-18',
                snapshots: [
                    { id: run18pm, taken_at: '2026-11-18T11:00:00.000Z', source: 'backup', row_count: 2 },
                    { id: run18night, taken_at: '2026-11-18T18:30:00.000Z', source: 'nightly', row_count: 2 },
                ],
            },
        ]);
    });

    it('saving the same moment again replaces it, never doubles it', async () => {
        const again = await capture('2026-11-18T18:30:00Z', 'nightly');
        expect(again.runId).toBe(run18night);
        expect(await prisma.defaulter_snapshot_runs.count()).toBe(3);
        expect(await prisma.defaulter_snapshots.count({ where: { run_id: run18night } })).toBe(2);
    });

    it('reads one saved list by id', async () => {
        const res = await admin().get(`/financial-reports/defaulters/as-of?snapshot_id=${run15}`);
        expect(res.status).toBe(200);
        const d = res.body.data;
        expect(d).toMatchObject({ snapshot_id: run15, date: '2026-11-15', taken_at: '2026-11-15T11:00:00.000Z', source: 'backup' });
        expect(ids(d.items)).toEqual([STUDENT.A1, STUDENT.A2]);
        const a1 = d.items.find((r: { student_id: number }) => r.student_id === STUDENT.A1);
        expect(a1).toMatchObject({
            category: 'ARREARS',
            months_behind: 1,
            arrear_months: ['2026-09'],
            arrears_outstanding: 37990,
            lps: 1000,
            severity: 'WATCH',
        });
        expect(d.totals).toEqual({ students: 2, arrears_outstanding: 37990 + 18995, lps: 1000 });
    });

    it('a past date without an id is the latest list saved that day', async () => {
        const res = await admin().get('/financial-reports/defaulters/as-of?date=2026-11-18');
        expect(res.body.data).toMatchObject({ snapshot_id: run18night, source: 'nightly' });
        const a1 = res.body.data.items.find((r: { student_id: number }) => r.student_id === STUDENT.A1);
        expect(a1.arrears_outstanding).toBe(37990 - 5000);
    });

    it('filters a saved list on the stored row', async () => {
        const res = await admin().get(`/financial-reports/defaulters/as-of?snapshot_id=${run18pm}&campus_id=${CAMPUS_B}`);
        expect(ids(res.body.data.items)).toEqual([STUDENT.B1]);
        const expired = await admin().get(`/financial-reports/defaulters/as-of?snapshot_id=${run15}&category=EXPIRING`);
        expect(ids(expired.body.data.items)).toEqual([STUDENT.A2]);
    });

    it('a day with nothing saved, or an unknown id, is a plain 404', async () => {
        const res = await admin().get('/financial-reports/defaulters/as-of?date=2026-11-16');
        expect(res.status).toBe(404);
        expect(res.body.message).toMatch(/No defaulter list was saved for 16 Nov 2026/);
        expect((await admin().get('/financial-reports/defaulters/as-of?snapshot_id=99999')).status).toBe(404);
    });

    it('no id and no date is the live list', async () => {
        const res = await admin().get('/financial-reports/defaulters/as-of');
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ snapshot_id: null, source: 'live' });
        expect(ids(res.body.data.items)).toEqual([STUDENT.A1, STUDENT.B1]);
    });

    it('exports with the exact time and where the list came from', async () => {
        const res = await binary(admin().get(`/financial-reports/defaulters/as-of/export?snapshot_id=${run15}`));
        expect(res.status).toBe(200);
        expect(res.headers['content-disposition']).toContain('defaulters-as-of-2026-11-15-1600.xlsx');
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(res.body as Buffer);
        const ws = wb.worksheets[0];
        expect(String(ws.getCell('A1').value)).toBe('AS OF 15 NOV 2026, 4:00 PM');
        expect(String(ws.getCell('A2').value)).toBe('FROM THE 4:00 PM BACKUP');
    });

    it('exports CSV', async () => {
        const res = await admin().get(`/financial-reports/defaulters/as-of/export?snapshot_id=${run15}&format=csv`);
        expect(res.status).toBe(200);
        expect(res.text.split('\r\n')[0]).toContain('Arrears outstanding');
        expect(res.text).toContain('Sep 26');
    });
});

describe('Compare two saved lists (TAFSD-675)', () => {
    it('by id: became, cleared and changed, with both lists named', async () => {
        const res = await admin().get(`/financial-reports/defaulters/compare?from_id=${run15}&to_id=${run18pm}`);
        expect(res.status).toBe(200);
        const d = res.body.data;
        expect(d.from).toEqual({ snapshot_id: run15, date: '2026-11-15', taken_at: '2026-11-15T11:00:00.000Z', source: 'backup' });
        expect(d.to).toMatchObject({ snapshot_id: run18pm, source: 'backup' });
        expect(ids(d.became)).toEqual([STUDENT.B1]);
        expect(ids(d.cleared)).toEqual([STUDENT.A2]);
        expect(d.changed).toEqual([]);
        expect(d.totals).toEqual({ became: 1, cleared: 1, changed: 0, net_arrears_change: 37990 - 18995 });
    });

    it('by date: each side is the latest list of its day', async () => {
        const res = await admin().get('/financial-reports/defaulters/compare?from=2026-11-15&to=2026-11-18');
        const d = res.body.data;
        expect(d.to.snapshot_id).toBe(run18night);
        expect(ids(d.changed)).toEqual([STUDENT.A1]);
        expect(d.changed[0].arrears_change).toBe(-5000);
    });

    it('refuses the lists the wrong way round, or a missing side', async () => {
        expect((await admin().get(`/financial-reports/defaulters/compare?from_id=${run18pm}&to_id=${run15}`)).status).toBe(400);
        expect((await admin().get(`/financial-reports/defaulters/compare?from_id=${run15}`)).status).toBe(400);
    });

    it('exports three sheets naming both exact times', async () => {
        const res = await binary(admin().get(`/financial-reports/defaulters/compare/export?from_id=${run15}&to_id=${run18night}`));
        expect(res.status).toBe(200);
        expect(res.headers['content-disposition']).toContain('defaulters-compare-2026-11-15-1600-to-2026-11-18-2330.xlsx');
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(res.body as Buffer);
        expect(wb.worksheets.map((w) => w.name)).toEqual(['Became defaulters', 'Cleared', 'Amount changed']);
        const ws = wb.getWorksheet('Became defaulters')!;
        expect(String(ws.getCell('A1').value)).toContain('(1)');
        expect(String(ws.getCell('A2').value)).toBe(
            '15 NOV 2026, 4:00 PM (FROM THE 4:00 PM BACKUP) COMPARED WITH 18 NOV 2026, 11:30 PM (SAVED NIGHTLY)',
        );
    });
});
