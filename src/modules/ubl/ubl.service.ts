import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { timingSafeEqual } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { ExamDocumentsService } from '../exam-documents/exam-documents.service';
import { EcUblService, type EcUblVoucher } from '../extracurricular/ubl/ec-ubl.service';
import { ccFromUblConsumerNumber, isUbl1BillConsumerNumber, ubl1BillCharge, ubl1BillConsumerNumber, ublCc } from '../../utils/ubl.util';
import { UBL_ONEBILL_METHOD, UBL_PAYMENT_METHODS, UblBillInquiryQueryDto, UblBillPaymentDto } from './dto/ubl-bill.dto';

/**
 * Response codes returned to UBL in `response_code` (HTTP is always 200 for a
 * well-formed, authenticated request). Documented in the TAFS API
 * Documentation for UBL — change both together.
 */
export const UBL_RESPONSE = {
    OK: ['00', 'Success'],
    CONSUMER_NOT_FOUND: ['01', 'Consumer number not found'],
    NO_VOUCHER: ['02', 'No voucher has been issued for this student'],
    ALREADY_PAID: ['03', 'Voucher is already paid'],
    EXPIRED: ['04', 'Voucher validity has expired; a new voucher must be issued by the school'],
    NOT_PAYABLE: ['05', 'Voucher is not payable (cancelled or written off)'],
    AMOUNT_MISMATCH: ['06', 'Amount does not match the payable amount'],
    VOUCHER_CHANGED: ['07', 'A newer voucher has been issued; inquire again'],
    DUPLICATE: ['08', 'Duplicate transaction; already posted'],
    INVALID_REQUEST: ['09', 'Invalid request'],
    UNAUTHORIZED: ['10', 'Invalid credentials'],
    GENERAL_ERROR: ['99', 'General error; retry later'],
} as const;

type ResponseKey = keyof typeof UBL_RESPONSE;
const reply = (key: ResponseKey, extra: Record<string, unknown> = {}) => ({
    response_code: UBL_RESPONSE[key][0],
    response_desc: UBL_RESPONSE[key][1],
    ...extra,
});

const PAYMENT_METHOD_LABEL = 'ubl';

/**
 * TAFSD-585: a request that finds its transaction id claimed by another one
 * still booking polls this often, this many times (10 seconds), then answers 99.
 * A claim older than the stale limit with no deposit belongs to a process that
 * died mid-booking, and is taken over. Booking takes seconds; the limit is far
 * above that so a slow booking is never taken over.
 */
const UBL_CLAIM_POLL_MS = 250;
const UBL_CLAIM_MAX_POLLS = 40;
const UBL_CLAIM_STALE_MS = 5 * 60_000;
const AUDIT_ACTOR = 'ubl-bank';

/** YYYY-MM-DD of an instant in Pakistan time — vouchers' due/validity dates are calendar dates. */
function pktDate(d: Date): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(d);
}

function dateOnly(d: Date | null | undefined): string | null {
    return d ? new Date(d).toISOString().slice(0, 10) : null;
}

const toYmd = (iso: string | null) => (iso ? iso.replace(/-/g, '') : null);

/** Academic replies after which a CC may move on to the student's EC vouchers (TAFSD-697). */
const ACADEMIC_CLEAR: readonly string[] = [UBL_RESPONSE.NO_VOUCHER[0], UBL_RESPONSE.ALREADY_PAID[0], UBL_RESPONSE.NOT_PAYABLE[0]];

type UblStudent = { cc: number; full_name: string; gr_number: string | null; campuses: { campus_name: string } | null; classes: { description: string } | null };
type Resolved =
    | { error: ReturnType<typeof reply> }
    | { kind: 'ACADEMIC'; cc: number; student: UblStudent; voucher: any }
    | { kind: 'EC'; cc: number; student: UblStudent; ec: EcUblVoucher };

@Injectable()
export class UblService {
    private readonly logger = new Logger(UblService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly auditLogs: AuditLogsService,
        private readonly vouchersService: VouchersService,
        private readonly examDocs: ExamDocumentsService,
        private readonly ecUbl: EcUblService,
    ) {}

