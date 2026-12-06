import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { dateKey, ecPeriodLabel, todayPktKey } from '../ec-dates.util';
import { remainingOf } from '../ec-money.util';
import { ecVoucherState } from '../ec-voucher-state';
import { EcVoucherPdfService } from '../vouchers/ec-voucher-pdf.service';

/**
 * What a parent sees of an EC voucher. Deliberately narrower than the staff
 * view: no staff names (issued / recorded / waived by), no waive reason, no
 * bank-stamp references, no bulk run ids.
 */
const PARENT_SELECT = {
    id: true,
    voucher_number: true,
    academic_year: true,
    issue_date: true,
    expiry_date: true,
    status: true,
    total_amount: true,
    amount_paid: true,
    amount_waived: true,
    paid_pdf_url: true,
    reissued_to: { select: { id: true, voucher_number: true } },
    reissued_from: { select: { id: true, voucher_number: true } },
    ec_voucher_lines: {
        select: {
            description: true,
            amount: true,
            amount_paid: true,
            waived_amount: true,
            ec_student_charges: { select: { period: true, ec_fee_heads: { select: { name: true } } } },
        },
        orderBy: { sort_order: 'asc' as const },
    },
    ec_deposits: {
        select: { amount: true, deposit_date: true, payment_method: true },
        orderBy: { id: 'asc' as const },
    },
} as const;
type ParentRow = Prisma.ec_vouchersGetPayload<{ select: typeof PARENT_SELECT }>;

export function ecParentVoucherView(v: ParentRow, today: string) {
    const total = Number(v.total_amount);
    const paid = Number(v.amount_paid);
    const waived = Number(v.amount_waived);
    return {
        id: v.id,
        voucher_number: v.voucher_number,
        state: ecVoucherState(v, today),
        academic_year: v.academic_year,
        issue_date: dateKey(v.issue_date),
        expiry_date: dateKey(v.expiry_date),
        total_amount: total,
        amount_paid: paid,
        amount_waived: waived,
        balance: Math.max(total - paid - waived, 0),
        reissued_to: v.reissued_to?.voucher_number ?? null,
        reissued_from: v.reissued_from?.voucher_number ?? null,
        has_receipt: !!v.paid_pdf_url,
        lines: v.ec_voucher_lines.map((l) => {
            const x = { amount: Number(l.amount), amount_paid: Number(l.amount_paid), waived_amount: Number(l.waived_amount) };
            return {
                fee_head_name: l.ec_student_charges.ec_fee_heads.name,
                period_label: ecPeriodLabel(l.ec_student_charges.period),
                description: l.description,
                ...x,
                remaining: remainingOf(x),
            };
        }),
        payments: v.ec_deposits.map((d) => ({ amount: Number(d.amount), deposit_date: dateKey(d.deposit_date), payment_method: d.payment_method })),
    };
}

/**
 * TAFSD-612: a family's extracurricular vouchers in the parent app. Every call
 * checks the CC belongs to the caller's family first; a CC that isn't theirs, is
 * soft-deleted or doesn't exist gets the same 403 (as TAFSD-669), so the reply
 * never says which CCs are real.
 *
 * EC vouchers have no hold / release step: a voucher is the family's to see as
 * soon as it is issued.
 */
@Injectable()
export class EcParentService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly pdf: EcVoucherPdfService,
    ) {}

    private async assertStudentInFamily(cc: number, familyId: number): Promise<void> {
        const student = await this.prisma.students.findFirst({
            where: { cc, family_id: familyId, deleted_at: null },
            select: { cc: true },
        });
        if (!student) throw new ForbiddenException(`Student #${cc} not linked to your family`);
    }

    /** Newest first, with the two balances the fee screen shows. */
    async vouchers(cc: number, familyId: number) {
        await this.assertStudentInFamily(cc, familyId);
        const rows = await this.prisma.ec_vouchers.findMany({
            where: { student_id: cc },
            select: PARENT_SELECT,
            orderBy: [{ issue_date: 'desc' }, { id: 'desc' }],
        });
        const today = todayPktKey();
        const vouchers = rows.map((v) => ecParentVoucherView(v, today));
        const sum = (states: string[]) => vouchers.filter((v) => states.includes(v.state)).reduce((n, v) => n + v.balance, 0);
        return {
            vouchers,
            open_balance: sum(['UNPAID', 'PARTIALLY_PAID']),
            lapsed_balance: sum(['EXPIRED']),
        };
    }

    /**
     * The challan to open: the frozen receipt once PAID, else the current
     * render (stamped EXPIRED once it lapses). Same file staff download.
     */
    async pdfFor(cc: number, voucherId: number, familyId: number): Promise<{ url: string; filename: string }> {
        await this.assertStudentInFamily(cc, familyId);
        // Scoped by student, so a guessed voucher id from another family is a 404.
        const n = await this.prisma.ec_vouchers.count({ where: { id: voucherId, student_id: cc } });
        if (!n) throw new NotFoundException(`Extracurricular voucher #${voucherId} not found`);
        return this.pdf.ensurePdf(voucherId);
    }
}
