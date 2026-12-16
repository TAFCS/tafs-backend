/**
 * TAFSD-771: every request UBL makes to the bill inquiry / payment API leaves
 * a row in ubl_api_logs with what TAFS answered: successes, "no voucher" (02),
 * bad credentials and validation failures alike. Credentials are never stored,
 * and Financial Reports → UBL lists the rows to someone who sees every campus.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { FEE, STUDENT, USERS, YEAR, issueVoucher, seedSchool } from './helpers/fixtures';

const AUTH = { 'x-ubl-user': 'ubl-log-suite', 'x-ubl-password': 'ubl-log-suite-pass' };
const TX = 'UBL-DBSUITE-771';
const AMOUNT = 1500;
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "ubl_api_logs" RESTART IDENTITY');
    await prisma.ubl_transactions.deleteMany({ where: { transaction_id: TX } });
    process.env.UBL_SERVICE_USER_ID = AUTH['x-ubl-user'];
    process.env.UBL_SERVICE_PASSWORD = AUTH['x-ubl-password'];

    const fee = await prisma.student_fees.create({
        data: {
            student_id: STUDENT.A2,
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
    const voucherId = await issueVoucher(prisma, STUDENT.A2, [fee.id]);
    await prisma.vouchers.update({
        where: { id: voucherId },
        data: {
            voucher_number: String(voucherId),
            released_to_parent_at: new Date('2026-11-01'),
            issue_date: new Date('2026-11-01'),
            due_date: new Date('2099-12-01'),
            validity_date: new Date('2099-12-31'),
            total_payable_before_due: new Prisma.Decimal(AMOUNT),
            total_payable_after_due: new Prisma.Decimal(AMOUNT),
        },
    });
});

afterAll(async () => {
    await prisma?.ubl_transactions.deleteMany({ where: { transaction_id: TX } });
    process.env.UBL_SERVICE_USER_ID = '';
    process.env.UBL_SERVICE_PASSWORD = '';
    await app?.close();
});

const server = () => app.getHttpServer();

/** The row is written just after the reply goes out; wait for it. */
async function logRows(expected: number) {
    for (let i = 0; i < 50; i++) {
        const rows = await prisma.ubl_api_logs.findMany({ orderBy: { id: 'asc' } });
        if (rows.length >= expected) return rows;
        await new Promise((r) => setTimeout(r, 50));
    }
    return prisma.ubl_api_logs.findMany({ orderBy: { id: 'asc' } });
}

describe('UBL API log', () => {
    it('logs each request with the code TAFS answered, and never the password', async () => {
        const noVoucher = await request(server()).get(`/api/v1/ubl/bill-inquiry?consumer_number=0${STUDENT.A1}`).set(AUTH);
        expect(noVoucher.body.response_code).toBe('02');

        const ok = await request(server()).get(`/api/v1/ubl/bill-inquiry?consumer_number=${STUDENT.A2}`).set(AUTH);
        expect(ok.body.response_code).toBe('00');

        const badCreds = await request(server())
            .get(`/api/v1/ubl/bill-inquiry?consumer_number=${STUDENT.A2}`)
            .set({ 'x-ubl-user': AUTH['x-ubl-user'], 'x-ubl-password': 'wrong-pass-771' });
        expect(badCreds.body.response_code).toBe('10');

        const invalid = await request(server()).get('/api/v1/ubl/bill-inquiry?consumer_number=abc').set(AUTH);
        expect(invalid.status).toBe(400);

        const paid = await request(server()).post('/api/v1/ubl/bill-payment').set(AUTH).send({
            consumer_number: String(STUDENT.A2),
            transaction_id: TX,
            amount: AMOUNT,
            channel: 'OTC',
            payment_method: 'CASH',
            transaction_datetime: new Date().toISOString(),
        });
        expect(paid.body.response_code).toBe('00');

        const rows = await logRows(5);
        expect(rows).toHaveLength(5);
        expect(rows.map((r) => [r.endpoint, r.method, r.http_status, r.response_code, r.consumer_number])).toEqual([
            ['bill-inquiry', 'GET', 200, '02', `0${STUDENT.A1}`],
            ['bill-inquiry', 'GET', 200, '00', String(STUDENT.A2)],
            ['bill-inquiry', 'GET', 200, '10', String(STUDENT.A2)],
            ['bill-inquiry', 'GET', 400, null, 'abc'],
            ['bill-payment', 'POST', 200, '00', String(STUDENT.A2)],
        ]);
        expect(rows[0].response_desc).toBe('No voucher has been issued for this student');
        expect(rows[1].response).toMatchObject({ response_code: '00', amount_payable: AMOUNT });
        expect(rows[3].response_desc).toContain('consumer_number');
        expect(rows[4].transaction_id).toBe(TX);
        expect(rows[4].request).toMatchObject({ body: { transaction_id: TX, amount: AMOUNT } });
        expect(rows.every((r) => r.credentials_sent)).toBe(true);
        expect(rows.every((r) => r.duration_ms >= 0 && r.client_ip)).toBe(true);

        const all = JSON.stringify(rows);
        expect(all).not.toContain(AUTH['x-ubl-password']);
        expect(all).not.toContain('wrong-pass-771');
    });

    it('lists the log for someone who sees every campus, with filters and CC search', async () => {
        const admin = client(app, tokenFor(jwt, USERS.admin));
        const base = `/financial-reports/ubl/api-logs?from_date=${TODAY}&to_date=${TODAY}`;

        const all = await admin.get(base);
        expect(all.status).toBe(200);
        expect(all.body.data.pagination.total).toBe(5);
        expect(all.body.data.items[0].endpoint).toBe('bill-payment'); // newest first
        expect(all.body.data.by_code).toEqual({ '00': 2, '02': 1, '10': 1, NONE: 1 });

        const failures = await admin.get(`${base}&response_code=02,NONE`);
        expect(failures.body.data.items.map((r: { response_code: string | null }) => r.response_code).sort()).toEqual(['02', null]);
        // by_code ignores the code filter, so every option keeps its count.
        expect(failures.body.data.by_code['00']).toBe(2);

        const byCc = await admin.get(`${base}&q=${STUDENT.A1}`);
        expect(byCc.body.data.items).toHaveLength(1);
        expect(byCc.body.data.items[0].consumer_number).toBe(`0${STUDENT.A1}`);

        const byTx = await admin.get(`${base}&q=dbsuite-771&endpoint=bill-payment`);
        expect(byTx.body.data.items.map((r: { transaction_id: string }) => r.transaction_id)).toEqual([TX]);

        const yesterday = await admin.get(`/financial-reports/ubl/api-logs?from_date=2020-01-01&to_date=2020-01-02`);
        expect(yesterday.body.data.items).toEqual([]);

        expect((await admin.get(`${base}&response_code=2`)).status).toBe(400);
    });

    it('refuses a campus-scoped user', async () => {
        const clerk = client(app, tokenFor(jwt, USERS.clerk));
        const res = await clerk.get(`/financial-reports/ubl/api-logs?from_date=${TODAY}&to_date=${TODAY}`);
        expect(res.status).toBe(403);
    });
});
