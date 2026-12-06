/**
 * TAFSD-668: screens that add up a student's fees must net a discount row the
 * way the Fee Heads report does (backend CLAUDE.md rules 5, 6 and 13).
 *
 * CC 7165 (voucher #14176, a year of tuition with a separate "full year
 * advance payment" discount) showed different totals on every screen:
 * Payment History ignored the discount in TOTAL DUE, floored OUTSTANDING at 0
 * and added up deposits from every year; the parent app's summary added the
 * positive-stored discount to charged and read paid from a field PAID vouchers
 * never carry; the analytics dashboard billed the gross.
 *
 * Same shape here at small scale, end to end over HTTP against the throwaway
 * database: two months of Rs 10,000 and a Rs 4,000 discount on one voucher,
 * paid at the challan amount through POST /vouchers/:id/deposit.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CLASS_AUG, FEE, SECTION, STUDENT, USERS, YEAR, issueVoucher, seedSchool } from './helpers/fixtures';

const FEE_DATE = '2026-11-01';
const PREV_YEAR = '2025-2026';
const MTF = 10000;
const DISCOUNT = 4000;
const NET = 2 * MTF - DISCOUNT;
const FAMILY = 7001;

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let parent: ReturnType<typeof client>;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
    await prisma.families.create({ data: { id: FAMILY, household_name: 'Discount Family', password_hash: 'x' } });
    await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { family_id: FAMILY, academic_year: YEAR } });
    parent = client(app, jwt.sign({ sub: FAMILY, familyId: FAMILY, userType: 'PARENT' }));
});

afterAll(async () => {
    await app?.close();
});

let voucherId: number;
let discountFeeId: number;

const truncate = () =>
    prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "audit_logs", "deposit_allocations", "deposits", "voucher_arrear_surcharges", "voucher_heads", ' +
        '"vouchers", "student_fees", "discount_presets" RESTART IDENTITY CASCADE',
    );

/** Two months and a discount on fee date 1 Nov, issued through POST /vouchers. */
async function issueDiscountedVoucher(academicYear: string) {
    for (const month of [9, 10]) {
        await prisma.student_fees.create({
            data: {
                student_id: STUDENT.A1,
                fee_type_id: FEE.MTF,
                academic_year: academicYear,
                target_month: month,
                month,
                fee_date: new Date(FEE_DATE),
                amount_before_discount: new Prisma.Decimal(MTF),
                amount: new Prisma.Decimal(MTF),
                term_start_month: 8,
            },
        });
    }
    const preset = await prisma.discount_presets.create({ data: { title: 'FULL YEAR ADVANCE PAYMENT DISCOUNT' } });
    const discount = await prisma.student_fees.create({
        data: {
            student_id: STUDENT.A1,
            academic_year: academicYear,
            target_month: 9,
            fee_date: new Date(FEE_DATE),
            amount: new Prisma.Decimal(DISCOUNT),
            amount_after_discount: new Prisma.Decimal(DISCOUNT),
            is_discount: true,
            status: 'DISCOUNT',
            discount_type_id: preset.id,
            term_start_month: 8,
        },
    });
    discountFeeId = discount.id;

    const fees = await prisma.student_fees.findMany({ where: { student_id: STUDENT.A1 }, orderBy: { id: 'asc' } });
    const res = await admin.post('/vouchers').send({
        student_id: STUDENT.A1,
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
        bank_account_id: 1,
        issue_date: '2026-10-23',
        due_date: '2026-11-09',
        validity_date: '2026-11-13',
        fee_date: FEE_DATE,
        academic_year: academicYear,
        month: 9,
        late_fee_charge: false,
        send_notification: false,
        orderedFeeIds: fees.map((f) => f.id),
    });
    expect(res.status).toBe(201);
    voucherId = res.body.data.id;
}

/** Pay the challan amount: the discount closes the rest of the second month. */
async function payNet() {
    const [a, b] = await prisma.voucher_heads.findMany({
        where: { voucher_id: voucherId, student_fees: { is_discount: false } },
        orderBy: { id: 'asc' },
    });
    const res = await admin.post(`/vouchers/${voucherId}/deposit`).send({
        amount: NET,
        distributions: { [a.id]: MTF, [b.id]: MTF - DISCOUNT },
        payment_method: 'online',
    });
    expect(res.status).toBe(200);
}

const history = async () => {
    const res = await admin.get(`/students/${STUDENT.A1}/payment-history`).query({ academic_year: YEAR });
    expect(res.status).toBe(200);
    return res.body.data;
};

