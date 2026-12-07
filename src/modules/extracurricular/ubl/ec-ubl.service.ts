import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { bookEcDepositInTx } from '../deposits/ec-deposit-book';
import { actorOf } from '../ec-common.util';
import { dateKey, todayPktKey } from '../ec-dates.util';
import { ecStateWhere } from '../ec-voucher-state';
import { ecUblOrder, ecUblOrderProblem } from './ec-ubl.order';

/** How a UBL payment is recorded on ec_deposits. */
export const EC_UBL_PAYMENT_METHOD = 'ubl';
const UBL_ACTOR = 'ubl-bank';

export interface EcUblVoucher {
    id: number;
    voucher_number: string;
    student_id: number;
    issue_date: string;
    expiry_date: string;
    status: string;
    total: number;
    remaining: number;
    /** "SCOUTS (SEP 26), SWIMMING (SEP 26)": what the voucher bills. */
    label: string;
    ubl_rank: number | null;
}

const keyDate = (key: string) => new Date(`${key}T00:00:00.000Z`);

/**
 * TAFSD-697: UBL collects EC vouchers against the CC once the student has no
 * school-fee voucher pending (UblService decides that and only then asks here).
 * The student's open EC vouchers (UNPAID / PARTIALLY_PAID, not reissued, not
 * expired) form a queue in the order a super admin set (ecUblOrder); UBL is
 * shown the first, and the next one once that is paid.
 *
 * This is the only EC code UBL reaches. Payments book through
 * bookEcDepositInTx, like the desk's, so every deposit rule still holds.
 */
