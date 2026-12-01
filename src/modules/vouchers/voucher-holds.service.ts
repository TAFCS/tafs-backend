import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { isTemplateDisabled, resolveTemplate } from '../../utils/notification-templates.util';
import { VouchersService } from './vouchers.service';
import { ArrearsHoldAlertType, VoucherNotificationService } from './voucher-notification.service';
import { OldArrears, lastOldMonthLabel, monthLabel, oldArrears } from './old-arrears';

/** Vouchers a parent can still pay. */
const PAYABLE_STATUSES = ['UNPAID', 'OVERDUE', 'EXPIRED', 'PARTIALLY_PAID'];

/**
 * alert_type of the parent alert for a hold. One per held month: the unique key
 * (voucher_id, alert_type) then keeps a follow-up job that holds the same
 * student back for the same month from pushing twice.
 */
export function holdAlertType(feeDate: string): ArrearsHoldAlertType {
    return `ARREARS_HOLD_${Number(feeDate.slice(0, 4))}_${feeDate.slice(5, 7)}`;
}

export const HOLD_TITLE_KEY = 'notif_fee_hold_title';
export const HOLD_BODY_KEY = 'notif_fee_hold_body';
export const HOLD_TITLE_DEFAULT = 'Fee voucher on hold: {month}';
export const HOLD_BODY_DEFAULT =
    "{student_name}'s {month} fee voucher has not been issued because Rs {amount} is still unpaid from {old_month} and earlier. " +
    'Please clear it first. The {month} voucher will be issued after that.';

/** What the parent app shows for a student's hold. */
export interface ParentVoucherHold {
    fee_date: string;
    month_label: string;
    /** Unpaid fees dated in this month or earlier are what hold the voucher. */
    old_month_label: string;
    /** Live: what is still owed on those fees right now. */
    old_arrears_amount: number;
    oldest_unpaid_fee_date: string | null;
    /** True once the old arrears are paid; the school still has to issue the voucher. */
    cleared: boolean;
    /** The voucher to pay, the latest payable one released to the parent. */
    pay_voucher_id: number | null;
    title: string;
    message: string;
}

const money = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

/**
 * TAFSD-639: students a bulk job held back for old arrears (old-arrears.ts).
 *
 * A hold ends when any non-VOID voucher dated on or after its fee date exists
 * for the student, however it was issued (follow-up job, single issuance with
 * the override, a later month's job). Nothing writes that release: readers
 * check it, so deleting that voucher brings the hold back, as it should.
 */
@Injectable()
export class VoucherHoldsService {
    private readonly logger = new Logger(VoucherHoldsService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly vouchersService: VouchersService,
        private readonly notifications: VoucherNotificationService,
    ) {}

    /**
     * Record that `studentCc` was held back from the voucher dated `feeDate`
     * (YYYY-MM-DD), and tell the parent once when `notify` is set.
     *
     * Never throws: the student is already held back and in the job report,
     * and a failed write or push must not fail the job.
     */
    async recordHold(args: {
        studentCc: number;
        feeDate: string;
        jobId: number | null;
        old: OldArrears;
        notify: boolean;
    }): Promise<void> {
        const { studentCc, feeDate, jobId, old, notify } = args;
        const feeDateValue = new Date(`${feeDate}T00:00:00.000Z`);
        try {
            const data = {
                bulk_voucher_job_id: jobId,
                old_arrears_amount: new Prisma.Decimal(old.amount),
                oldest_unpaid_fee_date: old.oldest_unpaid_fee_date
                    ? new Date(`${old.oldest_unpaid_fee_date}T00:00:00.000Z`)
                    : null,
            };
            await this.prisma.voucher_holds.upsert({
                where: { student_cc_fee_date: { student_cc: studentCc, fee_date: feeDateValue } },
                create: { student_cc: studentCc, fee_date: feeDateValue, ...data },
                update: data,
            });
        } catch (err) {
            this.logger.error(`[HOLD] cc ${studentCc} ${feeDate}: could not record the hold: ${(err as Error).message}`);
        }

        if (!notify) return;
        try {
            await this.notifyHold(studentCc, feeDate, old);
        } catch (err) {
            this.logger.error(`[HOLD] cc ${studentCc} ${feeDate}: could not notify the parent: ${(err as Error).message}`);
        }
    }

