/**
 * TAFSD-697: UBL collects EC vouchers by CC once school fees are clear, in the
 * order a super admin set. Over HTTP against the throwaway database:
 *
 *   - a pending school-fee voucher is shown first and EC never is;
 *   - once it is paid, a CC or 1Bill number reaches the student's next open
 *     EC voucher (1Bill with its charge): oldest first until a super admin ranks them;
 *   - only a SUPER_ADMIN reads or sets the order, and a stale order is refused;
 *   - a UBL payment books an EC deposit through the desk's rules, is logged as
 *     fee_kind EC, a retry answers 08, and the next voucher comes up.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { PrismaService } from '../../prisma/prisma.service';
import { todayPktKey } from '../../src/modules/extracurricular/ec-dates.util';
import { ubl1BillConsumerNumber } from '../../src/utils/ubl.util';
import { bootApp, client, tokenFor } from './helpers/app';
import { EC_USERS, seedEcUsers } from './helpers/ec-fixtures';
import { ecInvariantProblems } from './helpers/ec-invariants';
import { FEE, STUDENT, USERS, YEAR, issueVoucher, seedSchool } from './helpers/fixtures';

const AUTH = { 'x-ubl-user': 'ubl-db-suite', 'x-ubl-password': 'ubl-db-suite-pass' };
const TXN = 'UBL-DBSUITE-697';
const CC = STUDENT.A1;

let app: INestApplication;
let prisma: PrismaService;
let manager: ReturnType<typeof client>;
let admin: ReturnType<typeof client>;
let academicId: number;
let sep: { id: number; voucher_number: string };
let oct: { id: number; voucher_number: string };

const today = todayPktKey();
const invariantsHold = async () => expect(await ecInvariantProblems(prisma as any)).toEqual([]);

const inquire = async (consumer = String(CC)) =>
    (await request(app.getHttpServer()).get('/api/v1/ubl/bill-inquiry').query({ consumer_number: consumer }).set(AUTH)).body;
const pay = async (amount: number, voucher_number?: string, transaction_id = TXN) =>
    (
        await request(app.getHttpServer())
            .post('/api/v1/ubl/bill-payment')
            .set(AUTH)
            .send({
                consumer_number: String(CC),
                transaction_id,
                amount,
                channel: 'OTC',
                payment_method: 'CASH',
                transaction_datetime: new Date().toISOString(),
                ...(voucher_number ? { voucher_number } : {}),
            })
    ).body;

beforeAll(async () => {
    let jwt: JwtService;
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await seedEcUsers(prisma);
    await prisma.ubl_transactions.deleteMany({ where: { transaction_id: { startsWith: TXN } } });
    process.env.UBL_SERVICE_USER_ID = AUTH['x-ubl-user'];
    process.env.UBL_SERVICE_PASSWORD = AUTH['x-ubl-password'];
    manager = client(app, tokenFor(jwt, EC_USERS.ecManager));
    admin = client(app, tokenFor(jwt, USERS.admin));

    // A released, payable school-fee voucher.
    const fee = await prisma.student_fees.create({
        data: {
            student_id: CC,
            fee_type_id: FEE.MTF,
            academic_year: YEAR,
            target_month: 11,
            month: 11,
            fee_date: new Date('2026-11-01'),
            amount_before_discount: new Prisma.Decimal(9000),
            amount: new Prisma.Decimal(9000),
            term_start_month: 8,
        },
    });
    academicId = await issueVoucher(prisma, CC, [fee.id]);
    await prisma.vouchers.update({
        where: { id: academicId },
        data: {
            voucher_number: String(academicId),
            released_to_parent_at: new Date('2026-11-01'),
            issue_date: new Date('2026-11-01'),
            due_date: new Date('2099-12-01'),
            validity_date: new Date('2099-12-31'),
            total_payable_before_due: new Prisma.Decimal(9000),
            total_payable_after_due: new Prisma.Decimal(9000),
        },
    });

    // Two open EC vouchers: September (2,500) issued first, October (3,000) second.
    const head = (await manager.post('/ec-fee-heads').send({ name: 'Swimming Club', frequency: 'MONTHLY', months: [9, 10] })).body.data.id;
    await manager.post(`/ec-student-charges/student/${CC}/save`).send({
        academic_year: YEAR,
        cells: [
            { fee_head_id: head, target_month: 9, amount: 2500 },
            { fee_head_id: head, target_month: 10, amount: 3000 },
        ],
    });
    const issue = async (month: number) => {
        const ids = (await prisma.ec_student_charges.findMany({ where: { student_id: CC, target_month: month } })).map((c) => c.id);
        const res = await manager.post('/ec-vouchers').send({ student_id: CC, charge_ids: ids, issue_date: today });
        expect(res.status).toBe(201);
        return { id: res.body.data.id as number, voucher_number: res.body.data.voucher_number as string };
    };
    sep = await issue(9);
    oct = await issue(10);
});

afterAll(async () => {
    // No FK to students: clear it, or the hard-delete specs find a UBL payment for this CC.
    await prisma?.ubl_transactions.deleteMany({ where: { transaction_id: { startsWith: TXN } } });
    process.env.UBL_SERVICE_USER_ID = '';
    process.env.UBL_SERVICE_PASSWORD = '';
    await app?.close();
});

describe('UBL by CC: school fees first, then EC (TAFSD-697)', () => {
    it('shows the pending school-fee voucher, never EC', async () => {
        const res = await inquire();
        expect(res).toMatchObject({ response_code: '00', voucher_type: 'SCHOOL_FEE', voucher_number: String(academicId), amount_payable: 9000 });
        expect((await pay(2500, sep.voucher_number, `${TXN}-early`)).response_code).toBe('07');
        expect(await prisma.ec_deposits.count()).toBe(0);
    });

    it('moves on to the oldest EC voucher once school fees are paid, by CC or 1Bill', async () => {
        await prisma.vouchers.update({ where: { id: academicId }, data: { status: 'PAID' } });
        const res = await inquire();
        expect(res).toMatchObject({
            response_code: '00',
            voucher_type: 'EXTRACURRICULAR',
            voucher_number: sep.voucher_number,
            amount_payable: 2500,
            late_fee: 0,
            onebill_consumer_number: ubl1BillConsumerNumber(CC),
        });
        // A 1Bill number reaches it too, with the 1Bill charge on top.
        expect(await inquire(ubl1BillConsumerNumber(CC))).toMatchObject({ voucher_type: 'EXTRACURRICULAR', voucher_number: sep.voucher_number, amount_payable: 2517, channel_fee: 17 });
    });

    it('lets only a super admin read or set the order, and refuses a stale one', async () => {
        expect((await manager.get(`/ec-ubl-order/${CC}`)).status).toBe(403);
        expect((await manager.put(`/ec-ubl-order/${CC}`).send({ voucher_ids: [oct.id, sep.id] })).status).toBe(403);

        const got = await admin.get(`/ec-ubl-order/${CC}`);
        expect(got.status).toBe(200);
        expect(got.body.data.vouchers.map((v: any) => v.id)).toEqual([sep.id, oct.id]);

        expect((await admin.put(`/ec-ubl-order/${CC}`).send({ voucher_ids: [oct.id] })).status).toBe(409);
        expect((await admin.put(`/ec-ubl-order/${CC}`).send({ voucher_ids: [oct.id, oct.id] })).status).toBe(409);

        const set = await admin.put(`/ec-ubl-order/${CC}`).send({ voucher_ids: [oct.id, sep.id] });
        expect(set.status).toBe(200);
        expect(set.body.data.vouchers.map((v: any) => [v.id, v.ubl_rank])).toEqual([
            [oct.id, 1],
            [sep.id, 2],
        ]);
        expect((await inquire()).voucher_number).toBe(oct.voucher_number);
    });

    it('books a UBL payment of the first voucher as an EC deposit, once', async () => {
        expect((await pay(2999, oct.voucher_number)).response_code).toBe('06');
        expect((await pay(2500, sep.voucher_number)).response_code).toBe('07');

        const res = await pay(3000, oct.voucher_number);
        expect(res).toMatchObject({ response_code: '00', voucher_number: oct.voucher_number, amount_booked: 3000, channel_fee: 0 });

        const deposit = await prisma.ec_deposits.findFirstOrThrow({ where: { reference_number: TXN } });
        expect(res.tafs_receipt_id).toBe(String(deposit.id));
        expect(deposit).toMatchObject({ voucher_id: oct.id, payment_method: 'ubl', recorded_by: 'ubl-bank' });
        expect(Number(deposit.amount)).toBe(3000);
        expect((await prisma.ec_vouchers.findUniqueOrThrow({ where: { id: oct.id } })).status).toBe('PAID');

        const log = await prisma.ubl_transactions.findUniqueOrThrow({ where: { transaction_id: TXN } });
        expect(log).toMatchObject({ fee_kind: 'EC', voucher_id: oct.id, deposit_id: deposit.id, student_id: CC });
        // No academic deposit was written.
        expect(await prisma.deposits.count({ where: { reference_number: TXN } })).toBe(0);
        await invariantsHold();

        const retry = await pay(3000, oct.voucher_number);
        expect(retry).toMatchObject({ response_code: '08', tafs_receipt_id: String(deposit.id) });
        expect(await prisma.ec_deposits.count()).toBe(1);
    });

    it('shows the next EC voucher once the first is paid', async () => {
        expect(await inquire()).toMatchObject({ response_code: '00', voucher_number: sep.voucher_number, amount_payable: 2500 });
    });

    it('puts EC back behind a new school-fee voucher', async () => {
        await prisma.vouchers.update({ where: { id: academicId }, data: { status: 'UNPAID' } });
        expect(await inquire()).toMatchObject({ voucher_type: 'SCHOOL_FEE', voucher_number: String(academicId) });
        await prisma.vouchers.update({ where: { id: academicId }, data: { status: 'PAID', released_to_parent_at: null } });
        // A paid voucher held back doesn't block; an unpaid held one does.
        expect((await inquire()).voucher_type).toBe('EXTRACURRICULAR');
        await prisma.vouchers.update({ where: { id: academicId }, data: { status: 'UNPAID' } });
        expect((await inquire()).voucher_type).not.toBe('EXTRACURRICULAR');
    });
});