@Injectable()
export class EcUblService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly auditLogs: AuditLogsService,
    ) {}

    /** The student's open EC vouchers on a day (YYYY-MM-DD, PKT), in UBL order. */
    async queue(cc: number, onKey: string): Promise<EcUblVoucher[]> {
        const rows = await this.prisma.ec_vouchers.findMany({
            where: { student_id: cc, ...ecStateWhere(['UNPAID', 'PARTIALLY_PAID'], keyDate(onKey)) },
            select: {
                id: true,
                voucher_number: true,
                student_id: true,
                issue_date: true,
                expiry_date: true,
                status: true,
                total_amount: true,
                amount_paid: true,
                amount_waived: true,
                ubl_rank: true,
                ec_voucher_lines: { select: { description: true }, orderBy: { sort_order: 'asc' } },
            },
        });
        return ecUblOrder(rows)
            // A voucher issued after the payment day can't be paid on it (rule 7).
            .filter((v) => dateKey(v.issue_date) <= onKey)
            .map((v) => ({
                id: v.id,
                voucher_number: v.voucher_number ?? String(v.id),
                student_id: v.student_id,
                issue_date: dateKey(v.issue_date),
                expiry_date: dateKey(v.expiry_date),
                status: v.status,
                total: Number(v.total_amount),
                remaining: Number(v.total_amount) - Number(v.amount_paid) - Number(v.amount_waived),
                label: v.ec_voucher_lines.map((l) => l.description).join(', '),
                ubl_rank: v.ubl_rank,
            }))
            .filter((v) => v.remaining > 0);
    }

    /**
     * What UBL is shown for a CC once school fees are clear: the first voucher
     * of the queue; else the newest expired one, so the bank can say why; else
     * nothing.
     */
    async next(cc: number, onKey: string): Promise<{ voucher: EcUblVoucher } | { expired: { voucher_number: string } } | null> {
        const [first] = await this.queue(cc, onKey);
        if (first) return { voucher: first };
        const expired = await this.prisma.ec_vouchers.findFirst({
            where: { student_id: cc, ...ecStateWhere(['EXPIRED'], keyDate(onKey)) },
            orderBy: { id: 'desc' },
            select: { id: true, voucher_number: true },
        });
        return expired ? { expired: { voucher_number: expired.voucher_number ?? String(expired.id) } } : null;
    }

    /** The EC deposit UBL already booked under this transaction id, if any. */
    async postedDeposit(transactionId: string): Promise<{ id: number } | null> {
        return this.prisma.ec_deposits.findFirst({
            where: { payment_method: EC_UBL_PAYMENT_METHOD, reference_number: transactionId },
            select: { id: true },
        });
    }

    /** Book a UBL payment of a voucher's whole remainder. Throws as the desk's deposit would. */
    async book(b: { voucherId: number; amount: number; paidOnKey: string; transactionId: string; bankName: string | null; remarks: string }): Promise<{ depositId: number }> {
        const booked = await this.prisma.$transaction(
            (tx) =>
                bookEcDepositInTx(tx, {
                    voucherId: b.voucherId,
                    amount: b.amount,
                    depositDate: keyDate(b.paidOnKey),
                    allocation: 'AUTO',
                    paymentMethod: EC_UBL_PAYMENT_METHOD,
                    reference: b.transactionId,
                    bankName: b.bankName,
                    remarks: b.remarks.slice(0, 500),
                    recordedBy: UBL_ACTOR,
                    recordedByName: 'UBL',
                }),
            { timeout: 20_000 },
        );
        try {
            await this.auditLogs.log({
                entity_type: 'EC_DEPOSIT',
                entity_id: String(booked.depositId),
                action: 'CREATED',
                section: 'finance',
                student_id: booked.studentId,
                new_value: JSON.stringify({
                    voucher: booked.voucherNumber,
                    amount: b.amount,
                    method: EC_UBL_PAYMENT_METHOD,
                    paid_on: b.paidOnKey,
                    reference: b.transactionId,
                    split: Object.fromEntries(booked.split),
                }),
                changed_by: UBL_ACTOR,
            });
        } catch {
            // The payment is booked; a missing audit row must not turn it into an error for the bank.
        }
        return { depositId: booked.depositId };
    }

    // ── The order page (super admin only) ─────────────────────────────────

    private assertSuperAdmin(user: IJwtStaffPayload) {
        if (user?.role !== StaffRole.SUPER_ADMIN) {
            throw new ForbiddenException('Only a super admin can view or change the order UBL collects EC vouchers in.');
        }
    }

    private async student(cc: number) {
        const s = await this.prisma.students.findFirst({
            where: { cc, deleted_at: null },
            select: { cc: true, full_name: true, gr_number: true, campuses: { select: { campus_name: true } }, classes: { select: { description: true } } },
        });
        if (!s) throw new NotFoundException(`No student with CC ${cc}`);
        return { cc: s.cc, full_name: s.full_name, gr_number: s.gr_number, campus: s.campuses?.campus_name ?? null, class: s.classes?.description ?? null };
    }

    async order(user: IJwtStaffPayload, cc: number) {
        this.assertSuperAdmin(user);
        const student = await this.student(cc);
        return { student, vouchers: await this.queue(cc, todayPktKey()) };
    }

    async setOrder(user: IJwtStaffPayload, cc: number, voucherIds: number[]) {
        this.assertSuperAdmin(user);
        await this.student(cc);
        const before = await this.queue(cc, todayPktKey());
        const problem = ecUblOrderProblem(voucherIds, before.map((v) => v.id));
        if (problem) throw new ConflictException(problem);
        await this.prisma.$transaction(
            voucherIds.map((id, i) => this.prisma.ec_vouchers.update({ where: { id }, data: { ubl_rank: i + 1 } })),
        );
        const numberOf = new Map(before.map((v) => [v.id, v.voucher_number]));
        await this.auditLogs.log({
            entity_type: 'EC_VOUCHER',
            entity_id: String(cc),
            action: 'UPDATED',
            field: 'ubl_rank',
            section: 'finance',
            student_id: cc,
            old_value: JSON.stringify(before.map((v) => v.voucher_number)),
            new_value: JSON.stringify(voucherIds.map((id) => numberOf.get(id))),
            changed_by: actorOf(user),
        });
        return this.order(user, cc);
    }
}