    /** Credentials come in the X-UBL-User / X-UBL-Password headers (never in the URL). */
    isAuthorized(user?: string, password?: string): boolean {
        const expectedUser = process.env.UBL_SERVICE_USER_ID;
        const expectedPass = process.env.UBL_SERVICE_PASSWORD;
        if (!expectedUser || !expectedPass || !user || !password) return false;
        const same = (a: string, b: string) =>
            a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
        return same(user, expectedUser) && same(password, expectedPass);
    }

    /**
     * The student's most recent live voucher: newest by id, skipping VOID
     * (superseded) vouchers and ones still held for release (parents can't see
     * them yet). TAFS has agreed that search by CC always resolves to this one.
     */
    private async latestVoucherId(cc: number): Promise<number | null> {
        const live = { student_id: cc, status: { not: 'VOID' }, released_to_parent_at: { not: null } };
        // With more than one active voucher, the most recent still-payable one is
        // presented first; the older one comes up once that is settled.
        const payable = await this.prisma.vouchers.findFirst({
            where: { ...live, status: { in: ['UNPAID', 'OVERDUE', 'PARTIALLY_PAID'] } },
            orderBy: { id: 'desc' },
            select: { id: true },
        });
        if (payable) return payable.id;
        // Nothing payable: the newest live voucher, so UBL is told why (paid / expired / written off).
        const v = await this.prisma.vouchers.findFirst({ where: live, orderBy: { id: 'desc' }, select: { id: true } });
        return v?.id ?? null;
    }

    /**
     * What the voucher still needs, from the same normalised view the deposit
     * screen uses: heads net of any unapplied discount, unpaid arrear
     * surcharges, and the unpaid due-date late fee.
     */
    private payable(voucher: any, onDate: string) {
        const headsNet = Prisma.Decimal.max(
            new Prisma.Decimal(voucher.head_balance ?? 0).sub(new Prisma.Decimal(voucher.total_discount_unapplied ?? 0)),
            new Prisma.Decimal(0),
        );
        const surcharges = new Prisma.Decimal(voucher.surcharge_balance ?? 0);
        const totalLateFee = voucher.late_fee_charge
            ? Prisma.Decimal.max(
                new Prisma.Decimal(voucher.total_payable_after_due ?? 0).sub(new Prisma.Decimal(voucher.total_payable_before_due ?? 0)),
                new Prisma.Decimal(0),
            )
            : new Prisma.Decimal(0);
        const lateFee = Prisma.Decimal.max(
            totalLateFee.sub(new Prisma.Decimal(voucher.late_fee_deposited ?? 0)),
            new Prisma.Decimal(0),
        );
        const withinDue = headsNet.add(surcharges);
        const afterDue = withinDue.add(lateFee);
        const due = dateOnly(voucher.due_date);
        const overdue = due != null && onDate > due;
        return { headsNet, surcharges, lateFee, withinDue, afterDue, overdue, payableNow: overdue ? afterDue : withinDue };
    }

    /**
     * Resolves consumer number → student → the voucher UBL is shown, or a ready
     * error reply.
     *
     * TAFSD-697: school fees come first. The latest academic voucher is
     * resolved exactly as before, and its answer stands while any academic
     * voucher is pending (payable, expired unpaid, or still held for release).
     * Once academics are clear (no voucher, paid, written off), a CC or a 1Bill
     * number moves on to the student's EC vouchers, in the order a super admin
     * set (EcUblService).
     */
    private async resolve(consumerNumber: string, onDate: string): Promise<Resolved> {
        const cc = ccFromUblConsumerNumber(consumerNumber);
        if (cc == null) return { error: reply('CONSUMER_NOT_FOUND') };
        const student = await this.prisma.students.findUnique({
            where: { cc },
            select: { cc: true, full_name: true, gr_number: true, campuses: { select: { campus_name: true } }, classes: { select: { description: true } } },
        });
        if (!student) return { error: reply('CONSUMER_NOT_FOUND') };

        const academic = await this.resolveAcademic(cc, onDate);
        const clear = 'error' in academic
            ? ACADEMIC_CLEAR.includes(academic.error.response_code)
            : this.payable(academic.voucher, onDate).payableNow.lte(0);
        const asAcademic = (): Resolved => ('error' in academic ? academic : { kind: 'ACADEMIC', cc, student, voucher: academic.voucher });
        if (!clear || (await this.academicHeld(cc))) return asAcademic();

        const ec = await this.ecUbl.next(cc, onDate);
        if (ec && 'voucher' in ec) return { kind: 'EC', cc, student, ec: ec.voucher };
        if (ec && 'expired' in ec) return { error: reply('EXPIRED', { voucher_number: ec.expired.voucher_number }) };
        return asAcademic();
    }

