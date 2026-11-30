/**
 * TAFSD-585: two copies of one UBL payment at the same moment book it once.
 *
 * UBL resends a bill payment when its first request times out, often while
 * that first request is still running. Both used to pass the duplicate check
 * before either had booked, because the only unique key (the transaction log)
 * was written after the deposit. The log row is now claimed before booking.
 *
 * Over HTTP against the throwaway database: five identical payments fired
 * together. Exactly one books (00); the others answer 08 with the same receipt.
 */
import type { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp } from './helpers/app';
import { FEE, STUDENT, YEAR, issueVoucher, seedSchool } from './helpers/fixtures';

const AMOUNT = 18995;
const AUTH = { 'x-ubl-user': 'ubl-db-suite', 'x-ubl-password': 'ubl-db-suite-pass' };

let app: INestApplication;
let prisma: PrismaService;
let voucherId: number;

beforeAll(async () => {
    ({ app, prisma } = await bootApp());
    await seedSchool(prisma);
    // seedSchool's reset leaves the UBL log alone; a row from an earlier run would answer 08.
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "ubl_transactions" RESTART IDENTITY');
    // helpers/env.ts blanks the bank keys; the service reads them per request.
    process.env.UBL_SERVICE_USER_ID = AUTH['x-ubl-user'];
    process.env.UBL_SERVICE_PASSWORD = AUTH['x-ubl-password'];

    const fee = await prisma.student_fees.create({
        data: {
            student_id: STUDENT.A1,
            fee_type_id: FEE.MTF,
            academic_year: YEAR,
            target_month: 11,
            month: 11,
            fee_date: new Date('2026-11-01'),
            amount_before_discount: new Prisma.Decimal(AMOUNT),
            amount: new Prisma.Decimal(AMOUNT),
            term_start_month: 8,
        },
    });
    voucherId = await issueVoucher(prisma, STUDENT.A1, [fee.id]);
    await prisma.vouchers.update({
        where: { id: voucherId },
        data: {
            voucher_number: String(voucherId),
            released_to_parent_at: new Date('2026-11-01'), // UBL only sees released vouchers
            issue_date: new Date('2026-11-01'),
            due_date: new Date('2099-12-01'),
            validity_date: new Date('2099-12-31'),
            total_payable_before_due: new Prisma.Decimal(AMOUNT),
            total_payable_after_due: new Prisma.Decimal(AMOUNT),
        },
    });
});

afterAll(async () => {
    // ubl_transactions has no FK to students, so no other suite's reset clears this
    // row, and a UBL payment on record blocks the hard-delete specs for this student.
    await prisma?.ubl_transactions.deleteMany({ where: { transaction_id: 'UBL-DBSUITE-585' } });
    process.env.UBL_SERVICE_USER_ID = '';
    process.env.UBL_SERVICE_PASSWORD = '';
    await app?.close();
});

const pay = () =>
    request(app.getHttpServer())
        .post('/api/v1/ubl/bill-payment')
        .set(AUTH)
        .send({
            consumer_number: String(STUDENT.A1),
            transaction_id: 'UBL-DBSUITE-585',
            amount: AMOUNT,
            channel: 'OTC',
            payment_method: 'CASH',
            transaction_datetime: new Date().toISOString(),
        });

describe('UBL bill payment sent several times at once', () => {
    it('books once; every other copy answers 08 with the same receipt', async () => {
        const replies = (await Promise.all([pay(), pay(), pay(), pay(), pay()])).map((r) => {
            expect(r.status).toBe(200);
            return r.body;
        });

        const codes = replies.map((b) => b.response_code).sort();
        expect(codes).toEqual(['00', '08', '08', '08', '08']);

        const deposits = await prisma.deposits.findMany({ where: { payment_method: 'ubl', reference_number: 'UBL-DBSUITE-585' } });
        expect(deposits).toHaveLength(1);
        const receipt = String(deposits[0].id);
        expect(replies.every((b) => b.tafs_receipt_id === receipt)).toBe(true);
        expect(Number(deposits[0].total_amount)).toBe(AMOUNT);

        const log = await prisma.ubl_transactions.findMany({ where: { transaction_id: 'UBL-DBSUITE-585' } });
        expect(log).toHaveLength(1);
        expect(log[0].deposit_id).toBe(deposits[0].id);

        const voucher = await prisma.vouchers.findUniqueOrThrow({ where: { id: voucherId } });
        expect(voucher.status).toBe('PAID');
    });

    it('answers a later retry 08 with the same receipt and books nothing more', async () => {
        const before = await prisma.deposits.count();
        const res = await pay();
        expect(res.body.response_code).toBe('08');
        const deposit = await prisma.deposits.findFirstOrThrow({ where: { reference_number: 'UBL-DBSUITE-585' } });
        expect(res.body.tafs_receipt_id).toBe(String(deposit.id));
        expect(await prisma.deposits.count()).toBe(before);
    });
});