    private async notifyHold(studentCc: number, feeDate: string, old: OldArrears) {
        const student = await this.prisma.students.findUnique({
            where: { cc: studentCc },
            select: { full_name: true, family_id: true, deleted_at: true },
        });
        if (!student?.family_id || student.deleted_at) return;
        if (await isTemplateDisabled(this.prisma, HOLD_TITLE_KEY)) return;

        // The alert opens the voucher the parent has to pay. Old app versions
        // require a voucher_id on every alert, so with none to point at (the old
        // fees were never on a released voucher) the ledger card alone says it.
        const payVoucherId = await this.payVoucherId(studentCc);
        if (payVoucherId == null) {
            this.logger.log(`[HOLD] cc ${studentCc} ${feeDate}: no payable voucher to link, no alert sent`);
            return;
        }

        const vars = {
            student_name: student.full_name ?? 'Student',
            month: monthLabel(feeDate),
            old_month: lastOldMonthLabel(feeDate),
            amount: money(old.amount),
        };
        const title = await resolveTemplate(this.prisma, HOLD_TITLE_KEY, HOLD_TITLE_DEFAULT, vars);
        const body = await resolveTemplate(this.prisma, HOLD_BODY_KEY, HOLD_BODY_DEFAULT, vars);
        await this.notifications.notifyVoucher(
            student.family_id,
            studentCc,
            payVoucherId,
            holdAlertType(feeDate),
            title,
            body,
        );
    }

    /** The latest payable voucher the parent can see. */
    private async payVoucherId(studentCc: number): Promise<number | null> {
        const v = await this.prisma.vouchers.findFirst({
            where: {
                student_id: studentCc,
                status: { in: PAYABLE_STATUSES },
                released_to_parent_at: { not: null },
            },
            orderBy: [{ fee_date: 'desc' }, { id: 'desc' }],
            select: { id: true },
        });
        return v?.id ?? null;
    }

    /** The student's hold still in force, or null. */
    async activeHold(studentCc: number): Promise<ParentVoucherHold | null> {
        const hold = await this.prisma.voucher_holds.findFirst({
            where: { student_cc: studentCc },
            orderBy: { fee_date: 'desc' },
        });
        if (!hold) return null;

        const issued = await this.prisma.vouchers.findFirst({
            where: { student_id: studentCc, status: { not: 'VOID' }, fee_date: { gte: hold.fee_date } },
            select: { id: true },
        });
        if (issued) return null;

        const feeDate = hold.fee_date.toISOString().slice(0, 10);
        const old = oldArrears(await this.vouchersService.computeArrears(studentCc, hold.fee_date, true), feeDate);
        const month = monthLabel(feeDate);
        const oldMonth = lastOldMonthLabel(feeDate);
        const cleared = old.amount <= 0;
        return {
            fee_date: feeDate,
            month_label: month,
            old_month_label: oldMonth,
            old_arrears_amount: old.amount,
            oldest_unpaid_fee_date: old.oldest_unpaid_fee_date,
            cleared,
            pay_voucher_id: cleared ? null : await this.payVoucherId(studentCc),
            title: cleared ? `${month} voucher coming soon` : `${month} voucher on hold`,
            message: cleared
                ? `The fees from ${oldMonth} and earlier are paid. The school will issue the ${month} voucher.`
                : `The ${month} voucher has not been issued because Rs ${money(old.amount)} is still unpaid from ` +
                  `${oldMonth} and earlier. Please clear it first. The ${month} voucher will be issued after that.`,
        };
    }

    /**
     * Single issuance (POST /vouchers): refuse, with what is owed, when the
     * student still owes fees dated two or more months before `feeDate`. The
     * page shows it and resends with allow_old_arrears to issue anyway.
     */
    async assertNoOldArrears(studentId: number, feeDate: string): Promise<void> {
        const key = feeDate.slice(0, 10);
        const old = oldArrears(await this.vouchersService.computeArrears(studentId, new Date(key), true), key);
        if (old.amount <= 0) return;
        const month = monthLabel(key);
        const oldMonth = lastOldMonthLabel(key);
        throw new ConflictException({
            statusCode: 409,
            code: 'OLD_ARREARS',
            message:
                `This student still owes Rs ${money(old.amount)} from ${oldMonth} and earlier. ` +
                `Under the voucher rule, the ${month} voucher waits until that is cleared.`,
            data: {
                old_arrears_amount: old.amount,
                oldest_unpaid_fee_date: old.oldest_unpaid_fee_date,
                old_arrears_months: old.months,
                old_month_label: oldMonth,
                month_label: month,
            },
        });
    }

    /** activeHold for a parent, after checking the student is in their family. */
    async activeHoldForParent(studentCc: number, familyId: number): Promise<ParentVoucherHold | null> {
        const student = await this.prisma.students.findUnique({
            where: { cc: studentCc },
            select: { family_id: true, deleted_at: true },
        });
        if (!student || student.deleted_at) throw new NotFoundException('Student not found');
        if (student.family_id !== familyId) throw new ForbiddenException('This student is not in your family');
        return this.activeHold(studentCc);
    }
}