    /** The latest academic voucher (as UBL has always been shown it), or why there is none. */
    private async resolveAcademic(cc: number, onDate: string): Promise<{ error: ReturnType<typeof reply> } | { voucher: any }> {
        const voucherId = await this.latestVoucherId(cc);
        if (!voucherId) return { error: reply('NO_VOUCHER') };
        const voucher: any = await this.vouchersService.findOne(voucherId);
        if (!voucher) return { error: reply('NO_VOUCHER') };

        if (voucher.status === 'PAID') return { error: reply('ALREADY_PAID', { voucher_number: voucher.voucher_number }) };
        if (voucher.status === 'WAIVED') return { error: reply('NOT_PAYABLE', { voucher_number: voucher.voucher_number }) };
        const validity = dateOnly(voucher.validity_date);
        if (voucher.status === 'EXPIRED' || (validity && onDate > validity)) {
            return { error: reply('EXPIRED', { voucher_number: voucher.voucher_number }) };
        }
        return { voucher };
    }

    /** A school-fee voucher still held for release is pending too: EC waits for it (TAFSD-697). */
    private async academicHeld(cc: number): Promise<boolean> {
        const held = await this.prisma.vouchers.count({
            where: { student_id: cc, released_to_parent_at: null, status: { in: ['UNPAID', 'OVERDUE', 'PARTIALLY_PAID'] } },
        });
        return held > 0;
    }

    /** What UBL collects for an EC voucher: its whole remainder, plus the 1Bill charge for a 1Bill number. */
    private ecAmounts(consumerNumber: string, ec: EcUblVoucher) {
        const charge = isUbl1BillConsumerNumber(consumerNumber) ? ubl1BillCharge(ec.remaining) : 0;
        return { charge, total: ec.remaining + charge };
    }

    /** The inquiry reply for an EC voucher: no due date and no late fee, so one amount throughout. */
    private ecInquiryReply(consumerNumber: string, cc: number, student: UblStudent, ec: EcUblVoucher) {
        const { charge, total } = this.ecAmounts(consumerNumber, ec);
        return reply('OK', {
            consumer_number: consumerNumber,
            onebill_consumer_number: ubl1BillConsumerNumber(cc),
            cc: ublCc(cc),
            student_name: student.full_name,
            gr_number: student.gr_number ?? null,
            campus: student.campuses?.campus_name ?? null,
            class: student.classes?.description ?? null,
            voucher_type: 'EXTRACURRICULAR',
            voucher_number: ec.voucher_number,
            billing_month: ec.label,
            voucher_status: ec.status,
            issue_date: toYmd(ec.issue_date),
            due_date: toYmd(ec.expiry_date),
            validity_date: toYmd(ec.expiry_date),
            currency: 'PKR',
            amount_within_due_date: total,
            amount_after_due_date: total,
            late_fee: 0,
            channel_fee: charge,
            amount_payable: total,
        });
    }

