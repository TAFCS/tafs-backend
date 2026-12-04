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
