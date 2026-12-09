/**
 * TAFSD-695: undoing a split must not wipe what an earlier deposit paid.
 *
 * CC 7854: Rs 9,663 of August MTF was paid on voucher #10125 (18 Sep). Later
 * vouchers superseded it and billed August's Rs 4,332 remainder. On 7 Dec a
 * deposit on the November voucher was split and then cleared; the split-undo
 * set every paid fee back to ISSUED with amount_paid 0, so the old Rs 9,663
 * vanished from SF and the reactivated voucher billed August in full, while
 * Payment History (which reads the deposit) still showed it.
 *
 * Here: Sep MTF part-paid (Rs 6,000) on a Sep voucher; an Oct voucher supersedes
 * it and bills Sep's Rs 4,000 remainder plus Oct; a second deposit pays Sep off
 * and half of Oct; split; clear the second deposit.
 *
 * What has to hold, for a split that issued its balance voucher and one that
 * did not:
 *  - the split is undone and the Oct voucher is live again;
 *  - Sep keeps the first deposit's Rs 6,000 (PARTIALLY_PAID), and the voucher
 *    bills only the Rs 4,000 still owed;
 *  - every fee's amount_paid equals what its allocations add up to.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { VoucherPdfService } from '../../src/modules/voucher-pdf/voucher-pdf.service';
import { StorageService } from '../../src/common/storage/storage.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CLASS_AUG, FEE, SECTION, STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';

const MTF = 10000;
const FIRST_PAYMENT = 6000;
const SEP = '2026-09-01';
const OCT = '2026-10-01';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
    jest.spyOn(app.get(VoucherPdfService), 'generateVoucherPdf').mockResolvedValue(Buffer.from('%PDF-stub') as any);
    jest.spyOn(app.get(StorageService), 'upload').mockImplementation(async (key: string) => `https://stub.local/${key}`);
});

afterAll(async () => {
    await app?.close();
});

const fee = (month: number, feeDate: string) =>
    prisma.student_fees.create({
        data: {
            student_id: STUDENT.A1,
            fee_type_id: FEE.MTF,
            academic_year: YEAR,
            target_month: month,
            month,
            fee_date: new Date(feeDate),
            amount_before_discount: new Prisma.Decimal(MTF),
            amount: new Prisma.Decimal(MTF),
            term_start_month: 8,
        },
    });

const issue = (feeDate: string, month: number, issueDate: string, feeIds: number[]) =>
    admin.post('/vouchers').send({
        student_id: STUDENT.A1,
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
        bank_account_id: 1,
        issue_date: issueDate,
        due_date: issueDate.replace(/-01$/, '-10'),
        validity_date: issueDate.replace(/-01$/, '-15'),
        fee_date: feeDate,
        academic_year: YEAR,
        month,
        late_fee_charge: false,
        send_notification: false,
        orderedFeeIds: feeIds,
    });

async function headsOf(voucherId: number) {
    return prisma.voucher_heads.findMany({ where: { voucher_id: voucherId }, orderBy: { student_fee_id: 'asc' } });
}

/** Fees whose amount_paid differs from what their deposit allocations add up to. */
async function paidOutOfStepWithMoney() {
    return prisma.$queryRaw<{ id: number }[]>`
        SELECT sf.id FROM student_fees sf
         WHERE NOT sf.is_discount
           AND COALESCE(sf.amount_paid, 0)
               <> COALESCE((SELECT SUM(a.amount) FROM deposit_allocations a WHERE a.student_fee_id = sf.id), 0)`;
}

let sepId: number;
let octId: number;
let octVoucherId: number;
let firstDepositId: number;