    async billInquiry(dto: UblBillInquiryQueryDto) {
        try {
            const today = pktDate(new Date());
            const r = await this.resolve(dto.consumer_number, today);
            if ('error' in r) return r.error;
            if (r.kind === 'EC') return this.ecInquiryReply(dto.consumer_number, r.cc, r.student, r.ec);
            const { cc, student, voucher } = r;
            const p = this.payable(voucher, today);
            if (p.withinDue.lte(0)) return reply('ALREADY_PAID', { voucher_number: voucher.voucher_number });
            // A 15-digit 1Bill number is quoted the bill + the 1Bill charge; a CC the bill alone.
            const oneBill = isUbl1BillConsumerNumber(dto.consumer_number);
            const withCharge = (amount: Prisma.Decimal) => {
                const bill = Number(amount.toFixed(2));
                const charge = oneBill ? ubl1BillCharge(bill) : 0;
                return { amount: Number(amount.add(charge).toFixed(2)), charge };
            };
            const within = withCharge(p.withinDue);
            const after = withCharge(p.afterDue);
            const now = p.overdue ? after : within;

            return reply('OK', {
                consumer_number: dto.consumer_number,
                onebill_consumer_number: ubl1BillConsumerNumber(cc),
                cc: ublCc(cc),
                student_name: student.full_name,
                gr_number: student.gr_number ?? null,
                campus: student.campuses?.campus_name ?? null,
                class: student.classes?.description ?? null,
                voucher_type: 'SCHOOL_FEE',
                voucher_number: voucher.voucher_number,
                billing_month: voucher.months_label ?? null,
                voucher_status: voucher.status,
                issue_date: toYmd(dateOnly(voucher.issue_date)),
                due_date: toYmd(dateOnly(voucher.due_date)),
                validity_date: toYmd(dateOnly(voucher.validity_date)),
                currency: 'PKR',
                amount_within_due_date: within.amount,
                amount_after_due_date: after.amount,
                late_fee: Number(p.lateFee.toFixed(2)),
                channel_fee: now.charge,
                amount_payable: now.amount,
            });
        } catch (err) {
            this.logger.error('UBL bill inquiry error', err as any);
            return reply('GENERAL_ERROR');
        }
    }

    /**
     * The 08 reply for a transaction TAFS has already booked, or null. The log
     * row outlives a reversed deposit, so a retry of a payment the school has
     * since reversed is still a duplicate, never a second booking. A log row
     * with no deposit yet is a claim still being booked: not a duplicate here,
     * claimTransaction waits on it.
     */
    private async postedReply(transactionId: string) {
        const existing = await this.prisma.deposits.findFirst({
            where: { payment_method: PAYMENT_METHOD_LABEL, reference_number: transactionId },
            select: { id: true },
        });
        if (existing) return reply('DUPLICATE', { transaction_id: transactionId, tafs_receipt_id: String(existing.id) });
        const ecExisting = await this.ecUbl.postedDeposit(transactionId);
        if (ecExisting) return reply('DUPLICATE', { transaction_id: transactionId, tafs_receipt_id: String(ecExisting.id) });
        const logged = await this.prisma.ubl_transactions.findUnique({
            where: { transaction_id: transactionId },
            select: { deposit_id: true },
        });
        if (logged?.deposit_id != null) {
            return reply('DUPLICATE', { transaction_id: transactionId, tafs_receipt_id: String(logged.deposit_id) });
        }
        return null;
    }

    /** Overridden in specs, which run on fake timers. */
    private sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    /**
     * TAFSD-585: insert the transaction's log row (deposit_id empty) before
     * booking. The unique transaction_id lets exactly one request through. A
     * request that loses waits for the winner: once it books, the loser answers
     * 08 with the same receipt; if it fails and frees the id, the loser takes it.
     * A claim left by a process that died mid-booking is taken over once stale.
     */
    private async claimTransaction(
        transactionId: string,
        data: Prisma.ubl_transactionsUncheckedCreateInput,
    ): Promise<{ id: number } | { reply: ReturnType<typeof reply> }> {
        for (let polls = 0; ; polls++) {
            try {
                const row = await this.prisma.ubl_transactions.create({ data: { ...data, deposit_id: null }, select: { id: true } });
                return { id: row.id };
            } catch (err) {
                if ((err as { code?: string })?.code !== 'P2002') throw err;
            }

            const posted = await this.postedReply(transactionId);
            if (posted) return { reply: posted };

            const held = await this.prisma.ubl_transactions.findUnique({
                where: { transaction_id: transactionId },
                select: { id: true, created_at: true },
            });
            if (!held) continue; // freed between our insert and this read: try again
            const staleBefore = new Date(Date.now() - UBL_CLAIM_STALE_MS);
            if (held.created_at < staleBefore) {
                const freed = await this.prisma.ubl_transactions.deleteMany({
                    where: { id: held.id, deposit_id: null, created_at: { lt: staleBefore } },
                });
                if (freed.count > 0) {
                    this.logger.warn(`UBL transaction ${transactionId}: took over a stale claim (log row ${held.id})`);
                    continue;
                }
            }
            if (polls >= UBL_CLAIM_MAX_POLLS) {
                return { reply: reply('GENERAL_ERROR', { response_desc: 'This transaction is still being processed; retry later' }) };
            }
            await this.sleep(UBL_CLAIM_POLL_MS);
        }
    }

