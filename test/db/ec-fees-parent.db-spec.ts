/**
 * TAFSD-612: extracurricular vouchers in the parent app. A family sees its own
 * child's EC vouchers (lines, payments, balances) as soon as they are issued,
 * and opens the challan or the paid receipt. Another family's child, a guessed
 * voucher id, a CC that doesn't exist and a staff token are all refused.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { STUDENT, YEAR, seedSchool } from './helpers/fixtures';
import { EC_USERS, academicSnapshot, seedEcUsers } from './helpers/ec-fixtures';
import { todayPktKey } from '../../src/modules/extracurricular/ec-dates.util';

const FAMILY = 721;
const OTHER_FAMILY = 722;
const NO_SUCH_CC = 999_999;

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let parent: ReturnType<typeof client>;
let manager: ReturnType<typeof client>;
let before: Awaited<ReturnType<typeof academicSnapshot>>;
let ownVoucher: any;
let otherVoucher: any;

const today = todayPktKey();
const plus = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const parentToken = (familyId: number) => jwt.sign({ sub: familyId, familyId, userType: 'PARENT' });
const list = (cc: number) => `/extracurricular/parent/student/${cc}/vouchers`;
const pdf = (cc: number, id: number) => `/extracurricular/parent/student/${cc}/vouchers/${id}/pdf`;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await seedEcUsers(prisma);
    await prisma.families.createMany({
        data: [
            { id: FAMILY, household_name: 'EC Family One', password_hash: 'x' },
            { id: OTHER_FAMILY, household_name: 'EC Family Two', password_hash: 'x' },
        ],
    });
    await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { family_id: FAMILY } });
    await prisma.students.update({ where: { cc: STUDENT.A2 }, data: { family_id: OTHER_FAMILY } });

    parent = client(app, parentToken(FAMILY));
    manager = client(app, tokenFor(jwt, EC_USERS.ecManager));
    before = await academicSnapshot(prisma);

    const club = (await manager.post('/ec-fee-heads').send({ name: 'Chess Club', frequency: 'MONTHLY', months: [9, 10] })).body.data.id;
    for (const cc of [STUDENT.A1, STUDENT.A2]) {
        await manager.post(`/ec-student-charges/student/${cc}/save`).send({
            academic_year: YEAR,
            cells: [
                { fee_head_id: club, target_month: 9, amount: 1500 },
                { fee_head_id: club, target_month: 10, amount: 1500 },
            ],
        });
    }
    const issue = async (cc: number) => {
        const ids = (await prisma.ec_student_charges.findMany({ where: { student_id: cc }, orderBy: { id: 'asc' } })).map((c) => c.id);
        const res = await manager.post('/ec-vouchers').send({ student_id: cc, charge_ids: ids, issue_date: today, expiry_date: plus(10), bank_account_id: 1 });
        expect(res.status).toBe(201);
        return res.body.data;
    };
    ownVoucher = await issue(STUDENT.A1);
    otherVoucher = await issue(STUDENT.A2);
});

afterAll(async () => {
    await app?.close();
});

describe('extracurricular vouchers in the parent app', () => {
    it("lists the family's child's vouchers as soon as they are issued, with the open balance", async () => {
        const res = await parent.get(list(STUDENT.A1));
        expect(res.status).toBe(200);
        const data = res.body.data;
        expect(data.open_balance).toBe(3000);
        expect(data.lapsed_balance).toBe(0);
        expect(data.vouchers).toHaveLength(1);
        expect(data.vouchers[0]).toMatchObject({
            id: ownVoucher.id,
            voucher_number: ownVoucher.voucher_number,
            state: 'UNPAID',
            total_amount: 3000,
            balance: 3000,
            expiry_date: plus(10),
            has_receipt: false,
        });
        expect(data.vouchers[0].lines.map((l: any) => [l.fee_head_name, l.amount, l.remaining])).toEqual([
            ['CHESS CLUB', 1500, 1500],
            ['CHESS CLUB', 1500, 1500],
        ]);
    });

    it('shows payments, and no staff names or references', async () => {
        const dep = await manager.post('/ec-deposits').send({ voucher_id: ownVoucher.id, amount: 1000, allocation: 'AUTO', payment_method: 'cash', deposit_date: today, reference_number: 'STAMP-77' });
        expect(dep.status).toBe(201);

        const v = (await parent.get(list(STUDENT.A1))).body.data.vouchers[0];
        expect(v).toMatchObject({ state: 'PARTIALLY_PAID', amount_paid: 1000, balance: 2000 });
        expect(v.payments).toEqual([{ amount: 1000, deposit_date: today, payment_method: 'cash' }]);
        const text = JSON.stringify(v);
        for (const leak of ['STAMP-77', EC_USERS.ecManager.username, EC_USERS.ecManager.id, 'generated_by', 'recorded_by', 'waive_reason', 'bulk_run_id']) {
            expect(text).not.toContain(leak);
        }
    });

    it('opens the challan, then the paid receipt once paid', async () => {
        const open = await parent.post(pdf(STUDENT.A1, ownVoucher.id));
        expect(open.status).toBe(200);
        expect(open.body.data.filename).toBe(`GR-${STUDENT.A1}_${ownVoucher.voucher_number}.pdf`);

        expect((await manager.post('/ec-deposits').send({ voucher_id: ownVoucher.id, amount: 2000, allocation: 'AUTO', payment_method: 'cash', deposit_date: today })).status).toBe(201);
        const paid = await parent.post(pdf(STUDENT.A1, ownVoucher.id));
        expect(paid.status).toBe(200);
        expect(paid.body.data.filename).toBe(`GR-${STUDENT.A1}_${ownVoucher.voucher_number}_paid.pdf`);

        const v = (await parent.get(list(STUDENT.A1))).body.data.vouchers[0];
        expect(v).toMatchObject({ state: 'PAID', balance: 0, has_receipt: true });
        expect((await parent.get(list(STUDENT.A1))).body.data.open_balance).toBe(0);
    });

    it("refuses another family's child, and a guessed voucher id", async () => {
        const res = await parent.get(list(STUDENT.A2));
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain(otherVoucher.voucher_number);

        expect((await parent.post(pdf(STUDENT.A2, otherVoucher.id))).status).toBe(403);
        // Own child's CC with the other family's voucher id.
        expect((await parent.post(pdf(STUDENT.A1, otherVoucher.id))).status).toBe(404);
    });

    it('refuses a CC that does not exist, a removed student, and a staff token', async () => {
        expect((await parent.get(list(NO_SUCH_CC))).status).toBe(403);

        await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { deleted_at: new Date() } });
        try {
            expect((await parent.get(list(STUDENT.A1))).status).toBe(403);
        } finally {
            await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { deleted_at: null } });
        }

        expect((await manager.get(list(STUDENT.A1))).status).toBe(401);
    });

    it('never touched the academic tables', async () => {
        expect(await academicSnapshot(prisma)).toEqual(before);
    });
});