beforeEach(async () => {
    await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "audit_logs", "deposit_allocations", "deposits", "voucher_arrear_surcharges", "voucher_heads", ' +
        '"vouchers", "student_fees" RESTART IDENTITY CASCADE',
    );
    sepId = (await fee(9, SEP)).id;
    octId = (await fee(10, OCT)).id;

    // Sep voucher, part-paid.
    const sepVoucher = await issue(SEP, 9, '2026-09-01', [sepId]);
    expect(sepVoucher.status).toBe(201);
    const sepVoucherId = sepVoucher.body.data.id;
    const [sepHead] = await headsOf(sepVoucherId);
    const first = await admin.post(`/vouchers/${sepVoucherId}/deposit`).send({
        amount: FIRST_PAYMENT,
        distributions: { [sepHead.id]: FIRST_PAYMENT },
        payment_method: 'cash',
    });
    expect(first.status).toBe(200);
    firstDepositId = (await prisma.deposits.findFirstOrThrow()).id;

    // Oct voucher supersedes it and bills only what Sep still owes.
    const octVoucher = await issue(OCT, 10, '2026-10-01', [octId]);
    expect(octVoucher.status).toBe(201);
    octVoucherId = octVoucher.body.data.id;
    expect((await prisma.vouchers.findUniqueOrThrow({ where: { id: sepVoucherId } })).status).toBe('VOID');
    const heads = await headsOf(octVoucherId);
    expect(heads.map((h) => [h.student_fee_id, Number(h.net_amount)])).toEqual([
        [sepId, MTF - FIRST_PAYMENT],
        [octId, MTF],
    ]);

    // Second deposit: Sep off, half of Oct.
    const headFor = (sf: number) => heads.find((h) => h.student_fee_id === sf)!.id;
    const second = await admin.post(`/vouchers/${octVoucherId}/deposit`).send({
        amount: (MTF - FIRST_PAYMENT) + 5000,
        distributions: { [headFor(sepId)]: MTF - FIRST_PAYMENT, [headFor(octId)]: 5000 },
        payment_method: 'cash',
    });
    expect(second.status).toBe(200);
});

async function splitThenClear(disposition: 'ISSUE_AND_HOLD' | 'DO_NOT_ISSUE') {
    const secondDepositId = (await prisma.deposits.findFirstOrThrow({ orderBy: { id: 'desc' } })).id;
    expect(secondDepositId).not.toBe(firstDepositId);

    const split = await admin.post(`/vouchers/${octVoucherId}/split-partially-paid`).send({
        issue_date: '2026-10-12',
        due_date: '2026-10-20',
        balance_disposition: disposition,
        send_notification: false,
    });
    expect(split.status).toBe(201);
    const receipt = await prisma.vouchers.findFirstOrThrow({ where: { split_parent_id: octVoucherId, status: 'PAID' } });

    const res = await admin.post(`/vouchers/${receipt.id}/clear-deposit`).send({ depositId: secondDepositId });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('SPLIT_UNDONE');
}

async function expectFirstPaymentKept() {
    // The first deposit is untouched, and the second is gone.
    expect((await prisma.deposits.findMany()).map((d) => d.id)).toEqual([firstDepositId]);

    const sep = await prisma.student_fees.findUniqueOrThrow({ where: { id: sepId } });
    expect([sep.status, Number(sep.amount_paid)]).toEqual(['PARTIALLY_PAID', FIRST_PAYMENT]);
    const oct = await prisma.student_fees.findUniqueOrThrow({ where: { id: octId } });
    expect([oct.status, Number(oct.amount), Number(oct.amount_paid), oct.description_prefix]).toEqual(['ISSUED', MTF, 0, null]);

    // The live Oct voucher bills only what is still owed.
    expect((await prisma.vouchers.findUniqueOrThrow({ where: { id: octVoucherId } })).status).not.toBe('VOID');
    expect((await headsOf(octVoucherId)).map((h) => [h.student_fee_id, Number(h.net_amount), Number(h.balance)])).toEqual([
        [sepId, MTF - FIRST_PAYMENT, MTF - FIRST_PAYMENT],
        [octId, MTF, MTF],
    ]);
    expect(await paidOutOfStepWithMoney()).toEqual([]);
}

describe('undoing a split keeps what an earlier deposit paid (TAFSD-695)', () => {
    it('when the split issued its balance voucher', async () => {
        await splitThenClear('ISSUE_AND_HOLD');
        await expectFirstPaymentKept();
    });

    it('when the split issued no balance voucher', async () => {
        await splitThenClear('DO_NOT_ISSUE');
        await expectFirstPaymentKept();
    });
});