    /** Free a claim whose booking failed. Only ever removes a row with no deposit. */
    private async releaseClaim(id: number) {
        try {
            await this.prisma.ubl_transactions.deleteMany({ where: { id, deposit_id: null } });
        } catch (err) {
            this.logger.error(`UBL claim ${id} not released; it frees itself once stale`, err as any);
        }
    }

    async billPayment(dto: UblBillPaymentDto) {
        try {
            // The consumer number decides 1Bill; channel only splits CC payments by where they came in.
            const oneBill = isUbl1BillConsumerNumber(dto.consumer_number);
            // 1Bill payments carry ONEBILL (or nothing, which means the same); CC
            // payments carry how the payer actually paid (agreed with UBL, 18 Nov 2026).
            const method = oneBill ? (dto.payment_method ?? UBL_ONEBILL_METHOD) : dto.payment_method;
            if (!method || (!oneBill && method === UBL_ONEBILL_METHOD)) {
                return reply('INVALID_REQUEST', {
                    response_desc: `payment_method is required for a CC payment: ${UBL_PAYMENT_METHODS.join(', ')}`,
                });
            }
            // instrument_number is optional for every method, cheques included (agreed with UBL; TAFSD-645).
            // UBL sends one payload for every channel (TAFSD-653): a 1Bill payment
            // comes with no channel, and any channel it does carry is ignored.
            if (!oneBill && (!dto.channel || dto.channel === 'ONEBILL')) {
                return reply('INVALID_REQUEST', { response_desc: 'channel is required for a CC: UBC (OTC), IB (INTERNET_BANKING) or APP' });
            }
            const channel = oneBill ? 'ONEBILL' : dto.channel!;

            // Idempotent on UBL's transaction id: a retry after a timeout never books twice.
            const posted = await this.postedReply(dto.transaction_id);
            if (posted) return posted;

            const txnAt = new Date(dto.transaction_datetime);
            if (Number.isNaN(txnAt.getTime())) {
                return reply('INVALID_REQUEST', { response_desc: 'transaction_datetime is not a valid date' });
            }
            const txnDate = pktDate(txnAt);
            const r = await this.resolve(dto.consumer_number, txnDate);
            if ('error' in r) return r.error;
            if (r.kind === 'EC') return await this.payEc(dto, r.cc, r.ec, { txnAt, txnDate, channel, method });
            const { cc, voucher } = r;
            if (dto.voucher_number && dto.voucher_number !== voucher.voucher_number) {
                return reply('VOUCHER_CHANGED', { voucher_number: voucher.voucher_number });
            }

            const p = this.payable(voucher, txnDate);
            if (p.payableNow.lte(0)) return reply('ALREADY_PAID', { voucher_number: voucher.voucher_number });
            const channelFee = new Prisma.Decimal(oneBill ? ubl1BillCharge(Number(p.payableNow.toFixed(2))) : 0);
            const expected = p.payableNow.add(channelFee);
            const received = new Prisma.Decimal(dto.amount);
            if (!received.eq(expected)) {
                return reply('AMOUNT_MISMATCH', { amount_payable: Number(expected.toFixed(2)) });
            }

            // Book only the fee amount — the 1Bill fee is 1Bill's, noted on the deposit.
            const booked = p.payableNow;
            const lateFee = p.overdue ? p.lateFee : new Prisma.Decimal(0);
            const surchargeAllocations = (voucher.voucher_arrear_surcharges ?? [])
                .filter((s: any) => !s.waived)
                .map((s: any) => ({
                    surcharge_id: s.id,
                    amount: Number(Prisma.Decimal.max(new Prisma.Decimal(s.amount).sub(new Prisma.Decimal(s.amount_paid ?? 0)), new Prisma.Decimal(0)).toFixed(2)),
                }))
                .filter((s: any) => s.amount > 0);

            // Heads take what's left, in the voucher's own head order; any gap an
            // attached discount leaves is closed by recordDeposit's discount credit.
            let pool = booked.sub(lateFee).sub(p.surcharges);
            const distributions: Record<string, number> = {};
            for (const h of voucher.voucher_heads ?? []) {
                if (pool.lte(0)) break;
                if (h.student_fees?.is_discount || h.waived || h.student_fees?.status === 'WAIVED') continue;
                const bal = new Prisma.Decimal(h.balance ?? 0);
                if (bal.lte(0)) continue;
                const take = Prisma.Decimal.min(pool, bal);
                distributions[String(h.id)] = Number(take.toFixed(2));
                pool = pool.sub(take);
            }

            const methodNote = [
                `UBL ${channel}`,
                method,
                dto.instrument_number ? `instrument ${dto.instrument_number}` : null,
                dto.branch_code ? `branch ${dto.branch_code}` : null,
                channelFee.gt(0) ? `1Bill fee PKR ${channelFee.toFixed(0)} (not booked)` : null,
            ].filter(Boolean).join(' · ');

            // TAFSD-585: claim the transaction id before booking. The log's unique
            // key is the only thing that stops two copies of one payment (UBL resends
            // after a timeout, often while the first is still running) both passing
            // the duplicate check above and both booking. A database lock can't be
            // held across recordDeposit here: it opens its own transaction, and on a
            // pool of five a lock-holding connection waiting for a second one can stall.
            const claim = await this.claimTransaction(dto.transaction_id, {
                transaction_id: dto.transaction_id,
                consumer_number: dto.consumer_number,
                student_id: cc,
                voucher_id: voucher.id,
                voucher_number: voucher.voucher_number ?? null,
                channel,
                payment_method: method,
                amount_received: received,
                amount_booked: booked,
                channel_fee: channelFee,
                transaction_at: txnAt,
                branch_code: dto.branch_code ?? null,
                payer_bank_code: dto.payer_bank_code ?? null,
                payer_bank_name: dto.payer_bank_name ?? null,
                instrument_number: dto.instrument_number ?? null,
            });
            if ('reply' in claim) return claim.reply;

            try {
                await this.vouchersService.recordDeposit(
                    voucher.id,
                    {
                        amount: Number(booked.toFixed(2)),
                        distributions,
                        late_fee: lateFee.gt(0) ? Number(lateFee.toFixed(2)) : undefined,
                        surcharge_allocations: surchargeAllocations.length ? surchargeAllocations : undefined,
                        payment_method: PAYMENT_METHOD_LABEL,
                        reference_number: dto.transaction_id,
                    } as any,
                    AUDIT_ACTOR,
                );
            } catch (err) {
                // Nothing was booked: free the id so UBL's retry can book it.
                await this.releaseClaim(claim.id);
                throw err;
            }

            // The payment is booked. Nothing below may turn that into an error for
            // UBL: a 99 here would tell the bank to retry a payment TAFS already holds.
            let depositId: number | null = null;
            try {
                const deposit = await this.prisma.deposits.findFirst({
                    where: { payment_method: PAYMENT_METHOD_LABEL, reference_number: dto.transaction_id, student_id: cc },
                    orderBy: { id: 'desc' },
                    select: { id: true },
                });
                depositId = deposit?.id ?? null;
                if (deposit) {
                    await this.prisma.deposits.update({
                        where: { id: deposit.id },
                        data: {
                            deposit_date: txnAt,
                            remarks: methodNote,
                            bank_code: dto.payer_bank_code ?? null,
                            bank_name: dto.payer_bank_name ?? (oneBill ? null : 'UBL'),
                        },
                    });
                }
            } catch (err) {
                this.logger.error(`UBL deposit details not saved for ${dto.transaction_id}`, err as any);
            }

            // The settlement reconciliation reads deposit_id off the log row.
            try {
                await this.prisma.ubl_transactions.update({ where: { id: claim.id }, data: { deposit_id: depositId } });
            } catch (err) {
                this.logger.error(`UBL transaction log not linked to deposit for ${dto.transaction_id}`, err as any);
            }

            try {
                await this.auditLogs.log({
                    entity_type: 'VOUCHER',
                    entity_id: String(voucher.id),
                    action: 'UPDATED',
                    field: 'status',
                    old_value: voucher.status,
                    new_value: 'PAID',
                    changed_by: AUDIT_ACTOR,
                    student_id: cc,
                    note: [
                        `UBL bill payment posted for voucher #${voucher.id}.`,
                        `Booked=Rs. ${booked.toFixed(0)}`,
                        `Received=Rs. ${received.toFixed(0)}`,
                        `Channel=${channel}`,
                        `Method=${method}`,
                        `Txn=${dto.transaction_id}`,
                    ].join(' | '),
                });
            } catch (err) {
                this.logger.error(`UBL audit log not written for ${dto.transaction_id}`, err as any);
            }

            // TAFSD-630: issue and release any exam document this payment cleared. Not
            // awaited: UBL's reply never waits on it, and it never throws.
            if (depositId != null) void this.examDocs.autoReleaseAfterDeposit(depositId);

            return reply('OK', {
                transaction_id: dto.transaction_id,
                tafs_receipt_id: depositId != null ? String(depositId) : null,
                voucher_number: voucher.voucher_number,
                amount_booked: Number(booked.toFixed(2)),
                channel_fee: Number(channelFee.toFixed(2)),
            });
        } catch (err) {
            this.logger.error('UBL bill payment error', err as any);
            return reply('GENERAL_ERROR');
        }
    }

