/**
 * TAFSD-663: the Defaulters report counts only billed fees. A fee that was
 * never put on a voucher (NOT_ISSUED) is not a default, even when its
 * fee_date has passed — e.g. December fees after a bulk job's vouchers are
 * deleted, or a student held back from a run.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { FEE, issueVoucher, seedSchool, STUDENT, USERS, YEAR } from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
});

afterAll(async () => {
    await app?.close();
});

const fee = (studentId: number, month: number, amount: number, over: Partial<Prisma.student_feesUncheckedCreateInput> = {}) =>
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
            ...over,
        },
    });

/**
 * A1: September and October 18,995 each, billed on one unpaid voucher that
 * carries September as an arrear (one Rs 1,000 surcharge), so A1 is a
 * one-month ARREARS defaulter. November and December 18,995 each, never billed.
 */
beforeAll(async () => {
    await seedSchool(prisma);
    const sep = await fee(STUDENT.A1, 9, 18995);
    const oct = await fee(STUDENT.A1, 10, 18995);
    const voucherId = await issueVoucher(prisma, STUDENT.A1, [sep.id, oct.id]);
    await prisma.vouchers.update({ where: { id: voucherId }, data: { fee_date: new Date('2026-10-01') } });
    await prisma.voucher_arrear_surcharges.create({
        data: {
            voucher_id: voucherId,
            arrear_fee_date: new Date('2026-09-01'),
            arrear_month: 9,
            arrear_year: YEAR,
            amount: new Prisma.Decimal(1000),
        },
    });
    await fee(STUDENT.A1, 11, 18995);
    await fee(STUDENT.A1, 12, 18995);
});

const PATH = '/financial-reports/defaulters?as_of_date=2026-12-04';

describe('Defaulters report leaves out fees that were never billed (TAFSD-663)', () => {
    it('counts the billed September and October fees only', async () => {
        const res = await client(app, tokenFor(jwt, USERS.admin)).get(`${PATH}&cc=${STUDENT.A1}`);
        expect(res.status).toBe(200);
        const rows = res.body.data.items;
        expect(rows).toHaveLength(1);
        expect(rows[0].category).toBe('ARREARS');
        expect(rows[0].arrears_outstanding).toBe(37990);
        expect(res.body.data.totals.arrears_outstanding).toBe(37990);
    });

    it('a month holding only unbilled fees does not match the arrear-month filter', async () => {
        const nov = await client(app, tokenFor(jwt, USERS.admin)).get(`${PATH}&cc=${STUDENT.A1}&arrear_month=2026-11`);
        expect(nov.status).toBe(200);
        expect(nov.body.data.items).toHaveLength(0);

        const sep = await client(app, tokenFor(jwt, USERS.admin)).get(`${PATH}&cc=${STUDENT.A1}&arrear_month=2026-09`);
        expect(sep.body.data.items).toHaveLength(1);
        expect(sep.body.data.items[0].arrear_month_owed).toBe(18995);
    });
});

/**
 * TAFSD-764: the same student, as the report now shows them. Last billed for
 * October (the unpaid voucher), November and December due but never billed, and
 * every unpaid month together: September (the arrear) + October + November +
 * December. The defaulting amount still counts billed fees only.
 */
describe('Defaulters report shows when a student was last billed (TAFSD-764)', () => {
    it('reports last billed, months not billed yet and total months unpaid', async () => {
        const res = await client(app, tokenFor(jwt, USERS.admin)).get(`${PATH}&cc=${STUDENT.A1}`);
        expect(res.status).toBe(200);
        const [row] = res.body.data.items;
        expect(row.months_behind).toBe(1);
        expect(row.last_billed_month).toBe('2026-10');
        expect(row.last_billed_label).toBe('Oct 26');
        expect(row.current_month_unpaid).toBe(true);
        expect(row.not_billed_months).toEqual(['2026-11', '2026-12']);
        expect(row.not_billed_labels).toEqual(['Nov 26', 'Dec 26']);
        expect(row.not_billed_amount).toBe(37990);
        expect(row.months_unpaid_total).toBe(4);
        expect(row.arrears_outstanding).toBe(37990);
    });

    it('filters by last billed month, several at once', async () => {
        const oct = await client(app, tokenFor(jwt, USERS.admin)).get(`${PATH}&cc=${STUDENT.A1}&last_billed_month=2026-10`);
        expect(oct.status).toBe(200);
        expect(oct.body.data.items).toHaveLength(1);

        const novDec = await client(app, tokenFor(jwt, USERS.admin)).get(
            `${PATH}&cc=${STUDENT.A1}&last_billed_month=2026-11,2026-12`,
        );
        expect(novDec.status).toBe(200);
        expect(novDec.body.data.items).toHaveLength(0);

        const bad = await client(app, tokenFor(jwt, USERS.admin)).get(`${PATH}&last_billed_month=October`);
        expect(bad.status).toBe(400);
    });

    it('sorts by total months unpaid and by last billed', async () => {
        for (const sort of ['months_unpaid_total', 'last_billed']) {
            const res = await client(app, tokenFor(jwt, USERS.admin)).get(`${PATH}&sort_by=${sort}`);
            expect(res.status).toBe(200);
        }
    });

    it('exports the billing columns and groups by last billed month', async () => {
        const res = await client(app, tokenFor(jwt, USERS.admin)).get(
            `/financial-reports/defaulters/export?as_of_date=2026-12-04&cc=${STUDENT.A1}&format=csv&group_by=last_billed&columns=cc,last_billed,not_billed,months_unpaid,amount`,
        );
        expect(res.status).toBe(200);
        const text = (res.text ?? Buffer.from(res.body).toString('utf8')).replace('﻿', '');
        const [header, first] = text.split('\n');
        expect(header).toBe('Campus,Group,C.C.,Last Billed,Not Billed Yet,Months Unpaid,Defaulting Amount');
        expect(first).toContain(`LAST BILLED OCT 26,${STUDENT.A1},OCT 26,"NOV 26, DEC 26 (37990)",4,37990`);
    });
});