describe('Payment History', () => {
    beforeEach(async () => {
        await truncate();
        await issueDiscountedVoucher(YEAR);
    });

    it('owes the net amount before payment', async () => {
        const h = await history();
        expect(h.stats.total_due).toBe(NET);
        expect(h.stats.total_paid).toBe(0);
        expect(h.stats.still_outstanding).toBe(NET);
    });

    it('agrees with the voucher once paid at the challan amount', async () => {
        await payNet();
        const h = await history();
        expect(h.stats.total_due).toBe(NET);
        expect(h.stats.total_paid).toBe(NET);
        expect(h.stats.still_outstanding).toBe(0);
        expect(h.stats.collection_rate).toBe(100);
        expect(h.total_deposited_current_year).toBe(NET);
        expect(h.deposits).toHaveLength(1);
        expect(h.deposits[0].amount_in_year).toBe(NET);
    });

    it('shows an over-collection as negative outstanding', async () => {
        // What deposit #7135 left CC 7165 in: every head paid in full, the
        // discount unused. recordDeposit now refuses this, so it is written
        // directly, as the old data stands.
        await prisma.student_fees.updateMany({
            where: { student_id: STUDENT.A1, is_discount: false },
            data: { amount_paid: new Prisma.Decimal(MTF), status: 'PAID' },
        });
        await prisma.vouchers.update({ where: { id: voucherId }, data: { status: 'PAID' } });

        const h = await history();
        expect(h.stats.total_due).toBe(NET);
        expect(h.stats.total_paid).toBe(2 * MTF);
        expect(h.stats.still_outstanding).toBe(-DISCOUNT);
    });

    it("counts only the selected year's deposits", async () => {
        await payNet();
        // A deposit from last year on last year's fee.
        const old = await prisma.student_fees.create({
            data: {
                student_id: STUDENT.A1,
                fee_type_id: FEE.MTF,
                academic_year: PREV_YEAR,
                target_month: 7,
                month: 7,
                fee_date: new Date('2026-07-01'),
                amount: new Prisma.Decimal(9000),
                amount_paid: new Prisma.Decimal(9000),
                status: 'PAID',
                term_start_month: 8,
            },
        });
        await prisma.deposits.create({
            data: {
                student_id: STUDENT.A1,
                total_amount: new Prisma.Decimal(9000),
                deposit_date: new Date('2026-07-05'),
                payment_method: 'cash',
                deposit_allocations: {
                    create: [{ student_fee_id: old.id, amount: new Prisma.Decimal(9000), type: 'FEE_HEAD' }],
                },
            },
        });

        const h = await history();
        expect(h.deposits).toHaveLength(2);
        expect(h.total_deposited_current_year).toBe(NET);
        expect(h.total_deposited_all_time).toBe(NET + 9000);
        const amounts = h.deposits.map((d: any) => d.amount_in_year).sort((x: number, y: number) => x - y);
        expect(amounts).toEqual([0, NET]);
    });
});

describe('parent app fee summary', () => {
    beforeEach(async () => {
        await truncate();
        await issueDiscountedVoucher(YEAR);
    });

    it('charges the net amount and reports what was paid', async () => {
        let res = await parent.get(`/fees/parent/student/${STUDENT.A1}/summary`);
        expect(res.status).toBe(200);
        expect(res.body.data.totalCharged).toBe(NET);
        expect(res.body.data.totalPaid).toBe(0);

        await payNet();
        res = await parent.get(`/fees/parent/student/${STUDENT.A1}/summary`);
        expect(res.body.data.totalCharged).toBe(NET);
        expect(res.body.data.totalPaid).toBe(NET);
        expect(res.body.data.outstandingBalance).toBe(0);
        // The discount was spent, not paid in cash.
        const d = await prisma.student_fees.findUniqueOrThrow({ where: { id: discountFeeId } });
        expect(Number(d.amount_paid)).toBe(DISCOUNT);
    });
});

describe('analytics dashboard', () => {
    // The dashboard reads the academic year from today's date, the way it does in production.
    const now = new Date();
    const start = now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
    const CURRENT = `${start}-${start + 1}`;

    beforeEach(async () => {
        await truncate();
        const mk = (amount: number, is_discount = false) =>
            prisma.student_fees.create({
                data: {
                    student_id: STUDENT.A1,
                    fee_type_id: is_discount ? null : FEE.MTF,
                    academic_year: CURRENT,
                    target_month: 9,
                    fee_date: new Date(`${start}-09-01`),
                    amount: new Prisma.Decimal(amount),
                    is_discount,
                    status: is_discount ? 'DISCOUNT' : 'NOT_ISSUED',
                    term_start_month: 8,
                },
            });
        const ids = [(await mk(MTF)).id, (await mk(MTF)).id, (await mk(DISCOUNT, true)).id];
        await issueVoucher(prisma, STUDENT.A1, ids);
    });

    it('bills net of the discount row', async () => {
        const res = await admin.get('/analytics/dashboard');
        expect(res.status).toBe(200);
        expect(res.body.data.financials.currentYear).toBe(CURRENT);
        expect(res.body.data.financials.expected).toBe(NET);
        expect(res.body.data.financials.outstanding).toBe(NET);
    });

    it('nets a consumed discount out of collected-to-date', async () => {
        // Paid at the challan amount: heads settled, the discount consumed.
        await prisma.student_fees.updateMany({
            where: { student_id: STUDENT.A1, is_discount: false },
            data: { amount_paid: new Prisma.Decimal(MTF), status: 'PAID' },
        });
        await prisma.student_fees.updateMany({
            where: { student_id: STUDENT.A1, is_discount: true },
            data: { amount_paid: new Prisma.Decimal(DISCOUNT) },
        });

        const res = await admin.get('/analytics/dashboard');
        expect(res.body.data.financials.expected).toBe(NET);
        expect(res.body.data.financials.outstanding).toBe(0);
    });
});