    /**
     * TAFSD-697: a payment of the student's next EC voucher. Its whole
     * remainder (plus the 1Bill charge for a 1Bill number, which is 1Bill's and
     * never booked), booked as an EC deposit through the same rules as the
     * desk's. Claimed in the UBL log first (fee_kind EC), exactly as an
     * academic payment is.
     */
    private async payEc(
        dto: UblBillPaymentDto,
        cc: number,
        ec: EcUblVoucher,
        t: { txnAt: Date; txnDate: string; channel: string; method: string },
    ) {
        if (dto.voucher_number && dto.voucher_number !== ec.voucher_number) {
            return reply('VOUCHER_CHANGED', { voucher_number: ec.voucher_number });
        }
        const { charge, total } = this.ecAmounts(dto.consumer_number, ec);
        const received = new Prisma.Decimal(dto.amount);
        if (!received.eq(new Prisma.Decimal(total))) return reply('AMOUNT_MISMATCH', { amount_payable: total });

        const claim = await this.claimTransaction(dto.transaction_id, {
            transaction_id: dto.transaction_id,
            consumer_number: dto.consumer_number,
            student_id: cc,
            fee_kind: 'EC',
            voucher_id: ec.id,
            voucher_number: ec.voucher_number,
            channel: t.channel,
            payment_method: t.method,
            amount_received: received,
            amount_booked: new Prisma.Decimal(ec.remaining),
            channel_fee: new Prisma.Decimal(charge),
            transaction_at: t.txnAt,
            branch_code: dto.branch_code ?? null,
            payer_bank_code: dto.payer_bank_code ?? null,
            payer_bank_name: dto.payer_bank_name ?? null,
            instrument_number: dto.instrument_number ?? null,
        });
        if ('reply' in claim) return claim.reply;

        let depositId: number;
        try {
            ({ depositId } = await this.ecUbl.book({
                voucherId: ec.id,
                amount: ec.remaining,
                paidOnKey: t.txnDate,
                transactionId: dto.transaction_id,
                bankName: dto.payer_bank_name ?? (charge > 0 ? null : 'UBL'),
                remarks: [
                    `UBL ${t.channel}`,
                    t.method,
                    dto.instrument_number ? `instrument ${dto.instrument_number}` : null,
                    dto.branch_code ? `branch ${dto.branch_code}` : null,
                    charge > 0 ? `1Bill fee PKR ${charge} (not booked)` : null,
                ].filter(Boolean).join(' · '),
            }));
        } catch (err) {
            // Nothing was booked: free the id so UBL's retry can book it.
            await this.releaseClaim(claim.id);
            throw err;
        }

        // Booked. Nothing below may turn that into an error for UBL.
        try {
            await this.prisma.ubl_transactions.update({ where: { id: claim.id }, data: { deposit_id: depositId } });
        } catch (err) {
            this.logger.error(`UBL transaction log not linked to EC deposit for ${dto.transaction_id}`, err as any);
        }
        return reply('OK', {
            transaction_id: dto.transaction_id,
            tafs_receipt_id: String(depositId),
            voucher_number: ec.voucher_number,
            amount_booked: ec.remaining,
            channel_fee: charge,
        });
    }
}
