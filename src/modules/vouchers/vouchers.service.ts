import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    InternalServerErrorException,
    Optional,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { Prisma, student_status } from '@prisma/client';
import { DuesEventsService } from '../../common/dues-events/dues-events.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { CreateVoucherDto } from './dto/create-voucher.dto';
import { UpdateVoucherDto } from './dto/update-voucher.dto';
import { RecordVoucherDepositDto } from './dto/record-voucher-deposit.dto';
import { SplitPartiallyPaidDto } from './dto/split-partially-paid.dto';
import { RegenerateVoucherDto } from './dto/regenerate-voucher.dto';
import { StorageService } from '../../common/storage/storage.service';
import { VoucherPdfService } from '../voucher-pdf/voucher-pdf.service';
import { challanClassLabel } from '../voucher-pdf/challan-class-label';
import { getMonthYearLabel, getConsolidatedMonthsLabel, deriveAcademicYear, getInstallmentLabel, resolveVoucherAcademicYear, resolveVoucherAcademicYearLabel, buildVoucherMonthsLabel, termOfHead, resolveTermStartMonth, monthAbsoluteIndex, termRelativeSlot, DEFAULT_TERM_START_MONTH, isEligibleForDisciplineGroup, type TermContext } from '../../common/utils/academic-labels';
import { getClassTermMap } from '../../common/utils/class-terms.util';
import { buildGraduationFilterWhere } from '../../common/utils/graduation-filter.util';
import { dateOnly, pktDateKey, pktToday } from '../../common/utils/pkt-time.util';
import { voucherNumberFor } from '../../utils/ubl.util';
import { buildVoucherFilename } from '../../utils/voucher-filename.util';
import { BulkVoucherLogicService } from './bulk-voucher-logic.service';
import { BatchPreviewDto } from './dto/batch-preview.dto';
import { getMonthlyFeeDates } from '../bulk-voucher-jobs/utils/bulk-date.utils';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { VoucherNotificationService, dateFromPktKey } from './voucher-notification.service';
import archiver from 'archiver';
import { PDFDocument } from 'pdf-lib';
import { orderVoucherHeads, OrderableHead } from './voucher-head-order.util';
import { discountLeftUnusedByCash } from './discount-overcollection';
import { isFatherRelationship } from './invalidate-unpaid-pdfs';
import { countVoucherStatuses } from './voucher-status-counts';
import type { Response } from 'express';
import { ScopeService } from '../../common/scope/scope.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';

const SPLIT_PREFIX_MAX_DB_LEN = 255;
const SF_PREFIX_MAX = 50;

// Set to false before going to production.
const DEV_ALLOW_VOID_DEPOSITS = false;



import {
    FAMILY_CREDIT_KIND,
    FAMILY_CREDIT_METHOD,
    type FamilyCreditKind,
    assertCreditCovers,
    assertExcessClearsVoucher,
    assertHasFamily,
    creditReversalEntry,
    lockFamilyCreditBalance,
    rs,
    sumLedger,
} from './family-credit';

const VOUCHER_INCLUDE = {
    students: {
        select: {
            cc: true,
            full_name: true,
            gr_number: true,
            gender: true,
            family_id: true,
            // Current placement, as opposed to the voucher's own campus_id /
            // class_id / section_id, which are frozen at generation time. The
            // list surfaces both so a promoted student's older vouchers read
            // unambiguously.
            campus_id: true,
            class_id: true,
            section_id: true,
            classes: { select: { id: true, description: true, class_code: true, academic_system: true } },
            sections: { select: { id: true, description: true } },
            houses: { select: { id: true, house_name: true, house_color: true } },
            student_guardians: {
                include: { guardians: { select: { full_name: true } } },
            },
            student_admissions: {
                select: { discipline: true, academic_system: true, requested_grade: true, application_date: true },
                orderBy: { application_date: 'desc' as const },
            },
        },
    },
    campuses: {
        select: { id: true, campus_name: true },
    },
    classes: {
        select: { id: true, description: true, class_code: true, academic_system: true },
    },
    sections: {
        select: { id: true, description: true },
    },
    bank_accounts: {
        select: { id: true, bank_name: true, account_title: true, account_number: true, branch_code: true, bank_address: true, iban: true },
    },
    voucher_heads: {
        include: {
            student_fees: {
                include: {
                    fee_types: true,
                    student_fee_bundles: {
                        include: {
                            student_fees: {
                                select: { installment_id: true }
                            }
                        }
                    },
                    student_fee_installments: {
                        include: { fee_types: true }
                    },
                    discount_presets: true,
                    scholarship_presets: true,
                }
            }
        }
    },
    voucher_arrear_surcharges: true,
    deposit_allocations: {
        include: {
            deposits: {
                select: {
                    id: true,
                    deposit_date: true,
                    payment_method: true,
                    reference_number: true,
                },
            },
        },
        orderBy: [{ id: 'asc' as const }],
    },
};

// ─── PAY IMMEDIATELY ─────────────────────────────────────────────────────
// The rules live here and only here. create() (single + bulk issuance) and
// splitPartiallyPaid() (the balance voucher) both call isPayImmediate() and
// payImmediateDueDate() — they share no other code, so do not re-inline the
// rule at either call site. Full spec: src/modules/vouchers/CLAUDE.md.
const PAY_IMMEDIATE_MIN_UNPAID_VOUCHERS = 2;
const PAY_IMMEDIATE_DUE_DAYS = 4; // default days to pay; a Sunday due date moves to Monday — see payImmediateDueDate

/**
 * True when the student has not paid the last two vouchers issued to them.
 *
 * `arrears` must be computeArrears() for the voucher being issued, so it only
 * holds heads with fee_date strictly BEFORE the new voucher's own fee_date —
 * the current fee_date is ignored by construction.
 *
 * Both conditions are required: the arrears span at least two distinct
 * fee_dates AND at least two distinct target months. Annual billing puts
 * twelve target months on ONE fee_date — one unpaid voucher, not two — and
 * must not fire; counting target months alone got that wrong.
 */
export function isPayImmediate(arrears: {
    rows: Array<{ isSurcharge: boolean; fee_date: string }>;
    surcharge_groups: unknown[];
}): boolean {
    const unpaidFeeDates = new Set(
        arrears.rows
            .filter((r) => !r.isSurcharge && r.fee_date !== 'undated')
            .map((r) => r.fee_date),
    );
    // surcharge_groups is one entry per distinct (academic_year, target_month).
    return (
        unpaidFeeDates.size >= PAY_IMMEDIATE_MIN_UNPAID_VOUCHERS &&
        arrears.surcharge_groups.length >= PAY_IMMEDIATE_MIN_UNPAID_VOUCHERS
    );
}

/**
 * Default due date AND validity date for a PAY IMMEDIATELY voucher: issue_date
 * + 4 days, and if that lands on a Sunday, + 5 so it falls on the Monday
 * (issued Wednesday, due the next Monday). Sundays in between are not skipped.
 * The result is never a Sunday. Only a default: the issuer may send their own
 * dates with pay_immediately_custom_dates (TAFSD-174).
 */
export function payImmediateDueDate(issueDate: Date): Date {
    // UTC arithmetic — these are @db.Date columns stored at UTC midnight, and
    // local-time setDate()/getDay() would drift a day on a server with a
    // negative offset.
    const d = new Date(issueDate);
    d.setUTCDate(d.getUTCDate() + PAY_IMMEDIATE_DUE_DAYS);
    if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1); // Sunday -> Monday
    return d;
}

/** Statuses that mean a voucher still has money owing on it (TAFSD-420). */
const STILL_UNPAID_VOUCHER_STATUSES = ['UNPAID', 'OVERDUE', 'EXPIRED', 'PARTIALLY_PAID'];

/**
 * TAFSD-420: should a new PAY IMMEDIATELY voucher carry the repeat line (TO RETAIN ACCESS TO FACILITIES)?
 *
 * `previous` is the student's most recent live voucher on or before the new one's
 * fee_date (see findPreviousVoucherForRepeat). It must be read BEFORE supersession
 * voids it, or it would never look unpaid. Yes when it was PAY IMMEDIATELY too and
 * still owes money, so the second and every later consecutive one carries the line.
 *
 * Re-issuing the SAME fee_date is the same bill again, not an escalation, so it
 * keeps whatever level the bill it replaces had.
 */
export function isRepeatPayImmediate(
    previous: {
        pay_immediately: boolean;
        pay_immediately_repeat: boolean;
        status: string | null;
        fee_date: Date | null;
    } | null,
    feeDate: Date,
): boolean {
    if (!previous?.pay_immediately || !previous.fee_date) return false;
    if (!STILL_UNPAID_VOUCHER_STATUSES.includes(previous.status ?? '')) return false;
    if (new Date(previous.fee_date).getTime() >= new Date(feeDate).getTime()) {
        return previous.pay_immediately_repeat;
    }
    return true;
}

/**
 * Arrear surcharges for a split's BALANCE voucher (splitPartiallyPaid, Step 8).
 *
 * The balance voucher is a new unpaid voucher of its own, so it inherits none of
 * the original voucher's surcharge rows — not its waivers, and not surcharges for
 * months it no longer carries (a balance holding only this month's fees used to
 * print "previous months' late payment surcharge — surcharge waived" for a month
 * the partial payment had cleared; voucher #10880).
 *
 * Like create(), it gets one surcharge per arrear month — a month with an unpaid,
 * non-discount head whose fee_date is before the balance voucher's own — but only
 * for what of that month's surcharge is still unpaid. Auto-fill pays a month's
 * surcharge before its fees, so a family can have paid July's surcharge and run
 * short on July's fees; charging it again would bill it twice. A month with no
 * surcharge row on the original is charged the standard Rs 1,000.
 *
 * Returns the rows to insert; the caller applies the split form's Charge/Waive
 * toggle (dto.waive_surcharge), exactly as create() does.
 */
export function splitBalanceSurcharges(
    balanceHeads: Array<{
        student_fees: {
            fee_date: Date | string | null;
            target_month: number | null;
            academic_year: string | null;
            is_discount?: boolean | null;
        } | null;
        net_amount: Prisma.Decimal | number | string;
    }>,
    originalSurcharges: Array<{
        arrear_fee_date: Date;
        arrear_month: number;
        arrear_year: string;
        amount: Prisma.Decimal | number | string | null;
        amount_paid: Prisma.Decimal | number | string | null;
    }>,
    balanceFeeDate: Date | null,
): Array<{ arrear_fee_date: Date; arrear_month: number; arrear_year: string; amount: Prisma.Decimal }> {
    if (!balanceFeeDate) return [];

    const months = new Map<string, { feeDate: Date; month: number; year: string }>();
    for (const { student_fees: sf, net_amount } of balanceHeads) {
        if (!sf || sf.is_discount || !sf.fee_date || sf.target_month == null || !sf.academic_year) continue;
        if (new Prisma.Decimal(net_amount).lte(0)) continue;
        const feeDate = new Date(sf.fee_date);
        if (feeDate >= balanceFeeDate) continue; // current period — not an arrear
        const key = `${sf.academic_year}_${sf.target_month}`;
        const seen = months.get(key);
        if (!seen || feeDate < seen.feeDate) {
            months.set(key, { feeDate, month: sf.target_month, year: sf.academic_year });
        }
    }

    const rows: Array<{ arrear_fee_date: Date; arrear_month: number; arrear_year: string; amount: Prisma.Decimal }> = [];
    for (const [key, m] of months) {
        const orig = originalSurcharges.find((s) => `${s.arrear_year}_${s.arrear_month}` === key);
        // Same Rs 1,000 per arrear month as create() / computeArrears().
        const owed = new Prisma.Decimal(orig?.amount ?? 1000).sub(new Prisma.Decimal(orig?.amount_paid ?? 0));
        if (owed.lte(0)) continue;
        rows.push({
            arrear_fee_date: orig?.arrear_fee_date ?? m.feeDate,
            arrear_month: m.month,
            arrear_year: m.year,
            amount: owed,
        });
    }
    return rows;
}

/**
 * TAFSD-622: the status of a voucher that owes money and has had nothing paid on
 * it. Every path that puts a voucher back to unpaid (split undo, reactivating a
 * superseded voucher, clearing or reversing a deposit, un-waive) uses this, so it
 * lands where the midnight scheduler (vouchers-scheduler.service.ts) would put it:
 * EXPIRED once the validity date has passed, else OVERDUE once the due date has,
 * else UNPAID. Those paths used to choose only between OVERDUE and UNPAID, so a
 * voucher that had expired came back OVERDUE until the next night (CC 7542's
 * #14186, 27 Nov). "Today" is the Pakistan date, compared against the @db.Date
 * columns at UTC midnight, exactly as the scheduler compares them.
 */
export function unpaidVoucherStatus(
    dueDate: Date | string | null | undefined,
    validityDate: Date | string | null | undefined,
    now: Date = new Date(),
): 'EXPIRED' | 'OVERDUE' | 'UNPAID' {
    const today = dateFromPktKey(pktDateKey(now));
    if (validityDate && new Date(validityDate) < today) return 'EXPIRED';
    if (dueDate && new Date(dueDate) < today) return 'OVERDUE';
    return 'UNPAID';
}

/**
 * The late fee the challan prints between PAYABLE BY and PAYABLE AFTER DUE DATE.
 * Every writer stores total_payable_after_due = before_due + late fee, so the
 * stored gap is the truth. The paid half of a split stores a gap only when the
 * family actually paid the due-date late fee (`late_fee_deposited`); otherwise
 * before === after and hardcoding 1,000 printed an after-due total the voucher
 * never had (#232). Vouchers with no stored after-due total fall back to the
 * old flat 1,000.
 */
export function pdfLateFeeAmount(voucher: {
    late_fee_charge: boolean | null;
    total_payable_before_due: Prisma.Decimal | number | string | null;
    total_payable_after_due: Prisma.Decimal | number | string | null;
}): number {
    if (!voucher.late_fee_charge) return 0;
    const after = Number(voucher.total_payable_after_due ?? 0);
    if (after <= 0) return 1000;
    return Math.max(after - Number(voucher.total_payable_before_due ?? 0), 0);
}

/**
 * Payable totals for the PAID half of a split (TAFSD-285).
 * before = fee heads + paid arrear surcharges; after = before + due-date late
 * fee actually collected. When lateFeeDeposited is 0, after === before so the
 * receipt prints no LATE PAYMENT SURCHARGE (#232).
 */
export function splitPaidPayableTotals(
    paidHeadsTotal: Prisma.Decimal,
    paidArrearSurchargeTotal: Prisma.Decimal,
    lateFeeDeposited: Prisma.Decimal,
): { beforeDue: Prisma.Decimal; afterDue: Prisma.Decimal } {
    const beforeDue = paidHeadsTotal.add(paidArrearSurchargeTotal);
    return { beforeDue, afterDue: beforeDue.add(lateFeeDeposited) };
}

/** Cheap row for serving a stored PDF — no heads, deposits, or siblings. */
const PDF_FREEZE_SELECT = {
    id: true,
    student_id: true,
    status: true,
    pdf_url: true,
    paid_pdf_url: true,
    paid_pdf_filename: true,
    waived_pdf_url: true,
    waived_pdf_filename: true,
    fee_date: true,
    students: { select: { gr_number: true } },
};

type PdfFreezeRow = {
    id: number;
    student_id: number;
    status: string | null;
    pdf_url: string | null;
    paid_pdf_url: string | null;
    paid_pdf_filename: string | null;
    waived_pdf_url: string | null;
    waived_pdf_filename: string | null;
    fee_date: Date | string | null;
    students: { gr_number: string | null } | null;
};

// An audit-log entry queued during a transaction and flushed after it commits.
// `changed_by` is intentionally omitted here — it's supplied by flushAuditEvents().
type VoucherAuditEvent = {
    entity_type: string;
    entity_id: string;
    action: string;
    field?: string | null;
    old_value?: string | null;
    new_value?: string | null;
    student_id?: number | null;
    note: string;
};

/** Voucher statuses waiveVoucher() accepts — anything still owing money. */
const WAIVABLE_VOUCHER_STATUSES = ['UNPAID', 'OVERDUE', 'EXPIRED', 'PARTIALLY_PAID'];

@Injectable()
export class VouchersService {
    private readonly logger = new Logger(VouchersService.name);
    private static readonly missingVoucherMessage =
        'Challan not yet generated — please contact the school office.';

    constructor(
        private readonly prisma: PrismaService,
        private readonly storage: StorageService,
        private readonly pdfService: VoucherPdfService,
        private readonly bulkLogic: BulkVoucherLogicService,
        private readonly auditLogs: AuditLogsService,
        private readonly voucherNotificationService: VoucherNotificationService,
        private readonly scope: ScopeService,
        // TAFSD-729: tells the voucher Run a student's dues may have reached zero.
        @Optional() private readonly duesEvents?: DuesEventsService,
    ) { }

    /**
     * Ids among `voucherIds` the caller may see — by the voucher's snapshot
     * placement or the student's current one, the two views findAll offers —
     * across every student dimension — campus, segment, class, section — via
     * ScopeService.whereForVouchers, so no hand-rolled check can drop one.
     *
     * `user` is optional and omitted entirely skips the check. That is only for
     * internal callers with no live request (the bulk-voucher job); every staff
     * route MUST thread its caller through.
     */
    private async visibleVoucherIds(user: IJwtStaffPayload | undefined, voucherIds: number[]): Promise<Set<number>> {
        if (!user || this.scope.isUnrestricted(user)) return new Set(voucherIds);
        const rows = await this.prisma.vouchers.findMany({
            // Either placement, matching what findAll can list: the student
            // today ('current', the list's default) or the voucher as issued
            // ('as_issued'). Snapshot-only made a promoted student's older
            // vouchers show in the list but 404 on download.
            where: {
                id: { in: voucherIds },
                OR: [this.scope.whereForVouchers(user), { students: this.scope.whereForStudents(user) }],
            },
            select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
    }

    /**
     * Non-throwing single-voucher counterpart of visibleVoucherIds. Used to turn
     * a 403 into a 404 on :id lookups, per the scope/tile-permission handoff: a
     * 403 would confirm the voucher exists at another campus.
     */
    private async canSeeVoucher(user: IJwtStaffPayload | undefined, voucher: { id: number }): Promise<boolean> {
        return (await this.visibleVoucherIds(user, [voucher.id])).has(voucher.id);
    }

    /** Throws 404 unless the caller may see voucher `id`. */
    async assertVoucherVisible(user: IJwtStaffPayload, id: number): Promise<void> {
        if (!(await this.canSeeVoucher(user, { id }))) {
            throw new NotFoundException(`Voucher ${id} not found`);
        }
    }

    /**
     * Throws 404 unless student `studentId` is in the caller's scope. Guards
     * every route keyed by a student (by-student list, arrears, previews) and
     * the TARGET student of a new voucher, or a scoped user could read or issue
     * for a student outside their reach. Deliberately a standalone check the
     * controller calls BEFORE create(), rather than a change inside create()
     * itself — create() is also called from the bulk-voucher pipeline's
     * fire-and-forget async job (see BulkVoucherJobsService.processJob),
     * where there is no live request/caller to thread through safely.
     */
    async assertStudentVisible(user: IJwtStaffPayload, studentId: number): Promise<void> {
        if (this.scope.isExempt(user)) return;
        const student = await this.prisma.students.findUnique({
            where: { cc: studentId },
            select: { campus_id: true, class_id: true, section_id: true, classes: { select: { segment_id: true } } },
        });
        if (!student || !this.scope.canSeeStudent(user, {
            campus_id: student.campus_id,
            class_id: student.class_id,
            section_id: student.section_id,
            segment_id: student.classes?.segment_id ?? null,
        })) {
            throw new NotFoundException(`Student ${studentId} not found`);
        }
    }

    /** The student a voucher belongs to; 404 when there is no such voucher. */
    async studentIdOfVoucher(id: number): Promise<number> {
        const v = await this.prisma.vouchers.findUnique({ where: { id }, select: { student_id: true } });
        if (!v) throw new NotFoundException(`Voucher ${id} not found`);
        return v.student_id;
    }

    /** Kept for the Single Voucher Issuance call site — see assertStudentVisible. */
    async assertCanIssueFor(user: IJwtStaffPayload, studentId: number): Promise<void> {
        return this.assertStudentVisible(user, studentId);
    }

    // True for student_fees rows produced by splitPartiallyPaid() — these are a
    // re-allocation of an already-issued fee by amount (PARTIAL/BALANCE PAYMENT OF …),
    // not a fresh discount grant, so they must never show a discount on the voucher.
    private isSplitPaymentPrefix(prefix: string | null | undefined): boolean {
        const p = (prefix ?? '').trim().toUpperCase();
        return p.startsWith('PARTIAL PAYMENT OF') || p.startsWith('BALANCE PAYMENT OF');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Gross-amount resolution.
    //
    // class_fee_schedule is the SINGLE SOURCE OF TRUTH for a fee head's gross
    // ("before discount") price. student_fees.amount_before_discount is NOT used:
    // it is a per-row copy that goes stale whenever the published class price is
    // revised, which produced vouchers whose printed "before discount" line and
    // stored discount_amount snapshot disagreed (e.g. schedule 19,995 vs row
    // 15,995 on the same head). Both voucher creation and the PDF read path go
    // through these two helpers so they can never drift apart again.
    // ─────────────────────────────────────────────────────────────────────────

    /** Normalises "2026-27" / "2026-2027" to a single comparable form. */
    private normalizeAcademicYear(ay: string | null | undefined): string {
        const parts = (ay ?? '').split('-');
        if (parts.length !== 2) return ay ?? '';
        const start = parts[0].trim();
        const endRaw = parts[1].trim();
        const end = endRaw.length === 2 ? `${start.slice(0, 2)}${endRaw}` : endRaw;
        return `${start}-${end}`;
    }

    /**
     * Builds a "feeTypeId|academicYear" → gross amount map from class_fee_schedule.
     * A campus-specific row wins over a null-campus (all-campus) row for the same key.
     * `client` accepts a transaction client so voucher creation can use it inside its tx.
     */
    private async buildScheduleGrossMap(
        client: { class_fee_schedule: { findMany: Function } },
        classId: number | null | undefined,
        campusId: number | null | undefined,
        feeTypeIds: number[],
        academicYears: string[],
    ): Promise<Map<string, number>> {
        const map = new Map<string, number>();
        const years = [...new Set(academicYears.map((y) => this.normalizeAcademicYear(y)).filter(Boolean))];
        const ids = [...new Set(feeTypeIds.filter((id) => id != null))];
        if (ids.length === 0 || years.length === 0 || classId == null) return map;

        const rows = await client.class_fee_schedule.findMany({
            where: {
                class_id: classId,
                fee_id: { in: ids },
                academic_year: { in: years },
                OR: [{ campus_id: campusId }, { campus_id: null }],
            },
        });

        for (const row of rows as any[]) {
            const key = `${row.fee_id}|${this.normalizeAcademicYear(row.academic_year)}`;
            if (!map.has(key) || row.campus_id != null) {
                map.set(key, Number(row.amount));
            }
        }
        return map;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Audit-logging helpers.
    //
    // Every data-mutating operation in this service must leave a descriptive
    // audit trail so an admin can reconstruct exactly what happened. Side effects
    // that occur INSIDE a $transaction (voiding/reactivating other vouchers,
    // unlocking fee heads, etc.) are collected into a `VoucherAuditEvent[]` sink
    // during the transaction and flushed via `flushAuditEvents()` AFTER it commits
    // — so nothing is logged for work that ends up rolled back, and no write goes
    // through the transaction client.
    // ─────────────────────────────────────────────────────────────────────────
    private static readonly MONTH_NAMES = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ];

    private monthName(month?: number | null): string | null {
        if (!month || month < 1 || month > 12) return null;
        return VouchersService.MONTH_NAMES[month - 1];
    }

    private fmtDate(d: Date | string | null | undefined): string {
        if (!d) return 'N/A';
        return new Date(d).toLocaleDateString('en-PK', { day: 'numeric', month: 'short', year: 'numeric' });
    }

    private fmtMoney(amount: Prisma.Decimal | number | string | null | undefined): string {
        if (amount === null || amount === undefined) return 'N/A';
        return `Rs. ${Number(amount).toLocaleString()}`;
    }

    // Human label for a fee head's billing period, e.g. "Aug 2025" — falls back to
    // the fee_date, then the target/month number, then the raw id.
    private feeHeadPeriodLabel(sf: any): string {
        if (sf?.fee_date) {
            return new Date(sf.fee_date).toLocaleDateString('en-PK', { month: 'short', year: 'numeric' });
        }
        const m = this.monthName(sf?.target_month ?? sf?.month);
        if (m) return sf?.academic_year ? `${m} ${sf.academic_year}` : m;
        return sf?.id != null ? `fee #${sf.id}` : 'fee';
    }

    private async flushAuditEvents(
        events: VoucherAuditEvent[],
        changedBy: string,
        parentId?: number | null,
    ): Promise<void> {
        for (const e of events) {
            await this.auditLogs.log({
                entity_type: e.entity_type,
                entity_id: e.entity_id,
                action: e.action,
                field: e.field ?? null,
                old_value: e.old_value ?? null,
                new_value: e.new_value ?? null,
                changed_by: changedBy,
                student_id: e.student_id ?? null,
                note: e.note,
                parent_id: parentId ?? null,
            });
        }
    }

    /**
     * Plan which of a student's existing vouchers a newly generated voucher for
     * `feeDate` supersedes.
     *
     * Rule (blunt, by fee date): any not-fully-paid voucher — status UNPAID /
     * OVERDUE / EXPIRED / PARTIALLY_PAID — whose fee_date is on or before
     * `feeDate`. Nothing about head overlap; the new voucher is simply the
     * current bill for its period and everything before it.
     *
     * WAIVED vouchers (and their heads) are deliberately never superseded or
     * absorbed — a waiver is a permanent write-off, so the head must not
     * reappear on a later voucher.
     *
     * Returns:
     *  - voidVoucherIds: to flip to VOID after the new voucher exists.
     *  - absorbFeeIds:  every still-outstanding (outstanding > 0), non-discount
     *    head fee id on those vouchers, to fold into the new voucher so nothing
     *    is orphaned and delete-time reactivation stays exact. For a
     *    PARTIALLY_PAID predecessor this is the unpaid remainder only
     *    (amount - amount_paid); the paid portion stays recorded against the
     *    now-VOID voucher via its deposit_allocations.
     *
     *  - meta: id / number / prior status, for audit lines.
     *
     * PAID vouchers are never touched.
     */
    private async _planFeeDateSupersession(
        tx: Prisma.TransactionClient,
        studentId: number,
        feeDate: Date,
    ): Promise<{
        voidVoucherIds: number[];
        absorbFeeIds: number[];
        meta: { id: number; voucher_number: string | null; status: string | null }[];
    }> {
        const meta = await tx.vouchers.findMany({
            where: {
                student_id: studentId,
                fee_date: { lte: feeDate },
                status: { in: ['UNPAID', 'OVERDUE', 'EXPIRED', 'PARTIALLY_PAID'] },
            },
            select: { id: true, voucher_number: true, status: true },
        });
        const voidVoucherIds = meta.map((v) => v.id);
        if (voidVoucherIds.length === 0) return { voidVoucherIds, absorbFeeIds: [], meta };

        const heads = await tx.voucher_heads.findMany({
            where: { voucher_id: { in: voidVoucherIds } },
            select: {
                student_fee_id: true,
                student_fees: {
                    select: {
                        is_discount: true,
                        status: true,
                        amount: true,
                        amount_paid: true,
                        amount_before_discount: true,
                    },
                },
            },
        });
        const absorb = new Set<number>();
        for (const h of heads) {
            if (h.student_fee_id == null) continue;
            const sf = h.student_fees;
            if (!sf || sf.is_discount) continue;
            if (sf.status === 'PAID' || sf.status === 'DISCOUNT' || sf.status === 'WAIVED') continue;
            const outstanding =
                Number(sf.amount ?? sf.amount_before_discount ?? 0) - Number(sf.amount_paid ?? 0);
            if (outstanding <= 0) continue;
            absorb.add(h.student_fee_id);
        }
        return { voidVoucherIds, absorbFeeIds: [...absorb], meta };
    }

    /**
     * TAFSD-511: a fee head is billed on one live voucher at a time. Refuses when
     * any of `feeIds` still owed (not PAID / WAIVED / a discount) already sits on
     * a live voucher (UNPAID / OVERDUE / EXPIRED / PARTIALLY_PAID) outside
     * `exceptVoucherIds`: the vouchers this issue supersedes, or the voucher
     * being split.
     *
     * Supersession only voids vouchers with fee_date on or before the new one, so
     * issuing an earlier fee date after a later voucher used to leave both live
     * with the same heads. Paying one then left the other billing them again
     * (CC 8144: Dec voucher #14238 kept the Nov heads paid through #14239).
     */
    private async _assertHeadsNotOnOtherLiveVoucher(
        client: Prisma.TransactionClient,
        feeIds: number[],
        exceptVoucherIds: number[],
    ): Promise<void> {
        if (feeIds.length === 0) return;
        const clashes = await client.voucher_heads.findMany({
            where: {
                student_fee_id: { in: feeIds },
                ...(exceptVoucherIds.length ? { voucher_id: { notIn: exceptVoucherIds } } : {}),
                vouchers: { status: { in: ['UNPAID', 'OVERDUE', 'EXPIRED', 'PARTIALLY_PAID'] } },
                student_fees: { is_discount: false, status: { notIn: ['PAID', 'WAIVED', 'DISCOUNT'] } },
            },
            select: {
                voucher_id: true,
                student_fees: {
                    select: { id: true, fee_date: true, target_month: true, academic_year: true, fee_types: { select: { description: true } } },
                },
                vouchers: { select: { voucher_number: true, fee_date: true, status: true } },
            },
            orderBy: [{ voucher_id: 'asc' }, { student_fee_id: 'asc' }],
        });
        if (clashes.length === 0) return;

        const byVoucher = new Map<number, typeof clashes>();
        for (const c of clashes) byVoucher.set(c.voucher_id, [...(byVoucher.get(c.voucher_id) ?? []), c]);
        const parts = [...byVoucher.entries()].map(([vid, rows]) => {
            const v = rows[0].vouchers;
            const fd = v?.fee_date ? new Date(v.fee_date).toISOString().slice(0, 10) : 'no fee date';
            const heads = rows
                .map((r) => `${r.student_fees?.fee_types?.description ?? 'Fee'} ${this.feeHeadPeriodLabel(r.student_fees)}`)
                .join(', ');
            return `voucher #${vid} (no. ${v?.voucher_number || 'N/A'}, ${v?.status}, fee date ${fd}) already bills ${heads}`;
        });
        throw new BadRequestException(
            `These fees are already on another unpaid voucher: ${parts.join('; ')}. ` +
            `Issuing this one would bill them twice. Delete or regenerate that voucher first.`,
        );
    }

    // PAY IMMEDIATELY frontend enabler — see CLAUDE.md. Gated behind
    // app_config.pay_immediately_enabled so the auto-detection can be
    // deployed dormant (seeded 'false') and switched on later from
    // /admin/developer without a code change. No cache: every call reads
    // Postgres directly, same as the rest of app_config (see AppConfigService)
    // — a toggle takes effect on the very next voucher issued.
    private async isPayImmediateEnabled(tx: Prisma.TransactionClient): Promise<boolean> {
        const row = await tx.app_config.findUnique({ where: { key: 'pay_immediately_enabled' } });
        return row?.value === 'true';
    }

    // TAFSD-625: the REVISED stamp (TAFSD-419) and the repeat PAY IMMEDIATELY
    // line (TAFSD-420, TO RETAIN ACCESS TO FACILITIES since TAFSD-652) are paused. Each stays off unless its
    // app_config row is 'true'; a missing row means off. While off, no new
    // voucher is flagged and no PDF draws the line, including vouchers flagged
    // before the pause. Setting the row to 'true' restores the old behaviour.
    private async voucherStampFlags(
        client: Pick<Prisma.TransactionClient, 'app_config'>,
    ): Promise<{ revised: boolean; repeat: boolean }> {
        const rows = await client.app_config.findMany({
            where: { key: { in: ['voucher_revised_enabled', 'pay_immediately_repeat_enabled'] } },
            select: { key: true, value: true },
        });
        const on = (key: string) => rows.some((r) => r.key === key && r.value === 'true');
        return { revised: on('voucher_revised_enabled'), repeat: on('pay_immediately_repeat_enabled') };
    }

    /**
     * The head that defines a split's balance-voucher period: the one on the
     * voucher's own fee_date (the "current period" head), else the first head.
     */
    private splitFeeRef(
        original: { fee_date: Date | null },
        heads: Array<{ student_fees: any }>,
    ) {
        const current = heads.find((h) => {
            const fd = h.student_fees?.fee_date;
            return fd && original.fee_date && new Date(fd).getTime() === new Date(original.fee_date).getTime();
        });
        return current?.student_fees ?? heads[0]?.student_fees ?? null;
    }

    /**
     * PAY IMMEDIATELY for a split's balance voucher — the same isPayImmediate()
     * rule and system-settings toggle create() uses for single + bulk issuance,
     * with arrears taken relative to the balance voucher's own fee_date.
     *
     * Reads the state BEFORE the split moves anything: use_nearest_future_fee_date
     * / balance_fee_date re-date a partially-paid head's balance, and whether the
     * family has two unpaid vouchers must not depend on where that option files
     * it. Also what lets the deposit page preview it (previewSplitPayImmediate):
     * both callers ask this one method, so they can't disagree.
     */
    private async splitPayImmediate(
        client: Prisma.TransactionClient,
        original: { student_id: number; fee_date: Date | null },
        heads: Array<{ student_fees: any }>,
    ): Promise<boolean> {
        const targetFeeDate = this.splitFeeRef(original, heads)?.fee_date ?? original.fee_date;
        if (!targetFeeDate) return false; // no arrears without a fee_date, as in create()
        const arrears = await this.computeArrears(original.student_id, new Date(targetFeeDate), false, client);
        return isPayImmediate(arrears) && (await this.isPayImmediateEnabled(client));
    }

    /**
     * TAFSD-420: the voucher isRepeatPayImmediate() compares against. VOID is left
     * out because something newer stands in its place, and WAIVED because a
     * write-off is not an unpaid bill.
     */
    private findPreviousVoucherForRepeat(tx: Prisma.TransactionClient, studentId: number, feeDate: Date) {
        return tx.vouchers.findFirst({
            where: {
                student_id: studentId,
                fee_date: { lte: feeDate },
                status: { notIn: ['VOID', 'WAIVED'] },
            },
            orderBy: [{ fee_date: 'desc' }, { id: 'desc' }],
            select: { pay_immediately: true, pay_immediately_repeat: true, status: true, fee_date: true },
        });
    }

    /**
     * Deposit page prefill: would splitting this voucher now issue a PAY
     * IMMEDIATELY balance voucher, and with what due/validity date for the given
     * issue date? Same decision (splitPayImmediate) and date rule
     * (payImmediateDueDate) splitPartiallyPaid() applies; writes nothing.
     */
    async previewSplitPayImmediate(voucherId: number, issueDateStr?: string) {
        if (issueDateStr && !/^\d{4}-\d{2}-\d{2}$/.test(issueDateStr)) {
            throw new BadRequestException('issue_date must be YYYY-MM-DD.');
        }
        const original = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            select: { student_id: true, fee_date: true },
        });
        if (!original) throw new NotFoundException(`Voucher ${voucherId} not found`);
        const heads = await this.prisma.voucher_heads.findMany({
            where: { voucher_id: voucherId },
            include: { student_fees: true },
        });

        if (!(await this.splitPayImmediate(this.prisma, original, heads))) {
            return { pay_immediately: false, due_date: null, validity_date: null };
        }
        const issueDate = new Date(issueDateStr ?? pktDateKey());
        const due = payImmediateDueDate(issueDate).toISOString().slice(0, 10);
        return { pay_immediately: true, due_date: due, validity_date: due };
    }

    /**
     * /fee-challan prefill: would a voucher for this student and fee_date be
     * PAY IMMEDIATELY, and what are the default due/validity dates for
     * `issue_date`? Same rule and toggle create() applies; writes nothing.
     */
    async previewPayImmediate(studentId: number, feeDateStr: string, issueDateStr?: string) {
        const ymd = /^\d{4}-\d{2}-\d{2}$/;
        if (!Number.isInteger(studentId) || studentId <= 0) {
            throw new BadRequestException('student_id is required.');
        }
        if (!feeDateStr || !ymd.test(feeDateStr)) {
            throw new BadRequestException('fee_date must be YYYY-MM-DD.');
        }
        if (issueDateStr && !ymd.test(issueDateStr)) {
            throw new BadRequestException('issue_date must be YYYY-MM-DD.');
        }
        const arrears = await this.computeArrears(studentId, new Date(feeDateStr), false);
        if (!(isPayImmediate(arrears) && (await this.isPayImmediateEnabled(this.prisma)))) {
            return { pay_immediately: false, due_date: null, validity_date: null };
        }
        const issueDate = new Date(issueDateStr ?? pktDateKey());
        const due = payImmediateDueDate(issueDate).toISOString().slice(0, 10);
        return { pay_immediately: true, due_date: due, validity_date: due };
    }

    async create(
        dto: CreateVoucherDto,
        pdfBuffer?: Buffer,
        changedBy: string = 'system',
        auditParentId?: number | null,
        bulkVoucherJobId?: number | null,
    ) {
        // --- Temporary Debug Check for orderedFeeIds ---
        if (!dto.orderedFeeIds || dto.orderedFeeIds.length === 0) {
            throw new BadRequestException({
                message: "orderedFeeIds is missing or contains only invalid integers.",
                debug: {
                    receivedDto: { ...dto, pdf: undefined },
                }
            });
        }

        const issueDate = new Date(dto.issue_date);
        let dueDate = new Date(dto.due_date);
        let validityDate = dto.validity_date ? new Date(dto.validity_date) : null;
        const feeDate = dto.fee_date ? new Date(dto.fee_date) : null;

        // Audit events for side effects (superseded vouchers voided) collected inside
        // the transaction and flushed after it commits.
        const sideEffectEvents: VoucherAuditEvent[] = [];

        const voucher = await this.prisma.$transaction(async (tx) => {
            // 1.a Compute arrears to discover surcharge groups (no student_fees rows written)
            let finalOrderedFeeIds = [...(dto.orderedFeeIds ?? [])];
            let surchargeGroups: Array<{ date: Date; target_month: number; academic_year: string }> = [];

            // Fully-waived challan: every non-discount head the caller asked for is
            // already WAIVED. The voucher is issued as a written-off record —
            // status WAIVED, nothing payable, WAIVED watermark — and must NOT run
            // arrears or supersession (it would otherwise void a real unpaid
            // predecessor). A mixed group (some waived, some charged) is a normal
            // voucher; the waived heads ride along as zero-balance heads (below).
            const orderedStatuses = await tx.student_fees.findMany({
                where: { id: { in: dto.orderedFeeIds ?? [] } },
                select: { id: true, status: true, is_discount: true },
            });
            const nonDiscountOrdered = orderedStatuses.filter((f) => !f.is_discount);
            const issueAsWaived =
                nonDiscountOrdered.length > 0 &&
                nonDiscountOrdered.every((f) => f.status === 'WAIVED');

            // Server-authoritative arrears — the ONLY source of truth for which older
            // heads ride on this voucher and how many late-payment surcharge months
            // apply. Always re-derived here, inside the transaction, from live data.
            // Callers (single voucher issuance AND the bulk pipeline) never get to
            // pre-supply the arrear ids or the surcharge groups: a pre-computed
            // payload went stale the moment a sibling voucher in the same bulk run
            // committed, which stacked a duplicate surcharge on every later month and
            // orphaned arrears when a prior voucher was voided by supersession (step 6).
            let serverArrearFeeIds: number[] = [];
            let arrearsInfo: Awaited<ReturnType<VouchersService['computeArrears']>> | null = null;
            if (feeDate && !issueAsWaived) {
                arrearsInfo = await this.computeArrears(
                    dto.student_id, feeDate, dto.waive_surcharge, tx,
                );
                serverArrearFeeIds = arrearsInfo.arrear_fee_ids;
                surchargeGroups = arrearsInfo.surcharge_groups;
            }

            // PAY IMMEDIATELY (single + bulk issuance) — rule in isPayImmediate(),
            // gated by the system-settings toggle. Overrides whatever due/validity
            // dates the caller sent.
            const payImmediate =
                arrearsInfo !== null &&
                isPayImmediate(arrearsInfo) &&
                (await this.isPayImmediateEnabled(tx));
            // TAFSD-420. Read here, before step 6 voids the voucher it looks at.
            // TAFSD-625: both stamps are paused unless switched on in app_config.
            const stampFlags =
                payImmediate || dto.is_revised === true
                    ? await this.voucherStampFlags(tx)
                    : { revised: false, repeat: false };
            const payImmediateRepeat =
                payImmediate &&
                stampFlags.repeat &&
                isRepeatPayImmediate(
                    await this.findPreviousVoucherForRepeat(tx, dto.student_id, feeDate!),
                    feeDate!,
                );
            // The issuer may keep their own dates (pay_immediately_custom_dates);
            // otherwise the default is forced. The watermark applies either way.
            if (payImmediate && !dto.pay_immediately_custom_dates) {
                dueDate = payImmediateDueDate(issueDate);
                validityDate = dueDate;
            }

            for (const fid of serverArrearFeeIds) {
                if (!finalOrderedFeeIds.includes(fid)) finalOrderedFeeIds.push(fid);
            }

            // 1.a.ii Plan supersession — every not-fully-paid voucher (UNPAID /
            // OVERDUE / EXPIRED / PARTIALLY_PAID) for this student whose fee_date
            // is on/before this one's. Fold their still-outstanding heads in now
            // so the new voucher physically carries everything it is about to void
            // (no orphaned heads; keeps delete-time reactivation exact). PAID
            // vouchers are left alone. For a PARTIALLY_PAID predecessor only the
            // unpaid remainder is absorbed; the paid portion stays recorded
            // against the voided voucher via its deposit_allocations.
            const supersession = feeDate && !issueAsWaived
                ? await this._planFeeDateSupersession(tx, dto.student_id, feeDate)
                : { voidVoucherIds: [] as number[], absorbFeeIds: [] as number[], meta: [] as { id: number; voucher_number: string | null; status: string | null }[] };
            for (const fid of supersession.absorbFeeIds) {
                if (!finalOrderedFeeIds.includes(fid)) finalOrderedFeeIds.push(fid);
            }

            // 1.a.iii TAFSD-511: nothing on this voucher may still be owed on a live
            // voucher that the supersession above leaves standing (one with a
            // later fee date). Mirrored in splitPartiallyPaid().
            await this._assertHeadsNotOnOtherLiveVoucher(tx, finalOrderedFeeIds, supersession.voidVoucherIds);

            // 1.b Fetch the fees to be included in the voucher
            const feeRecords = await tx.student_fees.findMany({
                where: {
                    id: { in: finalOrderedFeeIds },
                    student_id: dto.student_id,
                },
                include: {
                    fee_types: true,
                    scholarship_presets: true,
                },
            });

            // A WAIVED head is a permanent write-off. It is NOT billed: it rides on
            // the voucher as a zero-balance head (see the head-building loop) so the
            // challan can show it as a green "WAIVED" credit line, and its
            // student_fees.status stays WAIVED (step 4 skips it). When every
            // non-discount head is waived the whole voucher is issued as WAIVED
            // (see issueAsWaived above / step 5).

            // 1.c Resolve gross ("before discount") prices from class_fee_schedule —
            // the same single source of truth the rendered voucher uses. Using the
            // per-row amount_before_discount copy here instead made the stored
            // discount_amount snapshot disagree with the printed breakdown whenever
            // the published class price had been revised since the row was created.
            const scheduleGrossMap = await this.buildScheduleGrossMap(
                tx,
                dto.class_id,
                dto.campus_id,
                feeRecords.filter((f: any) => !f.is_discount).map((f: any) => f.fee_type_id),
                feeRecords.filter((f: any) => !f.is_discount).map((f: any) => f.academic_year ?? ''),
            );

            // 2. Create the voucher record (initial creation with placeholder totals)
            let bankAccountId = dto.bank_account_id;
            if (!bankAccountId) {
                const defaultBank = await tx.bank_accounts.findFirst({
                    where: { is_default: true },
                });
                if (defaultBank) {
                    bankAccountId = defaultBank.id;
                } else {
                    const firstBank = await tx.bank_accounts.findFirst();
                    if (!firstBank) {
                        throw new BadRequestException('No bank account found in the system to issue the voucher.');
                    }
                    bankAccountId = firstBank.id;
                }
            }
            // UBL vouchers are numbered by plain serial, Meezan ones by MMYY+id (voucherNumberFor).
            const issuingBank = await tx.bank_accounts.findUnique({
                where: { id: bankAccountId! },
                select: { bank_name: true },
            });

            const generatorName = await this.resolveGeneratedByName(changedBy);

            const newVoucher = await tx.vouchers.create({
                data: {
                    student_id: dto.student_id,
                    campus_id: dto.campus_id,
                    class_id: dto.class_id,
                    section_id: dto.section_id,
                    bank_account_id: bankAccountId!,
                    issue_date: issueDate,
                    due_date: dueDate,
                    validity_date: validityDate,
                    late_fee_charge: dto.late_fee_charge,
                    reprint_fee_charge: dto.reprint_fee_charge ?? false,
                    // Prefer the fee heads' own academic_year when they all agree so the
                    // challan header matches head month labels (e.g. AUG 25 → 2025-2026).
                    // Client academic-year selector is only a last-resort fallback — fee_date
                    // derivation covers mixed/prior-session groups when heads disagree.
                    academic_year: resolveVoucherAcademicYear(
                        feeRecords
                            .filter((f: any) => !f.is_discount)
                            .map((f: any) => f.academic_year),
                        {
                            feeDate,
                            term: { classId: dto.class_id ?? null },
                            stored: dto.academic_year,
                        },
                    ),
                    month: dto.month ?? null,
                    fee_date: feeDate,
                    total_payable_before_due: 0,
                    total_payable_after_due: 0,
                    surcharge_waived: dto.waive_surcharge || false,
                    surcharge_waived_by: dto.waived_by || null,
                    pay_immediately: payImmediate,
                    pay_immediately_repeat: payImmediateRepeat,
                    is_revised: stampFlags.revised && dto.is_revised === true,
                    generated_by_name: generatorName ?? null,
                    generated_at: new Date(),
                    bulk_voucher_job_id: bulkVoucherJobId ?? null,
                    released_to_parent_at: dto.requires_release ? null : new Date(),
                },
                include: VOUCHER_INCLUDE,
            });

            // 3. Create voucher heads (snapshots of fees with current prices and discounts)
            const feeLineMap = new Map(
                (dto.fee_lines || []).map(l => [l.student_fee_id, l])
            );

            let totalBeforeDueDecimal = new Prisma.Decimal(0);
            let totalArrearsDecimal = new Prisma.Decimal(0);
            // Sum of every written-off head. Kept out of totalBeforeDueDecimal —
            // a waived head is never billed — but a WHOLLY waived challan still
            // prints and lists its original face value (see waivedPatch below),
            // so it needs its own running total.
            let totalWaivedDecimal = new Prisma.Decimal(0);

            const voucherHeadsData: {
                voucher_id: number;
                student_fee_id: number;
                discount_amount: Prisma.Decimal;
                discount_label: string | null;
                net_amount: Prisma.Decimal;
                amount_deposited: number;
                balance: Prisma.Decimal;
                description_prefix: string | null;
                scholarship_amount: Prisma.Decimal;
                scholarship_label: string | null;
                waived?: boolean;
            }[] = [];

            for (const fee of feeRecords) {
                const discountInfo = feeLineMap.get(fee.id);

                // Discount rows: net_amount is stored as negative (the sign flip happens here)
                if ((fee as any).is_discount) {
                    const discountAmount = new Prisma.Decimal(fee.amount ?? 0);
                    const negativeNet = discountAmount.negated();
                    totalBeforeDueDecimal = totalBeforeDueDecimal.add(negativeNet);

                    voucherHeadsData.push({
                        voucher_id: newVoucher.id,
                        student_fee_id: fee.id,
                        discount_amount: new Prisma.Decimal(0),
                        discount_label: null,
                        net_amount: negativeNet,
                        amount_deposited: 0,
                        balance: new Prisma.Decimal(0), // discount rows are never deposited against
                        description_prefix: null,
                        scholarship_amount: new Prisma.Decimal(0),
                        scholarship_label: null,
                    });
                    continue;
                }

                // Waived head: a permanent write-off. Rides on the voucher as a
                // zero-balance head so the challan can show it (green "WAIVED"
                // line via prepareVoucherPdfData); never billed, so its full
                // amount is NOT added to totalBeforeDueDecimal / totalArrearsDecimal,
                // and step 4 leaves student_fees.status = 'WAIVED'.
                if ((fee as any).status === 'WAIVED') {
                    const waivedAmt = new Prisma.Decimal(
                        fee.amount ?? (fee as any).amount_before_discount ?? 0,
                    );
                    voucherHeadsData.push({
                        voucher_id: newVoucher.id,
                        student_fee_id: fee.id,
                        discount_amount: new Prisma.Decimal(0),
                        discount_label: null,
                        net_amount: waivedAmt,
                        amount_deposited: 0,
                        balance: new Prisma.Decimal(0),
                        description_prefix: (fee as any).description_prefix ?? null,
                        scholarship_amount: new Prisma.Decimal(0),
                        scholarship_label: null,
                        waived: true,
                    });
                    totalWaivedDecimal = totalWaivedDecimal.add(waivedAmt);
                    continue;
                }

                // 1. Calculate net balance after any prior partial payments.
                // Rule: net_amount = student_fees.amount - student_fees.amount_paid
                // `amount` is always the FINAL amount (post-discount, post-scholarship).
                const amount = new Prisma.Decimal(fee.amount ?? 0);
                const amountPaid = new Prisma.Decimal(fee.amount_paid ?? 0);
                const netAmount = amount.sub(amountPaid);

                // 2. Skip heads that are already fully (or over-) paid
                if (netAmount.lte(0)) {
                    continue;
                }

                // 3. Keep the discount/scholarship snapshot consistent.
                // discount_amount    = schedule gross      - amount_after_discount
                // scholarship_amount = amount_after_discount - amount (final)
                // This ensures we show the discount/scholarship that was originally granted.
                //
                // Gross comes from class_fee_schedule (see buildScheduleGrossMap) — the same
                // source the rendered voucher prints — NOT from the per-row
                // amount_before_discount copy, which goes stale when the published class
                // price is revised and made this stored snapshot contradict the printed
                // breakdown. Falls back to the row's own columns only when the head has no
                // schedule entry (e.g. one-off/legacy fee types).
                //
                // scholarship_percentage is the ONLY source of truth for "this head has a
                // scholarship". Never infer one from the arithmetic gap between
                // amount_after_discount and amount: amount_after_discount is a derived
                // column that older/other code paths (splits, merges, installment edits)
                // change `amount` without maintaining, so a stale value would otherwise
                // turn a plain discount into a phantom scholarship on the voucher.
                // With no scholarship, "after discount" IS the final amount by definition.
                //
                // Exception: PARTIAL/BALANCE PAYMENT OF rows are a re-allocation of an
                // already-issued fee by amount, not a fresh discount/scholarship grant —
                // they must never show a discount or scholarship on the voucher.
                const isSplitPaymentRow = this.isSplitPaymentPrefix((fee as any).description_prefix);
                const hasScholarship = Number((fee as any).scholarship_percentage ?? 0) > 0;
                const schedKey = fee.fee_type_id != null && fee.academic_year
                    ? `${fee.fee_type_id}|${this.normalizeAcademicYear(fee.academic_year)}`
                    : null;
                const schedGross = schedKey ? scheduleGrossMap.get(schedKey) : undefined;
                const amountAfterDiscount = hasScholarship
                    ? (fee.amount_after_discount ?? fee.amount ?? new Prisma.Decimal(0))
                    : amount;
                const gross = schedGross != null
                    ? new Prisma.Decimal(schedGross)
                    : new Prisma.Decimal(fee.amount_before_discount ?? amountAfterDiscount ?? 0);
                // A revised-down class price can leave gross below the charged amount;
                // never emit a negative discount (it printed as "DISCOUNT -(-420)").
                const rawDiscount = new Prisma.Decimal(gross).sub(amountAfterDiscount);
                const discount = isSplitPaymentRow || rawDiscount.lt(0)
                    ? new Prisma.Decimal(0)
                    : rawDiscount;
                const scholarshipAmount = isSplitPaymentRow || !hasScholarship
                    ? new Prisma.Decimal(0)
                    : new Prisma.Decimal(amountAfterDiscount).sub(amount);

                totalBeforeDueDecimal = totalBeforeDueDecimal.add(netAmount);

                // Surcharges are no longer in student_fees/voucher_heads.
                const isArrear = feeDate && fee.fee_date && new Date(fee.fee_date) < feeDate;
                if (isArrear) {
                    totalArrearsDecimal = totalArrearsDecimal.add(netAmount);
                }

                voucherHeadsData.push({
                    voucher_id: newVoucher.id,
                    student_fee_id: fee.id,
                    discount_amount: discount,
                    discount_label: isSplitPaymentRow ? null : (discountInfo?.discount_label ?? null),
                    net_amount: netAmount,
                    amount_deposited: 0,
                    balance: netAmount,
                    description_prefix: (fee as any).description_prefix ?? null,
                    scholarship_amount: scholarshipAmount,
                    scholarship_label: isSplitPaymentRow
                        ? null
                        : (scholarshipAmount.gt(0) ? ((fee as any).scholarship_presets?.title ?? 'Scholarship') : null),
                });
            }

            // 4. Reject if every fee head is already fully paid
            if (voucherHeadsData.length === 0) {
                throw new BadRequestException(
                    'All fee heads for this date are already fully paid. No voucher needed.',
                );
            }

            await tx.voucher_heads.createMany({
                data: voucherHeadsData,
            });

            // 4. Update student_fees records to mark them as ISSUED (skip discount rows — they stay DISCOUNT)
            // IMPORTANT: never demote a fee that is already PARTIALLY_PAID or PAID back to ISSUED.
            // The valid forward-only status chain is: NOT_ISSUED → ISSUED → PARTIALLY_PAID / PAID.
            // Arrear fees included in a new voucher must keep their payment progress.
            // WAIVED heads are skipped entirely — they ride on the voucher as a
            // zero-balance display head and keep status = 'WAIVED', no issue dates.
            await Promise.all(
                feeRecords
                    .filter((fee) => !(fee as any).is_discount && (fee as any).status !== 'WAIVED')
                    .map((fee) => {
                        const alreadyProgressed =
                            (fee as any).status === 'PARTIALLY_PAID' ||
                            (fee as any).status === 'PAID';
                        return tx.student_fees.update({
                            where: { id: fee.id },
                            data: {
                                issue_date: issueDate,
                                due_date: dueDate,
                                validity_date: validityDate,
                                precedence_override: (fee as any).fee_types?.priority_order ?? 0,
                                ...(!alreadyProgressed ? { status: 'ISSUED' as any } : {}),
                            },
                        });
                    }),
            );

            // 5. Update voucher with final totals derived from heads
            const lateFeeVal = dto.late_fee_charge ? (dto.late_fee_amount ?? 1000) : 0;
            // Reprint fee is an unconditional admin-added charge (not tied to the due date
            // like late fee), so it is folded into totalBeforeDueWithSurcharge below and
            // therefore flows into BOTH total_payable_before_due and total_payable_after_due.
            const reprintFeeVal = dto.reprint_fee_charge ? (dto.reprint_fee_amount ?? 100) : 0;

            // Active surcharge = 1000 per distinct arrear month, zero if waived
            const activeSurchargeTotal = (!dto.waive_surcharge && surchargeGroups.length > 0)
                ? new Prisma.Decimal(surchargeGroups.length * 1000)
                : new Prisma.Decimal(0);

            const totalBeforeDueWithSurcharge = totalBeforeDueDecimal.add(activeSurchargeTotal).add(reprintFeeVal);
            const totalAfterDueDecimal = totalBeforeDueWithSurcharge.add(lateFeeVal);

            // Fully-waived challan: written-off record — status WAIVED (drives the
            // diagonal WAIVED watermark), surcharge waived for parity with
            // waiveVoucher(). Reversible via unwaiveVoucher().
            //
            // The totals stay at the heads' original face value rather than 0.
            // waiveVoucher() leaves total_payable_* untouched when it writes off an
            // already-issued voucher, so zeroing them here made the two routes to a
            // WAIVED voucher — waive-after-issue vs issue-already-waived — print and
            // list differently for the same write-off. Both now read the same: the
            // heads at their full amounts, the real total, and the WAIVED stamp as
            // the one thing that says none of it is collectable. Nothing bills off
            // these columns; a WAIVED voucher is skipped by normalizeVoucher,
            // computeArrears and recordDeposit on its status alone.
            const waivedPatch = issueAsWaived
                ? {
                    status: 'WAIVED',
                    waived_at: new Date(),
                    waived_by: changedBy,
                    surcharge_waived: true,
                    surcharge_waived_by: changedBy,
                }
                : {};

            const updatedVoucher = await tx.vouchers.update({
                where: { id: newVoucher.id },
                data: {
                    total_payable_before_due: issueAsWaived ? totalWaivedDecimal : totalBeforeDueWithSurcharge,
                    total_payable_after_due: issueAsWaived ? totalWaivedDecimal : totalAfterDueDecimal,
                    total_arrears: totalArrearsDecimal,
                    voucher_number: voucherNumberFor(newVoucher.id, feeDate || issueDate, issuingBank?.bank_name),
                    reprint_fee_amount: dto.reprint_fee_charge ? new Prisma.Decimal(reprintFeeVal) : null,
                    ...waivedPatch,
                } as any,
                include: VOUCHER_INCLUDE,
            });

            // 5a. Write voucher_arrear_surcharges rows (one per distinct arrear month)
            if (surchargeGroups.length > 0) {
                await (tx as any).voucher_arrear_surcharges.createMany({
                    data: surchargeGroups.map(g => ({
                        voucher_id: newVoucher.id,
                        arrear_fee_date: g.date,
                        arrear_month: g.target_month ?? 0,
                        arrear_year: g.academic_year ?? '',
                        amount: new Prisma.Decimal(1000),
                        waived: dto.waive_surcharge || false,
                        waived_by: dto.waive_surcharge ? (dto.waived_by ?? null) : null,
                    })),
                } as any);
            }

            // 6. Supersession by fee date. Every not-fully-paid voucher for this
            //    student whose fee_date is on/before this new voucher's is now
            //    stale — this voucher is the current bill for that period and
            //    everything before it, and (step 1.a.ii) already carries all of
            //    their still-unpaid heads. Flip them to VOID. PAID vouchers are
            //    never in this set. A voided PARTIALLY_PAID voucher keeps its
            //    deposit_allocations (the cash already received stays recorded);
            //    only its unpaid remainder moved onto this voucher.
            const voidIds = supersession.voidVoucherIds.filter(id => id !== newVoucher.id);
            if (voidIds.length > 0) {
                // Stamp the exact superseding-voucher link so delete-time
                // reactivation (_destroyVoucherInTx STEP 1) is precise rather
                // than guessing from head-set overlap — the guess missed any
                // predecessor carrying a discount head or an already-paid head,
                // since those are never absorbed onto the new voucher.
                // Already-VOID predecessors keep their existing link (they point
                // at the voucher that first superseded them — the chain stays
                // intact and only the immediate predecessor reactivates).
                await tx.vouchers.updateMany({
                    where: { id: { in: voidIds }, status: { notIn: ['PAID', 'VOID'] } },
                    data: { status: 'VOID', superseded_by_voucher_id: newVoucher.id } as any,
                });
                this.logger.log(
                    `[Voucher ${newVoucher.id}] Superseded ${voidIds.length} voucher(s) with fee_date <= ` +
                    `${feeDate!.toISOString().slice(0, 10)}: [${voidIds.join(', ')}]`,
                );
                for (const v of supersession.meta) {
                    if (v.id === newVoucher.id) continue;
                    sideEffectEvents.push({
                        entity_type: 'VOUCHER',
                        entity_id: String(v.id),
                        action: 'UPDATED',
                        field: 'status',
                        old_value: v.status ?? null,
                        new_value: 'VOID',
                        student_id: dto.student_id,
                        note: `Voucher #${v.id} (no. ${v.voucher_number || 'N/A'}) voided — superseded by newly created Voucher #${newVoucher.id} whose fee date (${feeDate!.toISOString().slice(0, 10)}) is on or after it.`,
                    });
                }
            }

            return updatedVoucher;
            // Headroom bumped from 15s: fee-date supersession can absorb the heads
            // of many stale vouchers for a long-overdue student in one pass.
        }, { timeout: 20000 });

        let finalVoucher = voucher;

        // 6. Upload PDF if provided (Outside transaction to avoid timeout)
        if (pdfBuffer) {
            try {
                const feeDateStrCreate = feeDate
                    ? feeDate.toISOString().slice(0, 10)
                    : pktDateKey();
                const studentRec = await this.prisma.students.findUnique({
                    where: { cc: dto.student_id },
                    select: { gr_number: true },
                });
                const grOrCcCreate = studentRec?.gr_number || `CC${dto.student_id}`;
                const key = `vouchers/${dto.student_id}/${buildVoucherFilename({ grNumber: grOrCcCreate, feeDate: feeDateStrCreate, voucherId: voucher.id })}`;
                const pdfUrl = await this.storage.upload(key, pdfBuffer);

                const updatedVoucher = await this.prisma.vouchers.update({
                    where: { id: voucher.id },
                    data: { pdf_url: pdfUrl },
                    include: VOUCHER_INCLUDE,
                });

                finalVoucher = updatedVoucher;
            } catch (error) {
                this.logger.error(`Failed to upload PDF for voucher ${voucher.id}: ${(error as Error).message}`);
                // Use the committed voucher anyway
            }
        }

        const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
        const monthLabel = finalVoucher.month ? months[finalVoucher.month - 1] : null;
        const amountStr = finalVoucher.total_payable_before_due ? `Rs. ${Number(finalVoucher.total_payable_before_due).toLocaleString()}` : 'N/A';
        const issueDateStr = finalVoucher.issue_date ? new Date(finalVoucher.issue_date).toLocaleDateString('en-PK', { day: 'numeric', month: 'short', year: 'numeric' }) : 'N/A';
        
        const logNote = [
            `Voucher #${finalVoucher.id} (no. ${finalVoucher.voucher_number || 'N/A'}) created.`,
            `Amount: ${amountStr}`,
            `Issue Date: ${issueDateStr}`,
            monthLabel ? `Month: ${monthLabel}` : null,
            finalVoucher.academic_year ? `AY: ${finalVoucher.academic_year}` : null,
            `Instant parent notification: ${dto.send_notification === false ? 'No' : 'Yes'}`,
            `Held for release: ${dto.requires_release ? 'Yes' : 'No'}`,
        ].filter(Boolean).join(' | ');

        if (auditParentId != null) {
            // Nested under an existing bulk-job parent.
            await this.auditLogs.log({
                entity_type: 'VOUCHER',
                entity_id: String(finalVoucher.id),
                action: 'CREATED',
                changed_by: changedBy,
                student_id: dto.student_id,
                note: logNote,
                parent_id: auditParentId,
            });
            await this.flushAuditEvents(sideEffectEvents, changedBy, auditParentId);
        } else if (sideEffectEvents.length > 0) {
            // Standalone create with supersede side-effects → one parent + children.
            await this.auditLogs.logGroup(
                {
                    entity_type: 'VOUCHER',
                    entity_id: String(finalVoucher.id),
                    action: 'CREATED',
                    changed_by: changedBy,
                    student_id: dto.student_id,
                    note: logNote,
                },
                sideEffectEvents.map((e) => ({
                    entity_type: e.entity_type,
                    entity_id: e.entity_id,
                    action: e.action,
                    field: e.field ?? null,
                    old_value: e.old_value ?? null,
                    new_value: e.new_value ?? null,
                    student_id: e.student_id ?? null,
                    note: e.note,
                })),
            );
        } else {
            await this.auditLogs.log({
                entity_type: 'VOUCHER',
                entity_id: String(finalVoucher.id),
                action: 'CREATED',
                changed_by: changedBy,
                student_id: dto.student_id,
                note: logNote,
            });
        }

        // Instant "voucher issued" push to the parents. Held vouchers stay silent
        // until an admin releases them (that path always fires the issued push).
        // send_notification === false still suppresses the instant push for
        // immediately-released vouchers; scheduled reminders are unaffected by
        // that choice but skip anything still held.
        if ((finalVoucher.status as string) === 'WAIVED') {
            this.logger.log(
                `[Voucher ${finalVoucher.id}] Issued as WAIVED (written-off record) — no parent notification.`,
            );
        } else if (dto.requires_release) {
            this.logger.log(
                `[Voucher ${finalVoucher.id}] Held for release — issued notification deferred until an admin releases it.`,
            );
        } else if (dto.send_notification === false) {
            this.logger.log(
                `[Voucher ${finalVoucher.id}] Instant issued notification suppressed by admin at generation.`,
            );
        } else {
            this.voucherNotificationService
                .sendVoucherIssuedNotification(finalVoucher.id)
                .catch((err) =>
                    this.logger.error(
                        `[Voucher ${finalVoucher.id}] Issued notification failed: ${(err as Error).message}`,
                    ),
                );
        }

        return finalVoucher;
    }


    async findAll(
        studentId?: number,
        campusId?: string,
        status?: string,
        classId?: string,
        sectionId?: string,
        cc?: number,
        gr?: string,
        id?: number,
        dateFrom?: string,
        dateTo?: string,
        page: number = 1,
        limit: number = 50,
        singleFeeDate?: boolean,
        multipleFeeHeads?: boolean,
        classScope: 'current' | 'as_issued' = 'current',
        studentStatus?: student_status[],
        graduatedFromClassId?: string,
        graduatedYearRange?: string,
        user?: IJwtStaffPayload,
    ) {
        try {
            const skip = (page - 1) * limit;
            const take = limit;

            let validIds: number[] | undefined;

            if (singleFeeDate || multipleFeeHeads) {
                let ids1: number[] | undefined;
                let ids2: number[] | undefined;

                if (singleFeeDate) {
                    const rows = await this.prisma.$queryRaw<{ voucher_id: number }[]>`
                        SELECT vh.voucher_id
                        FROM public.voucher_heads vh
                        JOIN public.student_fees sf ON vh.student_fee_id = sf.id
                        WHERE sf.fee_date IS NOT NULL
                        GROUP BY vh.voucher_id
                        HAVING COUNT(DISTINCT sf.fee_date) = 1
                    `;
                    ids1 = rows.map(r => Number(r.voucher_id));
                }

                if (multipleFeeHeads) {
                    // Opposite of singleFeeDate: vouchers whose heads span more
                    // than one distinct fee_date.
                    const rows = await this.prisma.$queryRaw<{ voucher_id: number }[]>`
                        SELECT vh.voucher_id
                        FROM public.voucher_heads vh
                        JOIN public.student_fees sf ON vh.student_fee_id = sf.id
                        WHERE sf.fee_date IS NOT NULL
                        GROUP BY vh.voucher_id
                        HAVING COUNT(DISTINCT sf.fee_date) > 1
                    `;
                    ids2 = rows.map(r => Number(r.voucher_id));
                }

                if (ids1 !== undefined && ids2 !== undefined) {
                    validIds = ids1.filter(id => ids2!.includes(id));
                } else {
                    validIds = ids1 !== undefined ? ids1 : ids2;
                }
            }

            const toIdList = (value?: string): number[] | undefined =>
                value
                    ? value.split(',').map((v) => parseInt(v.trim(), 10)).filter((v) => !isNaN(v))
                    : undefined;

            let campusIds = toIdList(campusId);
            let classIds = toIdList(classId);
            let sectionIds = toIdList(sectionId);

            // Universal scope ANDed with the query's own filters below: intersect
            // when both restrict, defer to whichever one actually restricts
            // otherwise. See the scope/tile-permission handoff. `user` is optional
            // and omitted entirely skips this — only the route threading a caller
            // through opts in.
            if (user) {
                const universalScope = this.scope.scopeOf(user);
                const intersect = (requested: number[] | undefined, universal: number[]): number[] | undefined =>
                    universal.length > 0
                        ? requested?.length
                            ? requested.filter((id) => universal.includes(id))
                            : universal
                        : requested;
                campusIds = intersect(campusIds, universalScope.campuses);
                classIds = intersect(classIds, universalScope.classes);
                sectionIds = intersect(sectionIds, universalScope.sections);
            }

            // Campus/class/section live in two places: snapshotted on the voucher
            // at generation time (never rewritten, so the printed voucher and the
            // frozen paid PDF stay truthful) and live on the student. 'current'
            // matches the student's placement today — the same thing bulk voucher
            // generation and financial reports filter on — while 'as_issued'
            // matches the snapshot, i.e. who was actually billed under that class.
            const matchCurrentPlacement = classScope !== 'as_issued';

            // Snapshot columns on the voucher itself — only used by 'as_issued'.
            const snapshotPlacementWhere: Prisma.vouchersWhereInput = matchCurrentPlacement
                ? {}
                : {
                    ...(campusIds?.length ? { campus_id: { in: campusIds } } : {}),
                    ...(classIds?.length ? { class_id: { in: classIds } } : {}),
                    ...(sectionIds?.length ? { section_id: { in: sectionIds } } : {}),
                  };

            // Everything that constrains the related student is merged into one
            // `students` clause — Prisma takes a single relation filter, so gr and
            // current-placement must not be written as two separate spreads.
            const studentWhere: Prisma.studentsWhereInput = {
                ...(matchCurrentPlacement
                    ? {
                        ...(campusIds?.length ? { campus_id: { in: campusIds } } : {}),
                        ...(sectionIds?.length ? { section_id: { in: sectionIds } } : {}),
                        // Strictly the students sitting in this class right now.
                        // Deliberately NOT widened to graduated_from_class_id: a
                        // student who graduated out of O3 has class_id = null and
                        // is no longer in O3, so including them would put rows in
                        // the list that the filter does not claim to show. Their
                        // vouchers are still reachable via 'as_issued' or a
                        // per-student search.
                        ...(classIds?.length ? { class_id: { in: classIds } } : {}),
                      }
                    : {}),
                ...(gr ? { gr_number: { contains: gr, mode: 'insensitive' as const } } : {}),
                // Applies under either class_scope — status belongs to the student,
                // not the voucher. A LEFT or EXPELLED student keeps the class_id
                // they held on the way out, so this is the only way to tell them
                // apart from the students actually sitting in the class.
                ...(studentStatus?.length ? { status: { in: studentStatus } } : {}),
            };

            // Where + when the student graduated. Also applies under either
            // class_scope — graduated_from_class_id/graduated_at belong to the
            // student, not the voucher's placement snapshot.
            const graduationConditions = buildGraduationFilterWhere(
                toIdList(graduatedFromClassId),
                graduatedYearRange,
            );
            if (graduationConditions.length) {
                studentWhere.AND = [
                    ...(Array.isArray(studentWhere.AND) ? studentWhere.AND : studentWhere.AND ? [studentWhere.AND] : []),
                    ...graduationConditions,
                ];
            }

            const where: Prisma.vouchersWhereInput = {
                // student_id or cc both resolve to student_id (cc is the student PK)
                ...(cc ? { student_id: cc } : studentId ? { student_id: studentId } : {}),
                ...(id ? { id } : {}),
                ...snapshotPlacementWhere,
                ...(Object.keys(studentWhere).length ? { students: studentWhere } : {}),
                // If a specific status is requested show only that; otherwise show all.
                ...(status
                    ? {
                        status: status.includes(',')
                            ? { in: status.split(',').map((s) => s.trim()) }
                            : status,
                      }
                    : {}),
                ...(dateFrom || dateTo
                    ? {
                        fee_date: {
                            ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
                            ...(dateTo ? { lte: new Date(dateTo) } : {}),
                        },
                    }
                    : {}),
                ...(validIds !== undefined ? { id: { in: validIds } } : {}),
            };

            // Universal scope as a floor on every dimension, segment included —
            // the intersect above only narrows campus/class/section, and only the
            // filters the caller happened to send. Follows the same placement the
            // list is filtered on: the student today, or the voucher as issued.
            if (user && !this.scope.isExempt(user)) {
                const floor: Prisma.vouchersWhereInput = matchCurrentPlacement
                    ? { students: this.scope.whereForStudents(user) }
                    : this.scope.whereForVouchers(user);
                where.AND = [floor];
            }

            // Fetch all IDs matching the filter for custom sorting in JS
            const allMatching = await this.prisma.vouchers.findMany({
                where,
                select: { id: true, status: true, issue_date: true },
            });

            // Default sort: most recent first, regardless of status.
            allMatching.sort((a, b) => {
                const timeA = a.issue_date?.getTime() ?? 0;
                const timeB = b.issue_date?.getTime() ?? 0;
                if (timeA !== timeB) return timeB - timeA; // desc issue_date
                return b.id - a.id; // desc id
            });

            const total = allMatching.length;
            const paginatedIds = allMatching.slice(skip, skip + take).map(v => v.id);

            const [unsortedVouchers, classTerms] = await Promise.all([
                this.prisma.vouchers.findMany({
                    where: { id: { in: paginatedIds } },
                    include: VOUCHER_INCLUDE,
                }),
                getClassTermMap(this.prisma),
            ]);

            // Restore sorted order
            const vouchers = unsortedVouchers.sort((a, b) => paginatedIds.indexOf(a.id) - paginatedIds.indexOf(b.id));

            // Delete and Regenerate only work on the student's latest voucher of
            // ALL their vouchers (remove() and regenerate() look it up with no
            // filters, issue_date desc then id desc). Working it out from the
            // filtered rows would offer them on a voucher that isn't the newest
            // when a status or date filter hides the newer one (TAFSD-617).
            const latestVoucherIdByStudent = await this.latestVoucherIdsFor(
                vouchers.map((v) => v.student_id),
            );

            // Status breakdown is derived from the SAME rows the list is built from
            // (allMatching == every voucher matching `where`, status filter included),
            // so the cards always reconcile with Total and with the filtered list.
            const statusStats = countVoucherStatuses(allMatching);

            return {
                items: vouchers.map((v) => ({
                    ...this.normalizeVoucher(v, classTerms),
                    is_latest_for_student: latestVoucherIdByStudent.has(v.id),
                })),
                meta: {
                    total,
                    ...statusStats,
                    page,
                    limit,
                    totalPages: Math.ceil(total / limit),
                },
            };
        } catch (err: any) {
            this.logger.error('findAll failed', err?.message, err?.stack);
            throw new InternalServerErrorException(
                `Voucher query failed: ${err?.message ?? 'Unknown error'}`,
            );
        }
    }

    /**
     * The id of each student's latest voucher, of all their vouchers whatever
     * their status: the same lookup remove() and regenerate() make (issue_date
     * desc, then id desc; Postgres sorts a null issue_date first, as Prisma's
     * findFirst does there).
     */
    private async latestVoucherIdsFor(studentIds: number[]): Promise<Set<number>> {
        const ids = [...new Set(studentIds)];
        if (ids.length === 0) return new Set();
        const rows = await this.prisma.$queryRaw<{ id: number }[]>`
            SELECT DISTINCT ON (student_id) id
            FROM public.vouchers
            WHERE student_id IN (${Prisma.join(ids)})
            ORDER BY student_id, issue_date DESC, id DESC
        `;
        return new Set(rows.map((r) => Number(r.id)));
    }

    async findPendingRelease(filters: {
        campus_id?: string;
        class_id?: string;
        bulk_voucher_job_id?: number;
        cc?: number;
        gr?: string;
        page?: number;
        limit?: number;
    }, user: IJwtStaffPayload) {
        const page = filters.page ?? 1;
        const limit = filters.limit ?? 50;
        const skip = (page - 1) * limit;

        const toIdList = (value?: string): number[] | undefined =>
            value
                ? value.split(',').map((v) => parseInt(v.trim(), 10)).filter((v) => !isNaN(v))
                : undefined;

        const campusIds = toIdList(filters.campus_id);
        const classIds = toIdList(filters.class_id);

        const studentWhere: Prisma.studentsWhereInput = {
            ...(filters.gr ? { gr_number: { contains: filters.gr, mode: 'insensitive' as const } } : {}),
        };

        const filterClause: Prisma.vouchersWhereInput = {
            released_to_parent_at: null,
            ...(filters.cc ? { student_id: filters.cc } : {}),
            ...(filters.bulk_voucher_job_id != null ? { bulk_voucher_job_id: filters.bulk_voucher_job_id } : {}),
            ...(campusIds?.length ? { campus_id: { in: campusIds } } : {}),
            ...(classIds?.length ? { class_id: { in: classIds } } : {}),
            ...(Object.keys(studentWhere).length ? { students: studentWhere } : {}),
        };
        // Universal scope ANDed on top, never merged into filterClause — the
        // caller's own campus/class/section restriction is a floor the
        // requested filters can narrow further but never opt out of by
        // simply omitting campus_id/class_id.
        const scopeClause: Prisma.vouchersWhereInput = this.scope.whereForVouchers(user);
        const where: Prisma.vouchersWhereInput = Object.keys(scopeClause).length > 0
            ? { AND: [filterClause, scopeClause] }
            : filterClause;

        const [total, vouchers, classTerms] = await Promise.all([
            this.prisma.vouchers.count({ where }),
            this.prisma.vouchers.findMany({
                where,
                include: VOUCHER_INCLUDE,
                orderBy: [
                    { bulk_voucher_job_id: 'asc' },
                    { generated_at: 'desc' },
                ],
                skip,
                take: limit,
            }),
            getClassTermMap(this.prisma),
        ]);

        return {
            items: vouchers.map((v) => this.normalizeVoucher(v, classTerms)),
            meta: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit) || 1,
            },
        };
    }

    /**
     * Is this voucher_head an "arrear" relative to the voucher it's on?
     *
     * Extracted verbatim from prepareVoucherPdfData's per-head loop — pure
     * refactor, no behavior change. Pulled out so the SPECIAL ADMIN WORKFLOW
     * eligibility guard in generateMainColumnReceipt() can ask "is this head
     * old?" against the raw voucher_heads rows without re-running the whole
     * PDF data-prep pipeline (and without duplicating the date-comparison
     * rules, which would risk the guard drifting out of sync with the real
     * rendering logic below).
     */
    private headIsArrear(h: any, voucher: any, classTerms?: ReadonlyMap<number, number>): boolean {
        let isArrear = false;

        const voucherTerm: TermContext = { classId: voucher.class_id, classTerms };

        const feeDateStr = h.student_fees?.fee_date ? new Date(h.student_fees.fee_date).toISOString().slice(0, 10) : null;
        const voucherDateStr = voucher.fee_date ? new Date(voucher.fee_date).toISOString().slice(0, 10) : null;
        const sameFeeDate = feeDateStr && voucherDateStr && feeDateStr === voucherDateStr;

        if (!sameFeeDate) {
            const fMonth = h.student_fees?.target_month;
            const fYear = h.student_fees?.academic_year;
            const vMonth = voucher.month;
            const vYear = voucher.academic_year;

            if (fYear && vYear && fMonth != null && vMonth != null) {
                // Compare on absolute calendar position rather than (year string,
                // term-relative slot). The old pair-wise comparison assumed both
                // sides shared one term, which breaks the moment a head written
                // under an Aug-Jul class is billed on an Apr-Mar voucher: the
                // same slot number then means a different real month on each side.
                const fIdx = monthAbsoluteIndex(fMonth, fYear, termOfHead(h.student_fees, { classId: voucher.class_id, classTerms }));
                const vIdx = monthAbsoluteIndex(vMonth, vYear, voucherTerm);
                if (fIdx != null && vIdx != null && fIdx < vIdx) isArrear = true;
            }
            if (!isArrear && h.student_fees?.fee_date && voucher.fee_date) {
                isArrear = new Date(h.student_fees.fee_date) < new Date(voucher.fee_date);
            }
        }

        return isArrear;
    }

    /**
     * Every installment row of the student for the academic years this voucher's
     * heads carry (see the scoping note in prepareVoucherPdfData).
     */
    private async loadStudentInstallmentFees(voucher: {
        student_id: number;
        academic_year: string | null;
        voucher_heads: Array<{ student_fees?: { academic_year?: string | null } | null }>;
    }): Promise<any[]> {
        const installmentLookupYears = Array.from(new Set(
            [
                ...(voucher.voucher_heads as any[]).map((h: any) => h.student_fees?.academic_year),
                voucher.academic_year,
            ].filter((ay): ay is string => !!ay),
        ));
        return installmentLookupYears.length > 0
            ? await this.prisma.student_fees.findMany({
                where: {
                    student_id: voucher.student_id,
                    academic_year: { in: installmentLookupYears },
                    installment_id: { not: null } as any
                },
                include: { student_fee_installments: { include: { fee_types: true } } } as any,
            })
            : [];
    }

    /**
     * Standalone installments that are past + unpaid but absent from every live
     * voucher (e.g. they became due after the voucher was created). The challan
     * prints them as extra arrear lines, and waiveVoucher() writes them off with
     * the rest of the voucher — both must see exactly the same set, so both call
     * this.
     */
    private async selectMissedArrearInstallments(
        voucher: { id: number; fee_date: Date | null; academic_year: string | null; month: number | null; class_id: number | null; voucher_heads: Array<{ student_fee_id: number }> },
        studentInstallmentFees: any[],
        classTerms: Awaited<ReturnType<typeof getClassTermMap>>,
    ): Promise<any[]> {
        const voucherTerm: TermContext = { classId: voucher.class_id, classTerms };
        const termOf = (sf: any): TermContext => termOfHead(sf, { classId: voucher.class_id, classTerms });
        // Installments already billed on another live voucher. The paid half of a
        // split leaves its unpaid installments on the balance voucher; surfacing them
        // here as "missed" arrears printed an ARREARS line that no longer added up to
        // PAYABLE BY DUE DATE (#232 — voucher 10260012307).
        const billedElsewhere = new Set(
            (await this.prisma.voucher_heads.findMany({
                where: {
                    student_fee_id: { in: (studentInstallmentFees as any[]).map((f) => f.id) },
                    voucher_id: { not: voucher.id },
                    vouchers: { status: { not: 'VOID' } },
                },
                select: { student_fee_id: true },
            })).map((vh) => vh.student_fee_id),
        );

        // Standalone installments that are past + unpaid but absent from every live voucher
        // (e.g. became due after the voucher was created). Surfaced as additional arrear rows.
        const missedArrearInstallments = (studentInstallmentFees as any[]).filter(f => {
            if (!(f.installment_id && f.fee_type_id === f.student_fee_installments?.fee_type_id)) return false;
            if (f.status === 'PAID') return false;
            // A waived installment is a permanent write-off — never surface it as
            // an outstanding "missed arrear" the student still owes.
            if (f.status === 'WAIVED') return false;
            if (voucher.voucher_heads.some((vh: any) => vh.student_fee_id === f.id)) return false;
            if (billedElsewhere.has(f.id)) return false;
            if (f.fee_date && voucher.fee_date) {
                return new Date(f.fee_date) < new Date(voucher.fee_date);
            }
            // Fallback: month-based comparison when fee_dates are unavailable
            const fYear = f.academic_year, vYear = voucher.academic_year;
            const fMonth = f.target_month, vMonth = voucher.month;
            if (!fYear || !vYear || fMonth == null || vMonth == null) return false;
            // Absolute calendar position, not (year string, term-relative slot):
            // this head and the voucher can sit on different terms.
            const fIdx = monthAbsoluteIndex(fMonth, fYear, termOf(f));
            const vIdx = monthAbsoluteIndex(vMonth, vYear, voucherTerm);
            return fIdx != null && vIdx != null && fIdx < vIdx;
        });
        return missedArrearInstallments;
    }

    /** Helper to prepare data for VoucherPdfService */
    private async prepareVoucherPdfData(voucher: any, paidStamp = false, forceHeadsAsCurrent = false, waived = false) {
        // PAY IMMEDIATELY watermark — derived from the row, never passed in by the
        // caller. It used to be a parameter, and the split's balance-voucher render
        // forgot to pass it: the voucher was stored pay_immediately=true with the
        // forced 4-day dates, but its PDF came out unwatermarked. Deriving it here
        // means every render path (single, bulk, split, regenerate) gets the same
        // answer. A PAID receipt or WAIVED challan never carries it.
        const payImmediate = voucher.pay_immediately === true && !paidStamp && !waived;
        // TAFSD-419/420: same reasoning, and the same exceptions. A receipt or a
        // write-off is the final word on the bill, so neither says REVISED.
        // TAFSD-625: while a stamp is paused, a row flagged earlier prints without it.
        const stampFlags =
            voucher.is_revised === true || voucher.pay_immediately_repeat === true
                ? await this.voucherStampFlags(this.prisma)
                : { revised: false, repeat: false };
        const payImmediateRepeat = payImmediate && stampFlags.repeat && voucher.pay_immediately_repeat === true;
        const revised =
            stampFlags.revised && voucher.is_revised === true && !paidStamp && !waived && voucher.status !== 'WAIVED';

        // Is EVERY head on this voucher written off, or only some of them? The two
        // read completely differently on the challan and must not be conflated:
        //
        //   whole voucher waived  — the stamp already says the entire challan is a
        //     write-off, so each head prints as an ordinary line at its full amount
        //     and the total is the real total. Striking out every single line under
        //     a WAIVED stamp is noise. Both routes into this state land here: waived
        //     after issue (waiveVoucher) and issued already waived (issueAsWaived).
        //
        //   mixed voucher — no stamp, because most of it IS payable. The waived head
        //     is the exception on the page, so it is struck through and contributes
        //     nothing to the total.
        //
        // Derived from the row as well as the flag: every caller that renders a
        // WAIVED voucher passes waived=true, but the status is the real authority.
        const wholeVoucherWaived = waived || voucher.status === 'WAIVED';

        // 0. Term resolution.
        //
        // Every month label and every chronological sort below needs to know where
        // the academic year starts, because (target_month, academic_year) alone is
        // ambiguous: "June of 2025-2026" is Jun 2026 on an Aug-Jul term and Jun 2025
        // on an Apr-Mar one. This voucher's class is only the *fallback* — a head
        // carries the term it was written under in student_fees.term_start_month,
        // and that wins. Without it, a student moved between term systems has every
        // pre-move head in the arrears and payment-history columns relabelled a year
        // out, because those columns list heads from across the student's whole life.
        const classTerms = await getClassTermMap(this.prisma);
        const voucherTerm: TermContext = { classId: voucher.class_id, classTerms };
        const termOf = (sf: any): TermContext => termOfHead(sf, { classId: voucher.class_id, classTerms });

        // 1. Fetch siblings if family_id exists
        let siblings: any[] = [];
        if (voucher.students?.family_id) {
            siblings = await this.prisma.students.findMany({
                where: { family_id: voucher.students.family_id, deleted_at: null, status: 'ENROLLED' },
                include: { classes: true, sections: true }
            });
        }

        // 2. Fetch all installment fees for this student to calculate sequence numbers once.
        //
        // Scope by the academic years actually carried by this voucher's heads, not by
        // vouchers.academic_year alone. The voucher's own month/academic_year are header
        // metadata chosen in the /fee-challan UI and are stored verbatim (see create());
        // nothing derives them from — or reconciles them against — the fee rows that end
        // up on the voucher. When they disagree (e.g. voucher 08260008012: header says
        // 2025-2026 while every head is a 2026-2027 row), scoping on the header value
        // returns zero rows, which silently drops BOTH the "(INSTALLMENT n/N)" label from
        // the main columns and the entire installment plan from the 4th column.
        let studentInstallmentFees = await this.loadStudentInstallmentFees(voucher);

        // Installment sequence order is the position of the month *within its own term* —
        // APR is slot 0 on an Apr-Mar term, AUG is slot 0 on an Aug-Jul one — so unlike
        // the chronological sorts below this one stays term-relative by design. It takes
        // each head's own term so a plan is numbered under the term it was created in.
        const installmentSlot = (f: any) => termRelativeSlot(f.target_month ?? DEFAULT_TERM_START_MONTH, termOf(f));

        studentInstallmentFees.sort((a: any, b: any) =>
            installmentSlot(a) - installmentSlot(b)
        );

        // Group by installment_id for sequence lookup
        const installmentGroups = new Map<number, any[]>();
        (studentInstallmentFees as any[]).forEach(f => {
            // 'PARTIAL PAYMENT OF...' rows are the paid half of a voucher split — their
            // sibling 'BALANCE PAYMENT OF...' row keeps the original id/target_month and
            // already occupies that installment's slot. Counting both would duplicate a
            // slot and shift every later installment's sequence number ("X/Y") by one.
            const isSplitPaidFragment = ((f.description_prefix ?? '') as string).startsWith('PARTIAL PAYMENT OF');
            if (f.installment_id && !isSplitPaidFragment) {
                if (!installmentGroups.has(f.installment_id)) installmentGroups.set(f.installment_id, []);
                installmentGroups.get(f.installment_id)!.push(f);
            }
        });

        // Precompute standalone sequence numbers: map from student_fees.id → 1-based position.
        // Only standalone fees (fee_type_id matches the installment plan's fee_type_id) are counted.
        // Sorted by installmentSlot(target_month) so the position reflects the term's month order.
        const standaloneSequenceMap = new Map<number, number>();
        installmentGroups.forEach((group) => {
            const instFeeTypeId = group.find((f: any) => f.student_fee_installments?.fee_type_id)
                ?.student_fee_installments?.fee_type_id;
            if (!instFeeTypeId) return;
            const standalones = group
                .filter((f: any) => f.fee_type_id === instFeeTypeId)
                .sort((a: any, b: any) =>
                    installmentSlot(a) - installmentSlot(b)
                );
            standalones.forEach((f: any, idx: number) => standaloneSequenceMap.set(f.id, idx + 1));
        });

        // 3a. Build class_fee_schedule lookup for gross-amount and discount calculation.
        //     Discount = schedule.amount − student_fees.amount  (schedule is single source of truth).
        //     student_fees.amount_before_discount is intentionally NOT used here.
        //     Voucher creation uses this exact same helper, so the stored
        //     discount_amount snapshot and this printed breakdown always agree.
        const normalizeAY = (ay: string) => this.normalizeAcademicYear(ay);

        const regularHeads = (voucher.voucher_heads as any[]).filter(
            (h: any) => !(h.student_fees?.is_discount === true),
        );
        const scheduleMap = await this.buildScheduleGrossMap(
            this.prisma,
            voucher.class_id,
            voucher.campus_id,
            regularHeads.map((h: any) => h.student_fees?.fee_type_id),
            regularHeads.map((h: any) => h.student_fees?.academic_year ?? ''),
        );

        // 3. Initial Mapping of Heads
        let heads = voucher.voucher_heads.map((h: any) => {
            // PARTIAL/BALANCE PAYMENT OF rows are a re-allocation of an already-issued
            // fee by amount, not a fresh discount grant — never show a discount/gross
            // schedule amount for them, just the actual net amount on this row.
            const isSplitHead = this.isSplitPaymentPrefix(h.description_prefix ?? h.student_fees?.description_prefix);
            const sf = h.student_fees;

            // ── Discount rows ───────────────────────────────────────────────
            const isDiscountRow = sf?.is_discount === true;
            if (isDiscountRow) {
                const presetTitle = sf?.discount_presets?.title ?? 'Discount';
                const netAmount = Number(h.net_amount); // already negative

                return {
                    description: presetTitle,
                    originalDescription: presetTitle,
                    amount: 0,
                    discount: 0,
                    amountAfterDiscount: 0,
                    scholarship: 0,
                    scholarshipPercentage: null,
                    netAmount,
                    amountDeposited: 0,
                    balance: 0,
                    isArrear: false,
                    isSurcharge: false,
                    isDiscount: true,
                    baseDescription: presetTitle,
                    feeDate: sf?.fee_date?.toISOString().split('T')[0],
                    target_month: sf?.target_month,
                    term_start_month: sf?.term_start_month ?? null,
                    academic_year: sf?.academic_year ||
                        ((resolveTermStartMonth(termOf(sf)) !== DEFAULT_TERM_START_MONTH && sf?.fee_date)
                            ? deriveAcademicYear(new Date(sf.fee_date).toISOString(), termOf(sf))
                            : null),
                    // Discounts never carry a meaningful fee_type_id of their own —
                    // orderVoucherHeads() heuristically matches them to the group of
                    // the real head they discount by target month.
                    fee_type_id: null,
                    priority_order: null,
                    voucher_head_id: h.id,
                };
            }
            // ── End discount row ────────────────────────────────────────────

            const feeTypeDesc = sf?.fee_types?.description || 'Fee';
            const prefixStr = h.description_prefix ? `${h.description_prefix} ` : '';
            const sfFeeDate = h.student_fees?.fee_date;
            const sfTerm = termOf(sf);
            const effectiveAcadYear = sf?.academic_year ||
                ((resolveTermStartMonth(sfTerm) !== DEFAULT_TERM_START_MONTH && sfFeeDate)
                    ? deriveAcademicYear(new Date(sfFeeDate).toISOString(), sfTerm)
                    : '');
            const monthSuffix = sf?.target_month != null
                ? ` (${getMonthYearLabel(sf.target_month, effectiveAcadYear, sfTerm).toUpperCase()})`
                : '';

            let description = prefixStr + feeTypeDesc + monthSuffix;
            let baseDescription = prefixStr + feeTypeDesc;

            // ── Waived head on a MIXED voucher ─────────────────────────────
            // A permanent write-off (voucher_heads.waived / student_fees.status
            // = 'WAIVED') sitting among heads that are still payable. It is on
            // the voucher for the record only: nothing is payable, so
            // netAmount/balance are 0 and it is left OUT of every total
            // (totalAmount comes from voucher.total_payable_before_due, which
            // create() built without it). The challan strikes it through via
            // `isWaived`/`waivedAmount`. Skip the installment, arrear,
            // gross/discount and scholarship machinery below — none of it
            // applies to a zero-balance display row.
            //
            // A WHOLLY waived voucher deliberately does NOT come through here:
            // see wholeVoucherWaived above. Its heads print as ordinary lines at
            // full value and the diagonal WAIVED stamp carries the whole message.
            if ((h.waived === true || sf?.status === 'WAIVED') && !wholeVoucherWaived) {
                const waivedAmount = Number(
                    sf?.amount ?? sf?.amount_before_discount ?? h.net_amount ?? 0,
                );
                return {
                    description,
                    originalDescription: feeTypeDesc + monthSuffix,
                    baseDescription,
                    amount: 0,
                    discount: 0,
                    amountAfterDiscount: 0,
                    scholarship: 0,
                    scholarshipPercentage: null,
                    netAmount: 0,
                    amountDeposited: 0,
                    balance: 0,
                    isArrear: false,
                    isSurcharge: false,
                    isDiscount: false,
                    isWaived: true,
                    waivedAmount,
                    feeDate: sfFeeDate ? new Date(sfFeeDate).toISOString().split('T')[0] : undefined,
                    target_month: sf?.target_month,
                    term_start_month: sf?.term_start_month ?? null,
                    academic_year: effectiveAcadYear || sf?.academic_year,
                    fee_type_id: sf?.fee_type_id ?? null,
                    priority_order: sf?.fee_types?.priority_order ?? null,
                    voucher_head_id: h.id,
                };
            }
            // ── End waived head ───────────────────────────────────────────

            // Handle Installment Sequence (e.g. 1/6)
            // STANDALONE vs MERGED Check:
            // Standalone = student_fees.fee_type_id corresponds to the original installment's fee_type_id.
            // Merged = standalone installment was added/attached to a different head (like tuition).
            const isStandaloneInstallment = sf?.installment_id && sf.fee_type_id === sf.student_fee_installments?.fee_type_id;

            if (isStandaloneInstallment) {
                const group = installmentGroups.get(sf.installment_id) || [];
                const total = sf.student_fee_installments?.installment_count || group.length;
                const seqNum = standaloneSequenceMap.get(sf.id);
                if (seqNum != null) {
                    const installmentLabel = `${prefixStr}${getInstallmentLabel(feeTypeDesc, seqNum, total)}`;
                    description = sf?.target_month != null
                        ? `${prefixStr}${getInstallmentLabel(feeTypeDesc, seqNum, total, sf.target_month, effectiveAcadYear, sfTerm)}`
                        : installmentLabel;
                    baseDescription = installmentLabel;
                }
            }

            // Surcharges no longer appear in voucher_heads — they live in voucher_arrear_surcharges.
            const isSurcharge = false;
            let isArrear = this.headIsArrear(h, voucher, classTerms);

            // ── SPECIAL ADMIN WORKFLOW OVERRIDE ─────────────────────────────
            // See VouchersService.generateMainColumnReceipt() for the full
            // explanation. Only ever true when an admin explicitly asked for
            // the "main column" receipt format on a PAID voucher produced by
            // splitPartiallyPaid() that is made up entirely of old (arrear)
            // heads. Forces this head to be treated as a normal current-period
            // line for THIS render only — nothing is written back to
            // student_fees/voucher_heads, and every other caller passes
            // forceHeadsAsCurrent=false (the default), so this branch is a
            // no-op everywhere else. Safe to remove this whole feature by
            // reverting this parameter and this one line; see the removal
            // checklist in generateMainColumnReceipt()'s docblock.
            if (forceHeadsAsCurrent) isArrear = false;

            const finalPaid = Math.max(Number(h.amount_deposited || 0), Number(h.student_fees?.amount_paid || 0));
            const netAmount = Number(h.net_amount);

            // Gross/discount/scholarship display figures — class_fee_schedule is the
            // source of truth for "gross" (not student_fees.amount_before_discount).
            const schedKey = sf?.fee_type_id != null && sf?.academic_year
                ? `${sf.fee_type_id}|${normalizeAY(sf.academic_year)}`
                : null;
            const schedGross = schedKey ? scheduleMap.get(schedKey) : undefined;
            const finalAmountRaw = Number(sf?.amount ?? h.net_amount);
            // scholarship_percentage is the ONLY source of truth for "this head has a
            // scholarship" — never infer one from the amount_after_discount/amount gap.
            // That column is derived and is not maintained by every path that edits
            // `amount` (splits, merges, installment edits), so a stale value would
            // otherwise render a plain discount as a phantom scholarship. With no
            // scholarship, "after discount" IS the final amount by definition.
            const hasScholarshipHead = Number(sf?.scholarship_percentage ?? 0) > 0;
            const amountAfterDiscountRaw = hasScholarshipHead
                ? Number(sf?.amount_after_discount ?? sf?.amount ?? h.net_amount)
                : finalAmountRaw;

            const amountDisplay = isSplitHead ? Number(h.net_amount) : (schedGross ?? Number(h.net_amount));
            const discountDisplay = isSplitHead || schedGross == null
                ? 0
                : Math.max(0, schedGross - amountAfterDiscountRaw);
            // amount after discount, before scholarship — the intermediate stage.
            const amountAfterDiscountDisplay = isSplitHead ? Number(h.net_amount) : amountDisplay - discountDisplay;
            const scholarshipDisplay = isSplitHead || !hasScholarshipHead
                ? 0
                : Math.max(0, amountAfterDiscountRaw - finalAmountRaw);

            return {
                description,
                originalDescription: feeTypeDesc + monthSuffix,
                baseDescription,
                amount: amountDisplay,
                discount: discountDisplay,
                amountAfterDiscount: amountAfterDiscountDisplay,
                scholarship: scholarshipDisplay,
                scholarshipPercentage: isSplitHead ? null : (sf?.scholarship_percentage != null ? Number(sf.scholarship_percentage) : null),
                netAmount,
                amountDeposited: finalPaid,
                balance: Math.max(netAmount - finalPaid, 0),
                isArrear,
                isSurcharge,
                feeDate: h.student_fees?.fee_date?.toISOString().split('T')[0],
                target_month: h.student_fees?.target_month,
                // Carried so downstream consolidation, sorting and the 4th-column
                // history can each resolve this head's own term rather than the
                // voucher's — they run long after `sf` is out of scope.
                term_start_month: h.student_fees?.term_start_month ?? null,
                academic_year: effectiveAcadYear || h.student_fees?.academic_year,
                fee_type_id: sf?.fee_type_id ?? null,
                priority_order: sf?.fee_types?.priority_order ?? null,
                voucher_head_id: h.id,
            };
        });

        // 4. Consolidate surcharges from voucher_arrear_surcharges (not from heads)
        const nonSurcharges = heads; // all heads are now regular fees
        const surchargeRows: any[] = (voucher as any).voucher_arrear_surcharges ?? [];
        const activeSurchargeRows = surchargeRows.filter((s: any) => !s.waived);
        const consolidatedSurchargeAmt = activeSurchargeRows.reduce(
            (sum: number, s: any) => sum + Number(s.amount), 0
        );

        // Each head resolves its own term, so a list spanning a term change still
        // orders and ranges on real calendar time.
        const getMonthAbsoluteIndex = (targetMonth: number, academicYear: string, term?: TermContext) =>
            monthAbsoluteIndex(targetMonth, academicYear, term ?? voucherTerm);

        const buildRangeLabel = (
            startMonth: number,
            startYear: string,
            endMonth: number,
            endYear: string,
            startTerm?: TermContext,
            endTerm?: TermContext,
        ) => {
            const start = getMonthYearLabel(startMonth, startYear, startTerm ?? voucherTerm).toUpperCase();
            const end = getMonthYearLabel(endMonth, endYear, endTerm ?? voucherTerm).toUpperCase();
            return start === end ? `(${start})` : `(${start} - ${end})`;
        };

        // Consolidate fee-head rows by base description and contiguous months.
        // Example: AUG, SEP, OCT -> AUG - OCT; JUN, JUL -> JUN - JUL
        const consolidatable = nonSurcharges.filter(
            (h) =>
                !h.isDiscount &&
                !h.isSurcharge &&
                !(h as any).isWaived &&
                h.target_month != null &&
                !!h.academic_year &&
                !!h.baseDescription,
        );
        const nonConsolidatable = nonSurcharges.filter(
            (h) =>
                h.isDiscount ||
                h.isSurcharge ||
                (h as any).isWaived ||
                h.target_month == null ||
                !h.academic_year ||
                !h.baseDescription,
        );

        const groupedByDescription = new Map<string, any[]>();
        for (const head of consolidatable) {
            const key = `${head.baseDescription}|${head.isArrear ? 'AR' : 'NR'}`;
            if (!groupedByDescription.has(key)) groupedByDescription.set(key, []);
            groupedByDescription.get(key)!.push(head);
        }

        const consolidatedByRanges: any[] = [];
        for (const [, groupHeads] of groupedByDescription) {
            const sorted = [...groupHeads]
                .map((h) => ({
                    ...h,
                    __absIndex: getMonthAbsoluteIndex(h.target_month, h.academic_year, termOf(h)),
                }))
                .filter((h) => h.__absIndex != null)
                .sort((a, b) => a.__absIndex - b.__absIndex);

            if (sorted.length === 0) continue;

            let rangeStart = sorted[0];
            let rangeEnd = sorted[0];
            let aggregate = {
                amount: Number(sorted[0].amount || 0),
                discount: Number(sorted[0].discount || 0),
                amountAfterDiscount: Number(sorted[0].amountAfterDiscount || 0),
                scholarship: Number(sorted[0].scholarship || 0),
                netAmount: Number(sorted[0].netAmount || 0),
                amountDeposited: Number(sorted[0].amountDeposited || 0),
                balance: Number(sorted[0].balance || 0),
            };

            for (let i = 1; i < sorted.length; i++) {
                const current = sorted[i];
                const isContiguous = current.__absIndex === rangeEnd.__absIndex + 1;

                if (isContiguous) {
                    rangeEnd = current;
                    aggregate.amount += Number(current.amount || 0);
                    aggregate.discount += Number(current.discount || 0);
                    aggregate.amountAfterDiscount += Number(current.amountAfterDiscount || 0);
                    aggregate.scholarship += Number(current.scholarship || 0);
                    aggregate.netAmount += Number(current.netAmount || 0);
                    aggregate.amountDeposited += Number(current.amountDeposited || 0);
                    aggregate.balance += Number(current.balance || 0);
                    continue;
                }

                consolidatedByRanges.push({
                    ...rangeStart,
                    description: `${rangeStart.baseDescription} ${buildRangeLabel(
                        rangeStart.target_month,
                        rangeStart.academic_year,
                        rangeEnd.target_month,
                        rangeEnd.academic_year,
                        termOf(rangeStart),
                        termOf(rangeEnd),
                    )}`,
                    originalDescription: `${rangeStart.baseDescription} ${buildRangeLabel(
                        rangeStart.target_month,
                        rangeStart.academic_year,
                        rangeEnd.target_month,
                        rangeEnd.academic_year,
                        termOf(rangeStart),
                        termOf(rangeEnd),
                    )}`,
                    amount: aggregate.amount,
                    discount: aggregate.discount,
                    amountAfterDiscount: aggregate.amountAfterDiscount,
                    scholarship: aggregate.scholarship,
                    // Percentage is a rate, not additive — carried via the `...rangeStart`
                    // spread above (assumes a uniform rate across the consolidated range,
                    // true whenever the universal setter or per-row entry used one value).
                    netAmount: aggregate.netAmount,
                    amountDeposited: aggregate.amountDeposited,
                    balance: Math.max(aggregate.balance, 0),
                });

                rangeStart = current;
                rangeEnd = current;
                aggregate = {
                    amount: Number(current.amount || 0),
                    discount: Number(current.discount || 0),
                    amountAfterDiscount: Number(current.amountAfterDiscount || 0),
                    scholarship: Number(current.scholarship || 0),
                    netAmount: Number(current.netAmount || 0),
                    amountDeposited: Number(current.amountDeposited || 0),
                    balance: Number(current.balance || 0),
                };
            }

            consolidatedByRanges.push({
                ...rangeStart,
                description: `${rangeStart.baseDescription} ${buildRangeLabel(
                    rangeStart.target_month,
                    rangeStart.academic_year,
                    rangeEnd.target_month,
                    rangeEnd.academic_year,
                    termOf(rangeStart),
                    termOf(rangeEnd),
                )}`,
                originalDescription: `${rangeStart.baseDescription} ${buildRangeLabel(
                    rangeStart.target_month,
                    rangeStart.academic_year,
                    rangeEnd.target_month,
                    rangeEnd.academic_year,
                    termOf(rangeStart),
                    termOf(rangeEnd),
                )}`,
                amount: aggregate.amount,
                discount: aggregate.discount,
                amountAfterDiscount: aggregate.amountAfterDiscount,
                scholarship: aggregate.scholarship,
                netAmount: aggregate.netAmount,
                amountDeposited: aggregate.amountDeposited,
                balance: Math.max(aggregate.balance, 0),
            });
        }

        // Surcharge is not a fee head — it is shown via totalSurcharge / surchargeWaived in PDF details.

        const missedArrearInstallments = await this.selectMissedArrearInstallments(
            voucher,
            studentInstallmentFees as any[],
            classTerms,
        );

        const missedArrearFeeItems = missedArrearInstallments.map((f: any) => {
            const group = installmentGroups.get(f.installment_id!) || [];
            const total = f.student_fee_installments?.installment_count || group.length;
            const seqNum = standaloneSequenceMap.get(f.id) ?? 0;
            const feeType = f.student_fee_installments?.fee_types?.description || 'Fee';
            const desc = getInstallmentLabel(feeType, seqNum, total, f.target_month, f.academic_year, termOf(f));
            const amount = Number(f.amount || 0);
            return {
                description: desc,
                originalDescription: desc,
                baseDescription: getInstallmentLabel(feeType, seqNum, total),
                amount,
                discount: 0,
                netAmount: amount,
                amountDeposited: 0,
                balance: amount,
                isArrear: true,
                isSurcharge: false,
                isDiscount: false,
                feeDate: f.fee_date?.toISOString().split('T')[0],
                target_month: f.target_month,
                term_start_month: f.term_start_month ?? null,
                academic_year: f.academic_year,
            };
        });

        // One fixed rule for every rendered voucher: group by fee type, order
        // groups by fee_types.priority_order, order heads within a group by
        // target month. Discounts (no fee_type_id of their own) are matched
        // against `consolidatable` — the pre-range, one-row-per-month list —
        // rather than `consolidatedByRanges`, whose rows only carry the START
        // month of a merged range and would miss a discount for a month in the
        // middle of it. missedArrearFeeItems are synthetic "not yet on this
        // voucher" rows and stay appended last, unchanged.
        const toOrderablePdfHead = (h: any): OrderableHead<any> => ({
            ref: h,
            headId: h.voucher_head_id ?? null,
            feeTypeId: h.fee_type_id ?? null,
            priorityOrder: h.priority_order ?? null,
            targetMonth: h.target_month ?? null,
            academicYear: h.academic_year ?? null,
            term: termOf(h),
            isDiscount: h.isDiscount === true,
        });
        const orderedRealAndDiscountHeads = orderVoucherHeads(
            [...consolidatedByRanges, ...nonConsolidatable].map(toOrderablePdfHead),
            consolidatable.map(toOrderablePdfHead),
        );
        const feeHeads = [...orderedRealAndDiscountHeads, ...missedArrearFeeItems];

        // Consolidated month-range label for the arrears row, e.g. "ARREARS (AUG 25 – OCT 25)"
        const arrearHeadsForLabel = nonSurcharges.filter(h => h.isArrear && h.target_month != null);
        const arrearsLabel = arrearHeadsForLabel.length > 0
            ? `ARREARS (${getConsolidatedMonthsLabel(
                arrearHeadsForLabel.map(h => ({
                    month: h.target_month!,
                    academicYear: h.academic_year || '',
                    term: termOf(h),
                })),
                voucherTerm,
            )})`
            : 'TOTAL ARREARS';

        const totalAmount = Number(voucher.total_payable_before_due || 0);

        // "LAST 3 DEPOSITS" sidebar panel — the student's most recent actual deposits,
        // not the per-fee-head list this used to be. See buildDepositsPanel().
        const { paymentHistory, paymentHistoryTitle } = await this.buildDepositsPanel(
            voucher.student_id,
            termOf,
            standaloneSequenceMap,
            installmentGroups,
        );

        // Main Label: Consolidate ALL heads in the voucher.
        // Shared with the parent-app payload (normalizeVoucher) so the challan
        // and the app can never disagree about the months being billed.
        const monthLabel = buildVoucherMonthsLabel(voucher.voucher_heads, {
            month: voucher.month,
            feeDate: voucher.fee_date,
            classId: voucher.class_id,
            classTerms,
        });

        const feeDateStr = voucher.fee_date
            ? new Date(voucher.fee_date).toISOString().slice(0, 10)
            : pktDateKey();
        const grOrCc = voucher.students?.gr_number || `CC${voucher.student_id}`;
        // SPECIAL ADMIN WORKFLOW: distinct suffix when forceHeadsAsCurrent is on,
        // so this alternate receipt never collides with / overwrites the
        // canonical voucher PDF or its pdf_url. See generateMainColumnReceipt().
        //
        // 'waived' earns a suffix for the same reason 'paid' does: the WAIVED
        // challan is a frozen artifact stored under waived_pdf_url, so its
        // object key must never be the unpaid challan's key — otherwise waiving
        // would overwrite the issued challan in storage and un-waiving would
        // leave pdf_url pointing at a WAIVED-watermarked file.
        const paidSuffix = [
            paidStamp ? 'paid' : null,
            waived ? 'waived' : null,
            forceHeadsAsCurrent ? 'main-receipt' : null,
        ]
            .filter(Boolean)
            .join('-');
        // Kept separate from `key` so callers can hand the exact download name to
        // clients instead of parsing it back out of the URL — gr_number is free
        // text, so a GR containing "/" would make the basename wrong.
        const filename = buildVoucherFilename({ grNumber: grOrCc, feeDate: feeDateStr, voucherId: voucher.id, suffix: paidSuffix || undefined });
        const key = `vouchers/${voucher.student_id}/${filename}`;
        const qrUrl = this.storage.getPublicUrl(key);

        const studentDiscipline = (voucher.students?.student_admissions || []).find((a: any) => a.discipline?.trim())?.discipline?.trim() || null;
        const classNameForGroup = voucher.classes?.description || voucher.students?.classes?.description || '';
        const classCodeForGroup = voucher.classes?.class_code || voucher.students?.classes?.class_code || '';
        const academicSystemForGroup = voucher.classes?.academic_system || voucher.students?.classes?.academic_system || voucher.students?.student_admissions?.[0]?.academic_system || '';

        const isGroupEligible = isEligibleForDisciplineGroup({
            className: classNameForGroup,
            classCode: classCodeForGroup,
            academicSystem: academicSystemForGroup,
        });

        const studentGroup = isGroupEligible && studentDiscipline ? studentDiscipline : undefined;

        return {
            voucherData: {
                voucherNumber: (voucher as any).voucher_number ?? voucher.id.toString(),
                student: {
                    cc: voucher.students.cc,
                    fullName: (voucher.students.full_name || '').toUpperCase(),
                    fatherName: (
                        (voucher.students?.student_guardians || []).find((sg: any) => isFatherRelationship(sg.relationship))?.guardians?.full_name
                        || voucher.students?.student_guardians?.[0]?.guardians?.full_name
                        || 'N/A'
                    ).toUpperCase(),
                    gender: (voucher.students?.gender || 'N/A').toUpperCase(),
                    grNumber: voucher.students.gr_number || 'N/A',
                    className: challanClassLabel(voucher.classes),
                    sectionName: (voucher.sections?.description || 'N/A').toUpperCase(),
                    houseName: (voucher.students?.houses?.house_color || voucher.students?.houses?.house_name || 'N/A').toUpperCase(),
                    classId: voucher.class_id,
                    group: studentGroup ? String(studentGroup).toUpperCase() : undefined,
                },
                siblings: siblings.filter(s => s.cc !== voucher.student_id).map(s => ({
                    cc: s.cc,
                    fullName: (s.full_name || '').toUpperCase(),
                    grNumber: s.gr_number || 'N/A',
                    className: challanClassLabel(s.classes),
                    sectionName: (s.sections?.description || 'N/A').toUpperCase(),
                })),
                campusName: voucher.campuses?.campus_name || 'Main Campus',
                // Same rule as create: uniform head years win so regenerating a PDF for a
                // voucher whose fees are tagged 2025-2026 prints that session, not fee_date's.
                // When heads span multiple sessions (e.g. an arrear head from 2025-2026
                // alongside a current head from 2026-2027), list every year involved instead
                // of collapsing to one — see resolveVoucherAcademicYearLabel.
                academicYear: resolveVoucherAcademicYearLabel(
                    heads
                        .filter((h: any) => !h.isDiscount)
                        .map((h: any) => h.academic_year),
                    {
                        feeDate: voucher.fee_date,
                        term: voucherTerm,
                        stored: voucher.academic_year,
                    },
                ),
                month: monthLabel,
                issueDate: voucher.issue_date.toISOString().split('T')[0],
                dueDate: voucher.due_date.toISOString().split('T')[0],
                validityDate: voucher.validity_date ? voucher.validity_date.toISOString().split('T')[0] : 'N/A',
                bank: {
                    name: voucher.bank_accounts?.bank_name || 'N/A',
                    title: voucher.bank_accounts?.account_title || 'N/A',
                    account: voucher.bank_accounts?.account_number || 'N/A',
                    iban: voucher.bank_accounts?.iban || 'N/A',
                    address: voucher.bank_accounts?.bank_address || 'N/A',
                },
                feeHeads,
                totalAmount,
                totalPaid: heads.reduce((sum, h) => sum + h.amountDeposited, 0),
                outstandingBalance: Math.max(totalAmount - heads.reduce((sum, h) => sum + h.amountDeposited, 0), 0),
                lateFeeAmount: pdfLateFeeAmount(voucher),
                reprintFeeAmount: voucher.reprint_fee_charge ? Number(voucher.reprint_fee_amount ?? 100) : 0,
                qrUrl,
                paidStamp,
                payImmediate,
                payImmediateRepeat,
                revised,
                waived,
                generatedByName: voucher.generated_by_name ?? undefined,
                generatedAt: voucher.generated_at ?? undefined,
                showDiscount: true,
                surchargeWaived: voucher.surcharge_waived,
                totalSurcharge: surchargeRows.reduce((sum: number, s: any) => sum + Number(s.amount), 0),
                arrearsLabel,
                // `monthLabel` is resolved here rather than in the PDF components:
                // both of them used to re-derive it from the *student's current*
                // class_id, which is one step worse than the voucher's, and neither
                // can see student_fees.term_start_month. Shipping the finished
                // string keeps one implementation of the rule.
                arrearsHistory: [
                    ...nonSurcharges
                        .filter(fh => fh.isArrear && !fh.isDiscount)
                        .map(fh => ({
                            date: fh.feeDate || 'N/A',
                            head: fh.description,
                            amount: fh.netAmount.toLocaleString(),
                            totalAmount: fh.netAmount.toLocaleString(),
                            target_month: fh.target_month,
                            academic_year: fh.academic_year,
                            monthLabel: fh.target_month != null
                                ? getMonthYearLabel(fh.target_month, fh.academic_year || '', termOf(fh)).toUpperCase()
                                : null,
                            __sortIndex: fh.target_month != null
                                ? (getMonthAbsoluteIndex(fh.target_month, fh.academic_year ?? '', termOf(fh)) ?? 0)
                                : 0,
                        })),
                    ...missedArrearInstallments.map((f: any) => {
                        const group = installmentGroups.get(f.installment_id!) || [];
                        const total = f.student_fee_installments?.installment_count || group.length;
                        const seqIdx = group.findIndex((sf: any) => sf.id === f.id);
                        const feeType = f.student_fee_installments?.fee_types?.description || 'Fee';
                        return {
                            date: f.fee_date?.toISOString().split('T')[0] || 'N/A',
                            head: getInstallmentLabel(feeType, seqIdx + 1, total),
                            amount: Number(f.amount || 0).toLocaleString(),
                            totalAmount: Number(f.amount || 0).toLocaleString(),
                            target_month: f.target_month,
                            academic_year: f.academic_year,
                            monthLabel: f.target_month != null
                                ? getMonthYearLabel(f.target_month, f.academic_year || '', termOf(f)).toUpperCase()
                                : null,
                            __sortIndex: f.target_month != null
                                ? (getMonthAbsoluteIndex(f.target_month, f.academic_year ?? '', termOf(f)) ?? 0)
                                : 0,
                        };
                    }),
                ].sort((a, b) => a.__sortIndex - b.__sortIndex),
                installmentsHistory: (studentInstallmentFees as any[])
                    .filter(f => {
                        const isStandalone = f.installment_id && f.fee_type_id === f.student_fee_installments?.fee_type_id;
                        if (!isStandalone) return false;
                        // Split-paid fragments ('PARTIAL PAYMENT OF...') are the other half
                        // of a 'BALANCE PAYMENT OF...' row that already represents this slot
                        // in the history — listing both would show the same installment twice.
                        if (((f.description_prefix ?? '') as string).startsWith('PARTIAL PAYMENT OF')) return false;
                        // The 4th column (INSTALLMENTS PLAN) always lists every installment head
                        // for the plan — past, current, and future — even though the current
                        // period's head is also shown in the main fee columns. Previously the
                        // current-period head was deliberately excluded here to avoid the
                        // "duplicate" line, but the plan is meant to be a complete at-a-glance
                        // view of all twelve heads regardless of what's also on the main columns.
                        return true;
                    })
                    .sort((a: any, b: any) => {
                        const aDate = a.fee_date ? new Date(a.fee_date).getTime() : 0;
                        const bDate = b.fee_date ? new Date(b.fee_date).getTime() : 0;
                        return aDate - bDate;
                    })
                    .map((f: any) => {
                        const group = installmentGroups.get(f.installment_id!) || [];
                        const total = f.student_fee_installments?.installment_count || group.length;
                        const seqNum = standaloneSequenceMap.get(f.id) ?? 0;
                        const feeType = f.student_fee_installments?.fee_types?.description || 'Fee';
                        const month = f.target_month
                            ? getMonthYearLabel(f.target_month, f.academic_year || '', termOf(f)).toUpperCase()
                            : 'N/A';
                        return {
                            head: getInstallmentLabel(feeType, seqNum, total),
                            month,
                            amount: Number(f.amount || 0),
                            // A written-off installment is settled, not owed — never print it as DUE.
                            status: f.status === 'PAID' ? 'PAID' : f.status === 'WAIVED' ? 'WAIVED' : 'DUE',
                        };
                    }),
                paymentHistory,
                paymentHistoryTitle,
            },
            key,
            filename
        };
    }

    /**
     * Builds the "LAST 3 DEPOSITS" sidebar panel: the student's three most recent
     * deposits (by deposit_date, all-time, across every voucher), one row per
     * `deposits` record with its allocations collapsed. A discount credited alongside
     * a deposit is a separate `type='DISCOUNT'` allocation sharing the deposit id with
     * the cash (written by applyDiscountCreditInTx); it is surfaced as an informational
     * green sub-row and is NOT added into the deposited running total — a DISCOUNT
     * allocation is a non-cash credit, the same treatment cash-total code uses
     * elsewhere.
     *
     * `totalAmount` on the last row is what the PDF prints as "TOTAL DEPOSITED".
     */
    private async buildDepositsPanel(
        studentId: number,
        termOf: (sf: any) => TermContext,
        standaloneSequenceMap: Map<number, number>,
        installmentGroups: Map<number, any[]>,
    ): Promise<{ paymentHistory: any[]; paymentHistoryTitle: string }> {
        const recentDeposits = await this.prisma.deposits.findMany({
            where: { student_id: studentId },
            orderBy: { deposit_date: 'desc' },
            take: 3,
            include: {
                deposit_allocations: {
                    include: {
                        student_fees: {
                            include: { fee_types: true, student_fee_installments: true },
                        },
                    },
                },
            },
        });
        const orderedDeposits = [...recentDeposits].reverse(); // chronological for display

        // Same head-label shape the old per-fee-head list used: resolve each head's own
        // term rather than the voucher's, so a head billed under a different class/term
        // still prints its correct "MON 'YY".
        const headLabelForFee = (sf: any): string => {
            const feeTypeDesc = sf?.fee_types?.description || 'Fee';
            const prefixStr = sf?.description_prefix ? `${sf.description_prefix} ` : '';
            const sfTerm = termOf(sf);
            const sfEffectiveYear = sf?.academic_year ||
                ((resolveTermStartMonth(sfTerm) !== DEFAULT_TERM_START_MONTH && sf?.fee_date)
                    ? deriveAcademicYear(new Date(sf.fee_date).toISOString(), sfTerm)
                    : '');
            const monthSuffix = sf?.target_month != null
                ? ` ${getMonthYearLabel(sf.target_month, sfEffectiveYear, sfTerm).toUpperCase()}`
                : '';

            // A standalone installment head (its fee_type_id matches the plan's) reads
            // like a full head otherwise — tag it with its position in the plan. The
            // sequence map is keyed by student_fees.id; a "PARTIAL PAYMENT OF" split
            // fragment isn't in it, so fall back to its balance sibling (split_pair_id),
            // which holds the slot.
            const isStandaloneInstallment =
                sf?.installment_id && sf.fee_type_id === sf.student_fee_installments?.fee_type_id;
            if (isStandaloneInstallment) {
                const seqNum =
                    standaloneSequenceMap.get(sf.id) ??
                    (sf.split_pair_id != null ? standaloneSequenceMap.get(sf.split_pair_id) : undefined);
                const total =
                    Number(sf.student_fee_installments?.installment_count) ||
                    installmentGroups.get(sf.installment_id)?.length ||
                    0;
                if (seqNum && total) {
                    return `${prefixStr}${feeTypeDesc}${monthSuffix} (INSTALLMENT ${seqNum}/${total})`;
                }
            }

            return `${prefixStr}${feeTypeDesc}${monthSuffix}`;
        };

        const NON_FEE_HEAD_LABEL: Record<string, string> = {
            LATE_FEE: 'LATE FEE',
            SURCHARGE: 'ARREAR SURCHARGE',
        };

        let paymentRunningTotal = 0;
        const paymentHistory: any[] = [];
        for (const dep of orderedDeposits as any[]) {
            // TAFSD-421: an excess went to family credit, not to this bill.
            const cash = Number(dep.total_amount ?? 0) - Number(dep.excess_amount ?? 0);
            paymentRunningTotal += cash;

            const headParts = new Set<string>();
            let discountApplied = 0;
            for (const alloc of (dep.deposit_allocations ?? [])) {
                if (alloc.type === 'DISCOUNT') {
                    discountApplied += Number(alloc.amount ?? 0);
                    continue; // shown as its own sub-row, not in the head list
                }
                const fixedLabel = NON_FEE_HEAD_LABEL[alloc.type];
                if (fixedLabel) {
                    headParts.add(fixedLabel);
                    continue;
                }
                if (alloc.student_fees) headParts.add(headLabelForFee(alloc.student_fees));
            }

            const dateStr = dep.deposit_date
                ? new Date(dep.deposit_date).toISOString().split('T')[0]
                : 'N/A';

            paymentHistory.push({
                date: dateStr,
                head: [...headParts].join(', ') || '-',
                amount: cash.toLocaleString(),
                totalAmount: paymentRunningTotal.toLocaleString(),
                payment_method: dep.payment_method || null,
                isDiscount: false,
            });

            if (discountApplied > 0) {
                paymentHistory.push({
                    date: dateStr,
                    head: 'DISCOUNT APPLIED',
                    amount: `-${discountApplied.toLocaleString()}`,
                    totalAmount: paymentRunningTotal.toLocaleString(), // unchanged — discount is not cash
                    payment_method: null,
                    isDiscount: true,
                });
            }
        }

        const paymentHistoryTitle = orderedDeposits.length === 0
            ? 'PAYMENT HISTORY'
            : `PAYMENT HISTORY (LAST ${orderedDeposits.length} PAYMENT${orderedDeposits.length === 1 ? '' : 'S'})`;

        return { paymentHistory, paymentHistoryTitle };
    }

    async findOne(id: number, user?: IJwtStaffPayload) {
        const [voucher, classTerms] = await Promise.all([
            this.prisma.vouchers.findUnique({
                where: { id },
                include: VOUCHER_INCLUDE,
            }),
            getClassTermMap(this.prisma),
        ]);

        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher with ID ${id} not found`);
        }

        return this.normalizeVoucher(voucher, classTerms);
    }

    async findByStudentCC(cc: number, familyId?: number) {
        const voidFilter = DEV_ALLOW_VOID_DEPOSITS
            ? {}
            : {
                OR: [
                    // Parents must still see EXPIRED vouchers (APP-01). We only suppress VOID
                    // vouchers unless they have deposits attached.
                    { status: { notIn: ['VOID'] } },
                    {
                        status: { in: ['VOID'] },
                        voucher_heads: { some: { amount_deposited: { gt: 0 } } },
                    },
                ],
            };

        // Staff by-student (no familyId) must still see held vouchers so they can
        // review them. Parent-facing calls always pass familyId and must not.
        const releaseFilter = familyId ? { released_to_parent_at: { not: null } } : {};

        const [vouchers, classTerms] = await Promise.all([
            this.prisma.vouchers.findMany({
                where: {
                    student_id: cc,
                    ...voidFilter,
                    ...releaseFilter,
                    ...(familyId ? { students: { family_id: familyId } } : {})
                },
                include: VOUCHER_INCLUDE,
                orderBy: { issue_date: 'asc' },
            }),
            getClassTermMap(this.prisma),
        ]);
        return vouchers.map((v) => this.normalizeVoucher(v, classTerms));
    }

    /**
     * Parent-facing: return the frozen PAID receipt for one voucher, minting it
     * on the first request.
     *
     * Deliberately a per-voucher endpoint rather than lazy work inside
     * findByStudentCC — that list returns EVERY voucher for a student, most of
     * them PAID for a student a couple of years in. Rendering them all on a
     * ledger open would take seconds to minutes and would freeze names for
     * receipts nobody asked for. Here the mint is one bounded PDF behind an
     * explicit tap, and already-frozen vouchers never reach this at all because
     * paid_pdf_url comes back on the list for free.
     */
    async ensurePaidPdfForParent(voucherId: number, studentCc: number, familyId: number) {
        const student = await this.prisma.students.findFirst({
            where: { cc: studentCc, family_id: familyId, deleted_at: null },
            select: { cc: true },
        });

        if (!student) {
            throw new ForbiddenException(`Student #${studentCc} not linked to your family`);
        }

        // Scoped by student_id so a parent cannot mint another family's receipt
        // by guessing a voucher id.
        const voucher = await this.prisma.vouchers.findFirst({
            where: { id: voucherId, student_id: studentCc, released_to_parent_at: { not: null } },
            select: { id: true, status: true, paid_pdf_url: true, paid_pdf_filename: true },
        });

        if (!voucher) {
            throw new NotFoundException(`Voucher ${voucherId} not found`);
        }

        if (voucher.status !== 'PAID') {
            throw new BadRequestException('This challan is not marked paid yet.');
        }

        if (voucher.paid_pdf_url) {
            return {
                pdf_url: voucher.paid_pdf_url,
                filename: voucher.paid_pdf_filename ?? undefined,
                frozen: true,
            };
        }

        // generatedByName intentionally omitted — ensureVoucherGenerationMeta's
        // existing rule then leaves the footer as "TAFSync System" rather than
        // attributing the voucher to a parent.
        return this.generatePdf(voucherId, true, true, undefined);
    }

    async resolveVoucherForParentByMonth(
        studentCc: number,
        familyId: number,
        academicYear: string,
        targetMonth: number,
    ) {
        const student = await this.prisma.students.findFirst({
            where: {
                cc: studentCc,
                family_id: familyId,
                deleted_at: null,
            },
            select: { cc: true },
        });

        if (!student) {
            throw new ForbiddenException(
                `Student #${studentCc} not linked to your family`,
            );
        }

        // Prefer an active voucher (non-VOID, non-EXPIRED). If none exists for the
        // requested month/year, fall back to the latest EXPIRED voucher so the
        // parent can see it and request regeneration (APP-01).
        const baseWhere = {
            student_id: studentCc,
            released_to_parent_at: { not: null },
            OR: [
                { academic_year: academicYear },
                {
                    voucher_heads: {
                        some: {
                            student_fees: {
                                academic_year: academicYear,
                            },
                        },
                    },
                },
            ],
            AND: [
                {
                    OR: [
                        { month: targetMonth },
                        {
                            voucher_heads: {
                                some: {
                                    student_fees: {
                                        target_month: targetMonth,
                                    },
                                },
                            },
                        },
                    ],
                },
            ],
        };

        const orderBy = [{ issue_date: 'desc' as const }, { id: 'desc' as const }];

        let voucher = await this.prisma.vouchers.findFirst({
            where: {
                ...baseWhere,
                status: { notIn: ['VOID', 'EXPIRED'] },
            },
            include: VOUCHER_INCLUDE,
            orderBy,
        });

        if (!voucher) {
            voucher = await this.prisma.vouchers.findFirst({
                where: {
                    ...baseWhere,
                    status: { in: ['EXPIRED'] },
                },
                include: VOUCHER_INCLUDE,
                orderBy,
            });
        }

        if (!voucher) {
            return {
                exists: false,
                message: VouchersService.missingVoucherMessage,
            };
        }

        const classTerms = await getClassTermMap(this.prisma);
        return {
            exists: true,
            voucher: this.normalizeVoucher(voucher, classTerms),
        };
    }

    async update(id: number, dto: UpdateVoucherDto, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const before = await this.findOne(id, user); // ensure it exists, is in scope, + capture prior values

        const needsPdfInvalidation =
            dto.issue_date ||
            dto.due_date ||
            dto.validity_date !== undefined ||
            dto.status !== undefined ||
            dto.late_fee_charge !== undefined ||
            dto.bank_account_id ||
            dto.section_id !== undefined;

        const updated = await this.prisma.vouchers.update({
            where: { id },
            data: {
                ...(dto.issue_date ? { issue_date: new Date(dto.issue_date) } : {}),
                ...(dto.due_date ? { due_date: new Date(dto.due_date) } : {}),
                ...(dto.validity_date !== undefined ? { validity_date: dto.validity_date ? new Date(dto.validity_date) : null } : {}),
                ...(dto.status !== undefined ? { status: dto.status } : {}),
                ...(dto.late_fee_charge !== undefined ? { late_fee_charge: dto.late_fee_charge } : {}),
                ...(dto.bank_account_id ? { bank_account_id: dto.bank_account_id } : {}),
                ...(dto.section_id !== undefined ? { section_id: dto.section_id } : {}),
                // Only the unpaid render is invalidated here. paid_pdf_url is a
                // frozen record of a payment that already happened, not a cache —
                // it is never invalidated on an edit, not even when dto.status is
                // set. The sole exception is a real payment reversal; see
                // clearDeposit() / reverseDeposit().
                ...(needsPdfInvalidation ? { pdf_url: null } : {}),
            },
            include: VOUCHER_INCLUDE,
        });

        // Moving a voucher between a UBL and a non-UBL account changes how it is
        // numbered (voucherNumberFor) — renumber so the challan and the bank agree.
        if (dto.bank_account_id && dto.bank_account_id !== (before as any).bank_account_id) {
            const numberDate = (updated as any).fee_date ?? (updated as any).issue_date;
            const expected = voucherNumberFor(id, new Date(numberDate), (updated as any).bank_accounts?.bank_name);
            if (expected !== (updated as any).voucher_number) {
                await this.prisma.vouchers.update({ where: { id }, data: { voucher_number: expected } as any });
                (updated as any).voucher_number = expected;
            }
        }

        // One user action → one parent row; per-field diffs nest as children.
        const fieldChecks: Array<{ field: string; before: string | null; after: string | null; label: string }> = [
            { field: 'issue_date', before: this.fmtDate((before as any).issue_date), after: this.fmtDate((updated as any).issue_date), label: 'Issue date' },
            { field: 'due_date', before: this.fmtDate((before as any).due_date), after: this.fmtDate((updated as any).due_date), label: 'Due date' },
            { field: 'validity_date', before: this.fmtDate((before as any).validity_date), after: this.fmtDate((updated as any).validity_date), label: 'Validity date' },
            { field: 'status', before: (before as any).status ?? null, after: (updated as any).status ?? null, label: 'Status' },
            { field: 'late_fee_charge', before: String((before as any).late_fee_charge), after: String((updated as any).late_fee_charge), label: 'Late-fee charge' },
            { field: 'bank_account_id', before: (before as any).bank_account_id != null ? String((before as any).bank_account_id) : null, after: (updated as any).bank_account_id != null ? String((updated as any).bank_account_id) : null, label: 'Bank account' },
            { field: 'section_id', before: (before as any).section_id != null ? String((before as any).section_id) : null, after: (updated as any).section_id != null ? String((updated as any).section_id) : null, label: 'Section' },
        ];
        const changes = fieldChecks.filter((c) => c.before !== c.after);
        if (changes.length > 0) {
            const voucherNo = (updated as any).voucher_number || 'N/A';
            const studentId = (updated as any).student_id;
            await this.auditLogs.logGroup(
                {
                    entity_type: 'VOUCHER',
                    entity_id: String(id),
                    action: 'UPDATED',
                    changed_by: changedBy,
                    student_id: studentId,
                    note: `Voucher #${id} (no. ${voucherNo}) updated — ${changes.length} field(s) changed: ${changes.map((c) => c.label).join(', ')}.`,
                },
                changes.map((c) => ({
                    entity_type: 'VOUCHER',
                    entity_id: String(id),
                    action: 'UPDATED',
                    field: c.field,
                    old_value: c.before,
                    new_value: c.after,
                    student_id: studentId,
                    note: `${c.label} changed from "${c.before ?? '—'}" to "${c.after ?? '—'}".`,
                })),
            );
        }

        return updated;
    }

    async recordDeposit(voucherId: number, dto: RecordVoucherDepositDto, changedBy: string = 'system', user?: IJwtStaffPayload) {
        return (await this.recordDepositWithId(voucherId, dto, changedBy, user)).voucher;
    }

    /**
     * recordDeposit, also handing back the deposit it booked (null when nothing was
     * booked). TAFSD-630: the counter and UBL need it to start an automatic exam
     * document release once the deposit has committed.
     */
    async recordDepositWithId(voucherId: number, dto: RecordVoucherDepositDto, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const depositAmount = new Prisma.Decimal(dto.amount);
        const lateFeeAmount = new Prisma.Decimal(dto.late_fee ?? 0);
        const distributionEntries = Object.entries(dto.distributions ?? {})
            .filter(([, v]) => Number(v) > 0);

        // ── Parse surcharge allocations ──────────────────────────────────────
        const parsedSurchargeAllocations = (dto.surcharge_allocations ?? []).map(s => {
            const surchargeId = Number(s.surcharge_id);
            const amount = new Prisma.Decimal(s.amount ?? 0);
            if (!Number.isInteger(surchargeId) || surchargeId <= 0) {
                throw new BadRequestException(`Invalid surcharge id '${s.surcharge_id}' in surcharge_allocations.`);
            }
            if (amount.lt(0)) {
                throw new BadRequestException(`Surcharge allocation amount cannot be negative for surcharge #${surchargeId}.`);
            }
            return { surchargeId, amount };
        });
        const surchargesTotal = parsedSurchargeAllocations.reduce(
            (sum, s) => sum.add(s.amount),
            new Prisma.Decimal(0),
        );

        if (distributionEntries.length === 0 && lateFeeAmount.eq(0) && surchargesTotal.eq(0)) {
            throw new BadRequestException(
                'Provide at least one voucher head distribution, surcharge allocation, or late fee amount.',
            );
        }

        const parsedDistributions = distributionEntries.map(([rawHeadId, rawAmount]) => {
            const headId = Number(rawHeadId);
            if (!Number.isInteger(headId) || headId <= 0) {
                throw new BadRequestException(
                    `Invalid voucher head id '${rawHeadId}' in distributions.`,
                );
            }

            const amount = new Prisma.Decimal(rawAmount ?? 0);
            if (amount.lt(0)) {
                throw new BadRequestException(
                    `Distribution amount cannot be negative for head #${headId}.`,
                );
            }

            return { headId, amount };
        });

        const headsTotal = parsedDistributions.reduce(
            (sum, item) => sum.add(item.amount),
            new Prisma.Decimal(0),
        );
        const distributedTotal = headsTotal.add(lateFeeAmount).add(surchargesTotal);

        // TAFSD-421: family credit. An excess is cash beyond the voucher; a credit
        // payment is no cash at all. One deposit is never both.
        const excessAmount = new Prisma.Decimal(dto.excess_amount ?? 0);
        const payFromCredit = dto.pay_from_credit === true;
        if (excessAmount.gt(0) && payFromCredit) {
            throw new BadRequestException('A deposit paid from family credit cannot also have an excess.');
        }
        if (!payFromCredit && dto.payment_method === FAMILY_CREDIT_METHOD) {
            throw new BadRequestException('Family credit can only be used with "Pay from credit".');
        }

        if (!distributedTotal.add(excessAmount).eq(depositAmount)) {
            throw new BadRequestException(
                'Deposit amount must equal the sum of distributions, surcharge allocations, late fee, and any excess.',
            );
        }

        // 1. PRE-TRANSACTION VALIDATION
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            include: { voucher_heads: true },
        });

        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher with ID ${voucherId} not found`);
        }

        if (voucher.status === 'VOID' && !DEV_ALLOW_VOID_DEPOSITS) {
            throw new BadRequestException(
                `Voucher #${voucherId} has been voided and superseded by a newer voucher. Record the deposit against the newer voucher instead.`,
            );
        }
        // EXPIRED vouchers can take a deposit at the counter (TAFSD-618, the
        // status table in the root CLAUDE.md). The deposit page warns first; only
        // the bank (UBL, code 04) refuses them. Do not add EXPIRED to this guard.

        if (voucher.status === 'PAID') {
            throw new BadRequestException(
                `Voucher #${voucherId} is already fully paid.`,
            );
        }

        if (voucher.status === 'WAIVED') {
            throw new BadRequestException(
                `Voucher #${voucherId} has been waived. Un-waive it before recording a deposit.`,
            );
        }

        const voucherHeadMap = new Map(
            voucher.voucher_heads.map((h) => [h.id, h]),
        );

        for (const { headId, amount } of parsedDistributions) {
            const head = voucherHeadMap.get(headId);
            if (!head) {
                throw new BadRequestException(
                    `Voucher head #${headId} does not belong to voucher #${voucherId}.`,
                );
            }
            // A written-off head on a mixed voucher takes no money — the same rule
            // waived surcharges get below. The wholly-waived case is already caught
            // by the status check above; this is the per-head half of it, which was
            // missing: student_fees still carries the full charge with amount_paid
            // at 0, so nothing downstream would have refused the allocation.
            // Zero entries pass — the deposit UI sends a 0 for every head it shows.
            if (head.waived === true && amount.gt(0)) {
                throw new BadRequestException(
                    `Voucher head #${headId} has been waived and cannot receive a payment.`,
                );
            }
        }

        // ── Pre-validate surcharge allocations (Initial check) ──────────────
        if (parsedSurchargeAllocations.length > 0) {
            const voucherSurcharges = await (this.prisma as any).voucher_arrear_surcharges.findMany({
                where: { voucher_id: voucherId, id: { in: parsedSurchargeAllocations.map(s => s.surchargeId) } },
            });
            const surchargeMap = new Map((voucherSurcharges as any[]).map(s => [s.id, s]));
            for (const { surchargeId, amount } of parsedSurchargeAllocations) {
                const surcharge = surchargeMap.get(surchargeId);
                if (!surcharge) {
                    throw new BadRequestException(`Surcharge #${surchargeId} does not belong to voucher #${voucherId}.`);
                }
                if (surcharge.waived) {
                    throw new BadRequestException(`Surcharge #${surchargeId} has been waived and cannot receive a payment.`);
                }
                const remaining = new Prisma.Decimal(surcharge.amount).sub(
                    new Prisma.Decimal(surcharge.amount_paid ?? 0),
                );
                if (amount.gt(remaining)) {
                    throw new BadRequestException(
                        `Surcharge #${surchargeId} allocation (${amount}) exceeds its remaining balance (${remaining}).`,
                    );
                }
            }
        }

        const currentBeforeDue = new Prisma.Decimal(
            voucher.total_payable_before_due ?? 0,
        );
        const currentAfterDue = new Prisma.Decimal(
            voucher.total_payable_after_due ?? 0,
        );
        const remainingLateFee = voucher.late_fee_charge
            ? Prisma.Decimal.max(
                currentAfterDue.sub(currentBeforeDue),
                new Prisma.Decimal(0),
            )
            : new Prisma.Decimal(0);

        if (lateFeeAmount.gt(remainingLateFee)) {
            throw new BadRequestException(
                'Late fee allocation exceeds the remaining late surcharge.',
            );
        }

        let createdDepositId: number | undefined;
        let discountApplied = new Prisma.Decimal(0);
        const creditEvents: VoucherAuditEvent[] = [];

        // 2. LEAN TRANSACTION
        await this.prisma.$transaction(
            async (tx) => {
                // TAFSD-421: credit lives on the family. Lock it before reading the
                // balance, so two staff can't spend the same credit at once.
                let creditFamilyId: number | null = null;
                if (excessAmount.gt(0) || payFromCredit) {
                    const student = await tx.students.findUnique({
                        where: { cc: voucher.student_id },
                        select: { family_id: true },
                    });
                    assertHasFamily(student?.family_id);
                    creditFamilyId = student!.family_id;
                    const balance = await lockFamilyCreditBalance(tx, creditFamilyId!);
                    if (payFromCredit) assertCreditCovers(balance, depositAmount);
                }

                const distributionHeadIds = parsedDistributions.map((d) => d.headId);
                const txHeads = await tx.voucher_heads.findMany({
                    where: {
                        voucher_id: voucherId,
                        id: { in: distributionHeadIds },
                    },
                    select: {
                        id: true,
                        student_fee_id: true,
                    },
                });

                const txHeadMap = new Map(txHeads.map((head) => [head.id, head]));

                for (const { headId } of parsedDistributions) {
                    if (!txHeadMap.has(headId)) {
                        throw new BadRequestException(
                            `Voucher head #${headId} does not belong to voucher #${voucherId}.`,
                        );
                    }
                }

                const affectedStudentFeeIds: number[] = Array.from(
                    new Set(
                        txHeads
                            .map((head) => head.student_fee_id)
                            .filter(Boolean) as number[],
                    )
                );

                const studentFees = affectedStudentFeeIds.length
                    ? await tx.student_fees.findMany({
                        where: { id: { in: affectedStudentFeeIds } },
                        select: {
                            id: true,
                            amount: true,
                            amount_paid: true,
                            description_prefix: true,
                        } as any,
                    })
                    : [];
                const studentFeeMap = new Map<number, any>((studentFees as any[]).map((fee) => [fee.id, fee]));

                for (const { headId, amount } of parsedDistributions) {
                    const head = txHeadMap.get(headId)!;

                    if (!head.student_fee_id) {
                        throw new BadRequestException(
                            `Voucher head #${headId} is not linked to a student fee.`,
                        );
                    }

                    const fee = studentFeeMap.get(head.student_fee_id);
                    if (!fee) {
                        throw new BadRequestException(
                            `Student fee #${head.student_fee_id} not found for voucher head #${headId}.`,
                        );
                    }

                    const allowedAmount = Prisma.Decimal.max(
                        new Prisma.Decimal(fee.amount ?? 0).sub(
                            new Prisma.Decimal(fee.amount_paid ?? 0),
                        ),
                        new Prisma.Decimal(0),
                    );

                    if (amount.gt(allowedAmount)) {
                        throw new BadRequestException(
                            `Distribution for head #${headId} exceeds its balance.`,
                        );
                    }
                }

                // ── Step A: Update voucher_heads balances ──────────────────────
                await Promise.all(
                    parsedDistributions.map(({ headId, amount }) => {
                        if (amount.eq(0)) return Promise.resolve();
                        return tx.voucher_heads.update({
                            where: { id: headId },
                            data: {
                                amount_deposited: { increment: amount },
                            },
                        });
                    }),
                );

                if (distributionHeadIds.length > 0) {
                    await tx.$executeRaw`
                    UPDATE public.voucher_heads
                    SET balance = GREATEST(
                        COALESCE(net_amount, 0) - COALESCE(amount_deposited, 0),
                        0
                    )
                    WHERE id IN (${Prisma.join(distributionHeadIds)})
                `;
                }

                // ── Step B: Write to deposits + deposit_allocations ───────────
                const depositRecord = await tx.deposits.create({
                    data: {
                        student_id: voucher.student_id,
                        total_amount: depositAmount,
                        payment_method: payFromCredit ? FAMILY_CREDIT_METHOD : dto.payment_method ?? null,
                        reference_number: dto.reference_number ?? null,
                        excess_amount: excessAmount,
                        from_credit: payFromCredit,
                    },
                });
                createdDepositId = depositRecord.id;

                if (payFromCredit) {
                    await this.writeFamilyCreditEntryInTx(tx, creditEvents, {
                        familyId: creditFamilyId!,
                        amount: depositAmount.negated(),
                        kind: FAMILY_CREDIT_KIND.APPLIED_TO_VOUCHER,
                        studentId: voucher.student_id,
                        voucherId,
                        depositId: depositRecord.id,
                        changedBy,
                        notes: `Paid voucher #${voucherId} from family credit.`,
                    });
                }

                // One allocation per non-zero head distribution
                const allocationData: {
                    deposit_id: number;
                    student_fee_id: number | null;
                    voucher_id: number;
                    amount: Prisma.Decimal;
                    type: string;
                }[] = parsedDistributions
                    .filter(({ amount }) => amount.gt(0))
                    .map(({ headId, amount }) => {
                        const head = txHeadMap.get(headId)!;
                        return {
                            deposit_id: depositRecord.id,
                            student_fee_id: head.student_fee_id ?? null,
                            voucher_id: voucherId,
                            amount,
                            type: 'FEE_HEAD',
                        };
                    });

                // One allocation for late fee if applicable
                if (lateFeeAmount.gt(0)) {
                    allocationData.push({
                        deposit_id: depositRecord.id,
                        student_fee_id: null,
                        voucher_id: voucherId,
                        amount: lateFeeAmount,
                        type: 'LATE_FEE',
                    });
                }

                if (allocationData.length > 0) {
                    await tx.deposit_allocations.createMany({ data: allocationData });
                }

                // ── Step B2: Write surcharge allocations ─────────────────────
                for (const { surchargeId, amount } of parsedSurchargeAllocations) {
                    if (amount.eq(0)) continue;

                    // Re-validate inside transaction with lock
                    const surcharge = await (tx as any).voucher_arrear_surcharges.findUnique({
                        where: { id: surchargeId },
                    });

                    if (!surcharge) throw new BadRequestException(`Surcharge #${surchargeId} not found.`);

                    const remaining = new Prisma.Decimal(surcharge.amount).sub(
                        new Prisma.Decimal(surcharge.amount_paid ?? 0),
                    );

                    if (amount.gt(remaining)) {
                        throw new BadRequestException(
                            `Surcharge #${surchargeId} allocation (${amount}) exceeds its remaining balance (${remaining}). (Tx Error)`,
                        );
                    }

                    await tx.deposit_allocations.create({
                        data: {
                            deposit_id: depositRecord.id,
                            voucher_id: voucherId,
                            surcharge_id: surchargeId,
                            student_fee_id: null,
                            amount,
                            type: 'SURCHARGE',
                        } as any,
                    });
                    await (tx as any).voucher_arrear_surcharges.update({
                        where: { id: surchargeId },
                        data: { amount_paid: { increment: amount } },
                    });
                }

                // ── Step C: Update student_fees (amount_paid + status) ─────────
                if (affectedStudentFeeIds.length > 0) {
                    // Compute per-student-fee increment from parsedDistributions directly
                    // (avoids a groupBy on voucher_heads that can read a stale
                    // amount_deposited before Step A's increments are visible in the
                    // same Prisma transaction, and also prevents cross-voucher
                    // contamination when the same student_fee has heads in multiple vouchers).
                    const feeIncrementMap = new Map<number, Prisma.Decimal>();
                    for (const { headId, amount } of parsedDistributions) {
                        if (amount.eq(0)) continue;
                        const head = txHeadMap.get(headId)!;
                        if (!head.student_fee_id) continue;
                        const curr = feeIncrementMap.get(head.student_fee_id) ?? new Prisma.Decimal(0);
                        feeIncrementMap.set(head.student_fee_id, curr.add(amount));
                    }

                    const studentFees = await tx.student_fees.findMany({
                        where: { id: { in: affectedStudentFeeIds } },
                    });

                    await Promise.all(
                        studentFees.map((fee) => {
                            const increment = feeIncrementMap.get(fee.id) ?? new Prisma.Decimal(0);
                            if (increment.eq(0)) return Promise.resolve();

                            // Add this deposit's increment to whatever was already paid
                            const totalDeposited = new Prisma.Decimal(fee.amount_paid ?? 0).add(increment);
                            // student_fees.amount is the canonical net amount (source of truth)
                            const canonicalAmount = new Prisma.Decimal(
                                fee.amount ?? fee.amount_before_discount ?? 0,
                            );
                            const nextFeeBalance = Prisma.Decimal.max(
                                canonicalAmount.sub(totalDeposited),
                                new Prisma.Decimal(0),
                            );

                            let nextFeeStatus: 'ISSUED' | 'PARTIALLY_PAID' | 'PAID' = 'ISSUED';
                            if (nextFeeBalance.eq(0)) {
                                nextFeeStatus = 'PAID';
                            } else if (totalDeposited.gt(0)) {
                                nextFeeStatus = 'PARTIALLY_PAID';
                            }

                            return tx.student_fees.update({
                                where: { id: fee.id },
                                data: {
                                    status: nextFeeStatus as any,
                                    amount_paid: totalDeposited,
                                },
                            });
                        }),
                    );
                }

                // ── Step C2: auto-apply any available discount credit ──────────
                // If a discount is attached to this voucher, whichever of the heads
                // just touched by this deposit is still short after cash (because
                // staff/auto-fill entered the discounted total, not the gross one)
                // gets that shortfall closed by the discount here — see
                // applyDiscountCreditInTx for why this can't just be cash.
                if (distributionHeadIds.length > 0) {
                    discountApplied = await this.applyDiscountCreditInTx(
                        tx,
                        voucherId,
                        distributionHeadIds,
                        depositRecord.id,
                    );
                    await this.assertDiscountNotPaidInCashInTx(tx, voucherId, headsTotal);
                }

                // ── Step D: Update late_fee_deposited on voucher ───────────────
                if (lateFeeAmount.gt(0)) {
                    await tx.vouchers.update({
                        where: { id: voucherId },
                        data: {
                            late_fee_deposited: { increment: lateFeeAmount },
                        } as any,
                    });
                }

                // ── Step E: Recalculate voucher status ─────────────────────────
                // Minimal refresh for calculation - much faster than full VOUCHER_INCLUDE
                const refreshed = await tx.vouchers.findUnique({
                    where: { id: voucherId },
                    include: {
                        voucher_heads: true,
                    },
                });

                if (!refreshed) {
                    throw new NotFoundException(`Voucher with ID ${voucherId} not found`);
                }

                const remainingHeads = refreshed.voucher_heads.reduce(
                    (sum, head) => sum.add(new Prisma.Decimal(head.balance as any ?? 0)),
                    new Prisma.Decimal(0),
                );

                const tAfter = new Prisma.Decimal((refreshed as any).total_payable_after_due ?? 0);
                const tBefore = new Prisma.Decimal((refreshed as any).total_payable_before_due ?? 0);
                const totalLateSurcharge = Prisma.Decimal.max(tAfter.sub(tBefore), 0);
                const depositedLS = new Prisma.Decimal((refreshed as any).late_fee_deposited ?? 0);
                const remainingLS = Prisma.Decimal.max(totalLateSurcharge.sub(depositedLS), 0);

                const today = pktToday();
                const dueDate = dateOnly(refreshed.due_date);
                const isOverdue = today > dueDate;

                // Rule: If all main heads are paid, the voucher is marked as PAID.
                const allMainHeadsPaid = remainingHeads.lte(0);

                const anyHeadDeposited = refreshed.voucher_heads.some((h) =>
                    new Prisma.Decimal(h.amount_deposited as any ?? 0).gt(0),
                );

                const surcharges = await (tx as any).voucher_arrear_surcharges.findMany({
                    where: { voucher_id: voucherId, waived: false }
                });
                const surchargeRem = surcharges.reduce(
                    (sum: Prisma.Decimal, s: any) => sum.add(new Prisma.Decimal(s.amount).sub(new Prisma.Decimal(s.amount_paid ?? 0))),
                    new Prisma.Decimal(0)
                );
                const anySurchargeDep = surcharges.some((s: any) => new Prisma.Decimal(s.amount_paid ?? 0).gt(0));

                const hasAnyDeposit = anyHeadDeposited || depositedLS.gt(0) || anySurchargeDep;
                const allSurchargesPaid = surchargeRem.lte(0);

                let nextVoucherStatus = refreshed.status ?? 'UNPAID';
                if (allMainHeadsPaid && allSurchargesPaid) {
                    nextVoucherStatus = 'PAID';
                } else if (hasAnyDeposit) {
                    nextVoucherStatus = 'PARTIALLY_PAID';
                } else {
                    nextVoucherStatus = unpaidVoucherStatus(refreshed.due_date, refreshed.validity_date);
                }

                if (nextVoucherStatus !== refreshed.status) {
                    await tx.vouchers.update({
                        where: { id: voucherId },
                        data: { status: nextVoucherStatus },
                    });
                }

                // TAFSD-421: what's left once the voucher is cleared becomes credit.
                // Checked last, against the status this deposit really produced.
                if (excessAmount.gt(0)) {
                    assertExcessClearsVoucher(nextVoucherStatus, isOverdue ? remainingLS : 0);
                    await this.writeFamilyCreditEntryInTx(tx, creditEvents, {
                        familyId: creditFamilyId!,
                        amount: excessAmount,
                        kind: FAMILY_CREDIT_KIND.EXCESS_DEPOSIT,
                        studentId: voucher.student_id,
                        voucherId,
                        depositId: createdDepositId!,
                        changedBy,
                        notes: `Excess on voucher #${voucherId}, kept as family credit.`,
                    });
                }
            },
            { timeout: 30000 },
        );

        if (createdDepositId) {
            const discountNote = discountApplied.gt(0)
                ? ` Discount credit of Rs. ${discountApplied.toFixed(2)} auto-applied to close the remaining balance.`
                : '';
            await this.auditLogs.log({
                entity_type: 'DEPOSIT',
                entity_id: String(createdDepositId),
                action: 'CREATED',
                changed_by: changedBy,
                student_id: voucher.student_id,
                note: `${payFromCredit ? 'Family credit payment' : 'Deposit'} of Rs. ${depositAmount.toFixed(2)} registered (Ref: ${dto.reference_number || 'N/A'}, Method: ${dto.payment_method || 'N/A'}) against Voucher #${voucherId}.${discountNote}`,
            });
        }

        await this.flushAuditEvents(creditEvents, changedBy);

        // TAFSD-729: a held student's voucher is issued once their dues are clear.
        if (createdDepositId) {
            this.duesEvents?.emit({
                studentId: voucher.student_id,
                source: payFromCredit ? 'FAMILY_CREDIT' : 'DEPOSIT',
                depositId: createdDepositId,
                actor: changedBy,
            });
        }

        // 3. FINAL FULL FETCH
        return { voucher: await this.findOne(voucherId), depositId: createdDepositId ?? null };
    }

    /** TAFSD-421: one ledger row, with its audit event sent after the transaction commits. */
    private async writeFamilyCreditEntryInTx(
        tx: Prisma.TransactionClient,
        events: VoucherAuditEvent[],
        entry: {
            familyId: number;
            amount: Prisma.Decimal;
            kind: FamilyCreditKind;
            studentId: number | null;
            voucherId: number | null;
            depositId: number;
            changedBy: string;
            notes: string;
        },
    ) {
        await tx.family_credit_ledger.create({
            data: {
                family_id: entry.familyId,
                amount: entry.amount,
                kind: entry.kind,
                student_id: entry.studentId,
                voucher_id: entry.voucherId,
                deposit_id: entry.depositId,
                notes: entry.notes,
                created_by: String(entry.changedBy).slice(0, 100),
            },
        });
        events.push({
            entity_type: 'FAMILY_CREDIT',
            entity_id: String(entry.familyId),
            action: 'CREATED',
            field: entry.kind,
            new_value: entry.amount.toFixed(2),
            student_id: entry.studentId,
            note: `${entry.notes} (${rs(entry.amount)}, deposit #${entry.depositId})`,
        });
    }

    /**
     * TAFSD-421: undo a deposit's credit entries with opposite rows, just before
     * the deposit is deleted. Refused if the credit has already been spent, which
     * rolls back the whole reversal.
     */
    private async reverseFamilyCreditForDepositInTx(
        tx: Prisma.TransactionClient,
        depositId: number,
        changedBy: string,
        events: VoucherAuditEvent[],
    ) {
        const rows = await tx.family_credit_ledger.findMany({ where: { deposit_id: depositId } });
        if (rows.length === 0) return;
        const balance = await lockFamilyCreditBalance(tx, rows[0].family_id);
        const entry = creditReversalEntry(sumLedger(rows), balance);
        if (!entry) return;
        await this.writeFamilyCreditEntryInTx(tx, events, {
            familyId: rows[0].family_id,
            amount: entry.amount,
            kind: entry.kind,
            studentId: rows[0].student_id,
            voucherId: rows[0].voucher_id,
            depositId,
            changedBy,
            notes: `Deposit #${depositId} reversed.`,
        });
    }

    /** TAFSD-421: deposit screen. Whether this voucher's family can hold credit, and how much it has. */
    async getFamilyCreditForVoucher(voucherId: number, user?: IJwtStaffPayload) {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            include: { students: { select: { family_id: true } } },
        });
        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher with ID ${voucherId} not found`);
        }
        const familyId = voucher.students?.family_id ?? null;
        if (familyId == null) return { family_id: null, can_hold_credit: false, balance: 0 };
        const agg = await this.prisma.family_credit_ledger.aggregate({
            where: { family_id: familyId },
            _sum: { amount: true },
        });
        return { family_id: familyId, can_hold_credit: true, balance: Number(agg._sum.amount ?? 0) };
    }

    /** TAFSD-421: family and student screens. Visible if the caller can see any student in the family. */
    async getFamilyCreditLedger(familyId: number, user?: IJwtStaffPayload) {
        const students = await this.prisma.students.findMany({
            where: { family_id: familyId, deleted_at: null },
            select: {
                cc: true, full_name: true, campus_id: true, class_id: true, section_id: true,
                classes: { select: { segment_id: true } },
            },
        });
        const visible = !user || students.some((s) => this.scope.canSeeStudent(user, {
            campus_id: s.campus_id,
            class_id: s.class_id,
            section_id: s.section_id,
            segment_id: s.classes?.segment_id ?? null,
        }));
        if (!visible) throw new NotFoundException(`Family ${familyId} not found`);

        const [rows, agg] = await Promise.all([
            this.prisma.family_credit_ledger.findMany({
                where: { family_id: familyId },
                orderBy: { id: 'desc' },
                take: 200,
            }),
            this.prisma.family_credit_ledger.aggregate({
                where: { family_id: familyId },
                _sum: { amount: true },
            }),
        ]);
        const names = new Map(students.map((s) => [s.cc, s.full_name]));
        return {
            family_id: familyId,
            balance: Number(agg._sum.amount ?? 0),
            entries: rows.map((r) => ({
                id: r.id,
                amount: Number(r.amount),
                kind: r.kind,
                student_id: r.student_id,
                student_name: r.student_id != null ? names.get(r.student_id) ?? null : null,
                voucher_id: r.voucher_id,
                deposit_id: r.deposit_id,
                notes: r.notes,
                created_by: r.created_by,
                created_at: r.created_at,
            })),
        };
    }

    /**
     * Applies a voucher's still-available discount capacity to close the
     * balance on whichever of `eligibleHeadIds` (voucher_heads ids) still has
     * a positive balance — normally because cash was distributed to it up to
     * the *net-of-discount* amount, leaving a gap exactly the size of the
     * discount. A discount head's own `voucher_heads.balance` is hardcoded to
     * 0 at creation (see `create()`) and can never itself receive a cash
     * distribution, so this is the only place a discount actually gets
     * "spent" against what a family owes.
     *
     * `student_fees.amount` on a discount row is stored POSITIVE (the
     * discount's size) — see StudentFeesService.createDiscount. The sign
     * flip only ever happens on `voucher_heads.net_amount` at voucher
     * creation; this method works directly with that positive capacity.
     *
     * `eligibleHeadIds`: the specific voucher_heads ids this deposit touched,
     * or `'ALL'` for automated flows (Meezan) with no interactive "which
     * heads did staff pick" concept. Restricting to touched heads for manual
     * deposits keeps this from ever reaching into a head the depositor
     * didn't intend to pay this cycle — EXCEPT when the remaining discount can
     * close every short head: then the deposit has paid the voucher's net
     * total, and every short head is closed regardless of which got cash. A
     * discount larger than one head leaves a head with no cash at all (see
     * the settlesVoucher comment below).
     *
     * Candidate heads are closed in `id` ascending order — a plain,
     * deterministic tie-break. When the deposit settles the voucher every
     * short head is closed, so ordering doesn't matter; otherwise it only
     * decides which of several touched, short heads a partial discount
     * reaches first, where there is no domain-defined "correct" order anyway.
     *
     * Returns the total amount actually applied (0 if there's no discount on
     * this voucher, or no capacity left).
     */
    /**
     * TAFSD-581: refuse a deposit whose cash pays every head in full while the
     * voucher's discount is left unused. See discountLeftUnusedByCash. Runs
     * after applyDiscountCreditInTx inside recordDeposit's transaction, so a
     * refusal rolls the whole deposit back. Forfeiting a discount is done by
     * removing the discount row, not by collecting over it.
     */
    private async assertDiscountNotPaidInCashInTx(
        tx: Prisma.TransactionClient,
        voucherId: number,
        cashToHeads: Prisma.Decimal,
    ): Promise<void> {
        const heads = await tx.voucher_heads.findMany({
            where: { voucher_id: voucherId },
            include: { student_fees: true },
        });
        const discountCapacity = heads
            .filter((h) => h.student_fees?.is_discount)
            .reduce((sum, h) => sum.add(new Prisma.Decimal(h.student_fees!.amount ?? 0)), new Prisma.Decimal(0));
        if (discountCapacity.lte(0)) return;

        const consumedAgg = await tx.deposit_allocations.aggregate({
            where: { voucher_id: voucherId, type: 'DISCOUNT' },
            _sum: { amount: true },
        });
        const headsStillShort = heads
            .filter((h) => !h.student_fees?.is_discount && h.waived !== true && h.student_fees?.status !== 'WAIVED')
            .reduce((sum, h) => sum.add(Prisma.Decimal.max(new Prisma.Decimal(h.balance ?? 0), 0)), new Prisma.Decimal(0));

        const over = discountLeftUnusedByCash({
            discountCapacity,
            discountConsumed: new Prisma.Decimal(consumedAgg._sum.amount ?? 0),
            headsStillShort,
            cashToHeads,
        });
        if (over.gt(0)) {
            const rs = (d: Prisma.Decimal) => `Rs. ${Number(d.toFixed(0)).toLocaleString('en-US')}`;
            throw new BadRequestException(
                `Voucher #${voucherId} carries a discount of ${rs(discountCapacity)}, and this deposit pays every fee head ` +
                `in full, so ${rs(over)} of the discount would go unused and be recorded as cash. ` +
                `Enter ${rs(over)} less on the fee heads. If the discount no longer applies, remove it before recording the full amount.`,
            );
        }
    }

    /** Public — MeezanService's bank auto-reconciliation flow also uses this. */
    async applyDiscountCreditInTx(
        tx: Prisma.TransactionClient,
        voucherId: number,
        eligibleHeadIds: number[] | 'ALL',
        depositId: number,
    ): Promise<Prisma.Decimal> {
        const heads = await tx.voucher_heads.findMany({
            where: { voucher_id: voucherId },
            include: { student_fees: true },
        });

        const discountFees = heads
            .filter((h) => h.student_fees?.is_discount)
            .map((h) => h.student_fees!)
            .sort((a, b) => a.id - b.id);
        if (discountFees.length === 0) return new Prisma.Decimal(0);

        const totalCapacity = discountFees.reduce(
            (sum, f) => sum.add(new Prisma.Decimal(f.amount ?? 0)),
            new Prisma.Decimal(0),
        );

        const consumedAgg = await tx.deposit_allocations.aggregate({
            where: { voucher_id: voucherId, type: 'DISCOUNT' },
            _sum: { amount: true },
        });
        let remainingPool = Prisma.Decimal.max(
            totalCapacity.sub(new Prisma.Decimal(consumedAgg._sum.amount ?? 0)),
            new Prisma.Decimal(0),
        );
        if (remainingPool.lte(0)) return new Prisma.Decimal(0);

        const shortHeads = heads
            .filter((h) => !h.student_fees?.is_discount)
            .filter((h) => new Prisma.Decimal(h.balance ?? 0).gt(0));
        const totalShort = shortHeads.reduce(
            (sum, h) => sum.add(new Prisma.Decimal(h.balance ?? 0)),
            new Prisma.Decimal(0),
        );
        // If what's left of the discount can close EVERY short head, this deposit
        // has paid the voucher's net total — spend the discount on all of them,
        // not just the heads the deposit touched. Auto-fill fills heads in order
        // with the net amount, so a discount bigger than one head leaves a head
        // with no cash at all; it never reaches eligibleHeadIds and used to stay
        // unpaid, stranding a fully-paid voucher at PARTIALLY_PAID (voucher
        // #10691). A genuine partial payment can't satisfy this, so the
        // touched-heads restriction still guards it.
        const settlesVoucher = totalShort.lte(remainingPool);
        const candidateHeads = shortHeads
            .filter((h) => eligibleHeadIds === 'ALL' || settlesVoucher || eligibleHeadIds.includes(h.id))
            .sort((a, b) => a.id - b.id);

        let totalApplied = new Prisma.Decimal(0);
        for (const head of candidateHeads) {
            if (remainingPool.lte(0)) break;
            const fee = head.student_fees!;
            const headBalance = new Prisma.Decimal(head.balance ?? 0);
            const toApply = Prisma.Decimal.min(remainingPool, headBalance);
            if (toApply.lte(0)) continue;

            const newDeposited = new Prisma.Decimal(head.amount_deposited ?? 0).add(toApply);
            const newBalance = Prisma.Decimal.max(
                new Prisma.Decimal(head.net_amount ?? 0).sub(newDeposited),
                new Prisma.Decimal(0),
            );
            await tx.voucher_heads.update({
                where: { id: head.id },
                data: { amount_deposited: newDeposited, balance: newBalance },
            });

            const totalPaid = new Prisma.Decimal(fee.amount_paid ?? 0).add(toApply);
            const canonicalAmount = new Prisma.Decimal(fee.amount ?? 0);
            const nextStatus = totalPaid.gte(canonicalAmount)
                ? 'PAID'
                : totalPaid.gt(0)
                    ? 'PARTIALLY_PAID'
                    : 'ISSUED';
            await tx.student_fees.update({
                where: { id: fee.id },
                data: { amount_paid: totalPaid, status: nextStatus as any },
            });

            await tx.deposit_allocations.create({
                data: {
                    deposit_id: depositId,
                    voucher_id: voucherId,
                    student_fee_id: fee.id,
                    amount: toApply,
                    type: 'DISCOUNT',
                },
            });

            totalApplied = totalApplied.add(toApply);
            remainingPool = remainingPool.sub(toApply);
        }

        if (totalApplied.gt(0)) {
            await this.syncDiscountHeadsAmountPaidInTx(tx, voucherId);
        }

        return totalApplied;
    }

    /**
     * Keeps a discount head's own `amount_paid` in sync with how much of it
     * has actually been consumed. No `deposit_allocations` row ever points at
     * a discount head's own id (a 'DISCOUNT' allocation's `student_fee_id` is
     * the *target* head it closed — see applyDiscountCreditInTx), so nothing
     * else derives this. Purely a bookkeeping/display value: it feeds
     * normalizeVoucher's "how much of this discount is still available"
     * check and lets a discount head visibly show as consumed. Recomputed
     * from source (never incremented) so a deposit reversal that removes
     * 'DISCOUNT' allocations correctly brings this back down too.
     */
    private async syncDiscountHeadsAmountPaidInTx(
        tx: Prisma.TransactionClient,
        voucherId: number,
    ): Promise<void> {
        const heads = await tx.voucher_heads.findMany({
            where: { voucher_id: voucherId },
            include: { student_fees: true },
        });
        const discountFees = heads
            .filter((h) => h.student_fees?.is_discount)
            .map((h) => h.student_fees!)
            .sort((a, b) => a.id - b.id);
        if (discountFees.length === 0) return;

        const consumedAgg = await tx.deposit_allocations.aggregate({
            where: { voucher_id: voucherId, type: 'DISCOUNT' },
            _sum: { amount: true },
        });
        let remaining = new Prisma.Decimal(consumedAgg._sum.amount ?? 0);

        for (const fee of discountFees) {
            const capacity = new Prisma.Decimal(fee.amount ?? 0);
            const applied = Prisma.Decimal.min(remaining, capacity);
            remaining = remaining.sub(applied);
            await tx.student_fees.update({
                where: { id: fee.id },
                data: { amount_paid: applied },
            });
        }
    }

    /**
     * Deposits must be reversed most-recent-first — reversing an older deposit
     * while a newer one still stands on the same student risks the kind of
     * split-family corruption fixed in clearDeposit's multi-deposit case (see
     * the "STEP 2" comment in _destroyVoucherInTx and the split-reversal audit).
     * Throws if `depositId` isn't the student's latest deposit.
     */
    /**
     * TAFSD-729: a deposit that cleared a held student's dues released their
     * voucher from a Run. It cannot be reversed while that voucher stands:
     * delete the voucher first (newest first, as everywhere else).
     */
    private async assertDepositReleasedNoRunVoucher(depositId: number) {
        const rows = await this.prisma.voucher_run_students.findMany({
            where: { cleared_by_deposit_id: depositId, status: { in: ['ISSUING', 'LATE_ISSUED'] } },
            select: { status: true, voucher_id: true, late_job_id: true },
        });
        if (rows.length === 0) return;
        if (rows.some((r) => r.status === 'ISSUING')) {
            throw new BadRequestException(
                'This payment cleared a held student\'s dues and their voucher is being issued now. Try again in a minute, then delete that voucher before reversing.',
            );
        }
        const voucherIds = [...new Set(rows.map((r) => r.voucher_id).filter((id): id is number => id != null))];
        const live = voucherIds.length
            ? await this.prisma.vouchers.findMany({
                where: { id: { in: voucherIds }, status: { not: 'VOID' } },
                select: { id: true, voucher_number: true },
            })
            : [];
        if (live.length > 0) {
            throw new BadRequestException(
                `This payment cleared a held student's dues and released voucher ${live.map((v) => `#${v.id}`).join(', ')} from a voucher Run. ` +
                'Delete that voucher first, then reverse this payment.',
            );
        }
    }

    /** TAFSD-729: after a reversal, the student it had released is held again. */
    private async reholdRunStudentsForDeposit(depositId: number) {
        try {
            await this.prisma.voucher_run_students.updateMany({
                where: { cleared_by_deposit_id: depositId },
                data: {
                    status: 'HELD',
                    voucher_id: null,
                    late_job_id: null,
                    cleared_at: null,
                    cleared_by_deposit_id: null,
                    cleared_source: null,
                    issue_attempts: 0,
                    note: `Payment (deposit #${depositId}) was reversed; held again.`,
                },
            });
        } catch (err) {
            this.logger.error(`Could not put Run students back on hold after reversing deposit #${depositId}: ${(err as Error).message}`);
        }
    }

    private async assertDepositIsLatest(studentId: number, depositId: number) {
        const latest = await this.prisma.deposits.findFirst({
            where: { student_id: studentId },
            orderBy: [{ deposit_date: 'desc' }, { id: 'desc' }],
            select: { id: true },
        });
        if (latest && latest.id !== depositId) {
            throw new BadRequestException(
                'Only the most recent deposit can be reversed. Reverse newer deposits first, in descending order.',
            );
        }
    }

    /**
     * A deposit that paid part of a voucher which was later waived cannot be
     * reversed while the waiver stands: reversing recomputes those heads'
     * statuses from the remaining payments and would silently un-waive them.
     * Un-waive first, then reverse — the same order the write-offs happened in.
     */
    private async assertDepositNotOnWaivedVoucher(depositId: number) {
        const waived = await this.prisma.deposit_allocations.findFirst({
            where: { deposit_id: depositId, vouchers: { status: 'WAIVED' } },
            select: { voucher_id: true },
        });
        if (waived) {
            throw new BadRequestException(
                `This deposit paid part of voucher #${waived.voucher_id}, which has since been waived. ` +
                'Un-waive that voucher before reversing the deposit.',
            );
        }
    }

    /**
     * Delete a deposit entirely (all the vouchers/fees/surcharges it touched,
     * not just one). Recomputes — never blindly zeroes — every affected
     * student_fees.amount_paid, voucher_arrear_surcharges.amount_paid, and
     * voucher_heads row from whatever deposit_allocations remain after this
     * deposit is gone, exactly like clearDeposit does for the single-voucher
     * case. This matters because a fee/surcharge/voucher can receive more
     * than one deposit over its life (e.g. two partial payments, or a manual
     * payment followed by a Meezan settlement) — zeroing instead of
     * recomputing would erase a different deposit's legitimate payment.
     */
    async reverseDeposit(depositId: number, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const deposit = await this.prisma.deposits.findUnique({
            where: { id: depositId },
            include: {
                deposit_allocations: true,
                // A deposit carries no campus/class/section of its own — scope
                // it by the student it was recorded against instead, same
                // fields+shape assertFeeHeadsVisible uses for student_fees.
                students: { select: { campus_id: true, class_id: true, section_id: true, classes: { select: { segment_id: true } } } },
            },
        });

        if (!deposit || (user && !this.scope.canSeeStudent(user, {
            campus_id: deposit.students.campus_id,
            class_id: deposit.students.class_id,
            section_id: deposit.students.section_id,
            segment_id: deposit.students.classes?.segment_id ?? null,
        }))) {
            throw new NotFoundException(`Deposit ${depositId} not found`);
        }

        await this.assertDepositIsLatest(deposit.student_id, depositId);
        await this.assertDepositNotOnWaivedVoucher(depositId);
        await this.assertDepositReleasedNoRunVoucher(depositId);

        const creditEvents: VoucherAuditEvent[] = [];

        await this.prisma.$transaction(async (tx) => {
            const allocations = deposit.deposit_allocations;

            const studentFeeIds = [...new Set(
                allocations.filter(a => a.student_fee_id).map(a => a.student_fee_id!)
            )];
            const surchargeIds = [...new Set(
                allocations.filter(a => a.surcharge_id).map(a => a.surcharge_id!)
            )];
            const voucherIds = [...new Set(
                allocations.filter(a => a.voucher_id).map(a => a.voucher_id!)
            )];

            // Delete the deposit first — cascades to its own deposit_allocations,
            // so every "remaining" aggregate below only sees other deposits' rows.
            await this.reverseFamilyCreditForDepositInTx(tx, depositId, changedBy, creditEvents);
            await tx.deposits.delete({ where: { id: depositId } });

            // Recompute amount_paid for every affected student_fee from what's left.
            for (const sfId of studentFeeIds) {
                const remaining = await tx.deposit_allocations.aggregate({
                    where: { student_fee_id: sfId },
                    _sum: { amount: true },
                });
                const paid = new Prisma.Decimal(remaining._sum.amount ?? 0);
                const fee = await tx.student_fees.findUnique({ where: { id: sfId } });
                if (!fee) continue;
                const canon = new Prisma.Decimal(fee.amount ?? fee.amount_before_discount ?? 0);
                const status = canon.gt(0) && paid.gte(canon) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'ISSUED';
                await tx.student_fees.update({
                    where: { id: sfId },
                    data: { amount_paid: paid, status: status as any },
                });
            }

            // Recompute amount_paid for every affected surcharge from what's left.
            for (const sId of surchargeIds) {
                const remaining = await tx.deposit_allocations.aggregate({
                    where: { surcharge_id: sId },
                    _sum: { amount: true },
                });
                await tx.voucher_arrear_surcharges.update({
                    where: { id: sId },
                    data: { amount_paid: new Prisma.Decimal(remaining._sum.amount ?? 0) },
                });
            }

            // Recompute each affected voucher's heads, late fee, and status from
            // what's left — the same derivation recordDeposit/clearDeposit use.
            for (const vId of voucherIds) {
                const headTotals = await tx.deposit_allocations.groupBy({
                    by: ['student_fee_id'],
                    where: { voucher_id: vId, student_fee_id: { not: null } },
                    _sum: { amount: true },
                });
                const headMap = new Map(
                    headTotals.map(r => [r.student_fee_id, new Prisma.Decimal(r._sum.amount ?? 0)]),
                );
                const heads = await tx.voucher_heads.findMany({ where: { voucher_id: vId } });
                for (const head of heads) {
                    const deposited = headMap.get(head.student_fee_id) ?? new Prisma.Decimal(0);
                    const balance = Prisma.Decimal.max(
                        new Prisma.Decimal(head.net_amount as any ?? 0).sub(deposited),
                        new Prisma.Decimal(0),
                    );
                    await tx.voucher_heads.update({
                        where: { id: head.id },
                        data: { amount_deposited: deposited, balance },
                    });
                }

                // A reversed deposit may have included a 'DISCOUNT' allocation (the
                // cascade delete on `deposits` already removed it) — bring the
                // discount head's own amount_paid back down to match.
                await this.syncDiscountHeadsAmountPaidInTx(tx, vId);

                const remLate = await tx.deposit_allocations.aggregate({
                    where: { voucher_id: vId, type: 'LATE_FEE' },
                    _sum: { amount: true },
                });
                const lateFeeDeposited = new Prisma.Decimal(remLate._sum.amount ?? 0);

                const refreshed = await tx.vouchers.findUnique({
                    where: { id: vId },
                    include: { voucher_heads: true },
                });
                if (!refreshed) continue;

                const remainingHeads = refreshed.voucher_heads.reduce(
                    (sum, h) => sum.add(new Prisma.Decimal(h.balance as any ?? 0)),
                    new Prisma.Decimal(0),
                );
                const allMainHeadsPaid = remainingHeads.lte(0);
                const anyHeadDeposited = refreshed.voucher_heads.some((h) =>
                    new Prisma.Decimal(h.amount_deposited as any ?? 0).gt(0),
                );

                const surcharges = await (tx as any).voucher_arrear_surcharges.findMany({
                    where: { voucher_id: vId, waived: false },
                });
                const surchargeRem = surcharges.reduce(
                    (sum: Prisma.Decimal, s: any) =>
                        sum.add(new Prisma.Decimal(s.amount).sub(new Prisma.Decimal(s.amount_paid ?? 0))),
                    new Prisma.Decimal(0),
                );
                const anySurchargeDep = surcharges.some((s: any) =>
                    new Prisma.Decimal(s.amount_paid ?? 0).gt(0),
                );
                const allSurchargesPaid = surchargeRem.lte(0);

                const hasAnyDeposit = anyHeadDeposited || lateFeeDeposited.gt(0) || anySurchargeDep;

                const today = pktToday();
                const dueDate = dateOnly(refreshed.due_date);
                const isOverdue = today > dueDate;

                let nextStatus: string;
                if (allMainHeadsPaid && allSurchargesPaid) {
                    nextStatus = 'PAID';
                } else if (hasAnyDeposit) {
                    nextStatus = 'PARTIALLY_PAID';
                } else {
                    nextStatus = unpaidVoucherStatus(refreshed.due_date, refreshed.validity_date);
                }

                await tx.vouchers.update({
                    where: { id: vId },
                    data: {
                        status: nextStatus,
                        late_fee_deposited: lateFeeDeposited,
                        pdf_url: null,
                        // Same rule as clearDeposit: reversing the payment unfreezes
                        // the paid receipt so a later re-payment of a different
                        // amount can't resurface the old one. `refreshed` was read
                        // before this write, so its status is the pre-reversal one.
                        ...(refreshed.status === 'PAID' && nextStatus !== 'PAID'
                            ? { paid_pdf_url: null, paid_pdf_filename: null, paid_pdf_generated_at: null }
                            : {}),
                    } as any,
                });
            }
        }, { timeout: 15000 });

        await this.flushAuditEvents(creditEvents, changedBy);

        await this.auditLogs.log({
            entity_type: 'DEPOSIT',
            entity_id: String(depositId),
            action: 'DELETED',
            changed_by: changedBy,
            student_id: deposit.student_id,
            note: `Deposit of Rs. ${new Prisma.Decimal(deposit.total_amount).toFixed(2)} reversed/deleted (Ref: ${deposit.reference_number || 'N/A'}).`,
        });
        await this.reholdRunStudentsForDeposit(depositId);

        return { reversed: true, deposit_id: depositId };
    }

    async clearDeposit(voucherId: number, depositId: number, changedBy: string = 'system', user?: IJwtStaffPayload) {
        return (await this.clearDepositWithOutcome(voucherId, depositId, changedBy, user)).voucher;
    }

    /**
     * clearDeposit(), plus which of its three things happened (TAFSD-618), so
     * the reversal message says what really became of the voucher:
     *  - SPLIT_UNDONE: a clean split was reversed. The original voucher is live
     *    again with its heads ISSUED and unpaid; both split vouchers are deleted.
     *  - VOUCHER_DELETED: a PAID split voucher (legacy, or one the clean undo
     *    could not handle) was deleted and its heads reset to NOT_ISSUED.
     *  - RECALCULATED: the voucher stays, recomputed from the payments left.
     */
    async clearDepositWithOutcome(
        voucherId: number,
        depositId: number,
        changedBy: string = 'system',
        user?: IJwtStaffPayload,
    ): Promise<{ voucher: any; outcome: 'SPLIT_UNDONE' | 'VOUCHER_DELETED' | 'RECALCULATED' }> {
        // Fetch with full include so the PAID path can run the deletion logic.
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            include: { voucher_heads: { include: { student_fees: true } } },
        });

        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher with ID ${voucherId} not found`);
        }

        const deposit = await this.prisma.deposits.findUnique({
            where: { id: depositId },
        });

        if (!deposit) {
            throw new NotFoundException(`Deposit ${depositId} not found`);
        }

        await this.assertDepositIsLatest(deposit.student_id, depositId);
        await this.assertDepositNotOnWaivedVoucher(depositId);
        await this.assertDepositReleasedNoRunVoucher(depositId);

        const isPaidVoucher = voucher.status === 'PAID';

        // Is this voucher a product of splitPartiallyPaid? Splits produced after migration
        // 20260614000000 carry the split_parent_id marker. Legacy splits (pre-marker) are
        // detected via the PARTIAL/BALANCE PAYMENT OF description_prefix on their heads.
        // Modern vouchers issued by create() or bulk may carry rolled-over balance heads
        // (with description_prefix set) from earlier splits, but they were not produced by
        // a split (split_parent_id is null) and must take the recompute branch.
        const SPLIT_PARENT_ID_MIGRATION_DATE = new Date('2026-06-14T00:00:00.000Z');
        const voucherCreatedAt = (voucher as any).generated_at
            ? new Date((voucher as any).generated_at)
            : (voucher.issue_date ? new Date(voucher.issue_date) : null);
        const isPreMigration = voucherCreatedAt != null && voucherCreatedAt < SPLIT_PARENT_ID_MIGRATION_DATE;

        const isSplitVoucher =
            (voucher as any).split_parent_id != null ||
            (isPreMigration &&
                voucher.voucher_heads.some((h) => {
                    const p = (h.student_fees?.description_prefix ?? '') as string;
                    return p.startsWith('PARTIAL PAYMENT OF') || p.startsWith('BALANCE PAYMENT OF');
                }));

        let fullUndoHandled = false;
        let voucherDestroyed = false;
        // Side-effect audit events (voucher deleted, heads reset, predecessors
        // reactivated, split reversed) collected in-tx and flushed after commit.
        const auditEvents: VoucherAuditEvent[] = [];

        await this.prisma.$transaction(async (tx) => {
            // ── Step 0: Full split-undo. If this voucher is a marked split child and the
            //    situation is the clean single-level / single-deposit case, reverse the split
            //    entirely — reactivate the original (VOID) voucher with its fees ISSUED + unpaid
            //    and delete both split children. Otherwise fall through to the existing flow.
            if ((voucher as any).split_parent_id != null) {
                const handled = await this._reverseSplitFamilyInTx(voucher as any, depositId, tx, auditEvents, changedBy);
                if (handled) {
                    fullUndoHandled = true;
                    return;
                }
            }

            // ── Step 1: Capture affected fee IDs, then delete the allocations.
            const allocations = await tx.deposit_allocations.findMany({
                where: { deposit_id: depositId, voucher_id: voucherId },
            });
            const affectedFeeIds = [...new Set(
                allocations.map(a => a.student_fee_id).filter((id): id is number => id != null)
            )];
            const affectedSurchargeIds = [...new Set(
                allocations.map(a => a.surcharge_id).filter((id): id is number => id != null)
            )];

            await tx.deposit_allocations.deleteMany({
                where: { deposit_id: depositId, voucher_id: voucherId },
            });

            // Sync the discount head's own amount_paid now, before branching below —
            // whichever branch runs (destroy or recompute), the voucher/heads still
            // exist at this point, and this deposit's 'DISCOUNT' allocation (if any)
            // is already gone.
            await this.syncDiscountHeadsAmountPaidInTx(tx, voucherId);

            // ── Step 2: Delete the deposit record if it is now fully orphaned.
            const remainingOnDeposit = await tx.deposit_allocations.count({
                where: { deposit_id: depositId },
            });
            if (remainingOnDeposit === 0) {
                await this.reverseFamilyCreditForDepositInTx(tx, depositId, changedBy, auditEvents);
                await tx.deposits.delete({ where: { id: depositId } });
            }

            // ── Does any OTHER deposit still fund this voucher after Step 1's delete?
            //    If so, we must NOT destroy the voucher — a second deposit's payment still
            //    lives on it. This is the multi-deposit-split case: the clean full-undo in
            //    Step 0 correctly bailed (an independent deposit exists), but the old
            //    unconditional _destroyVoucherInTx below would then hard-delete this PAID
            //    split child, orphan the surviving deposit's allocation, and leave the VOID
            //    original + balance sibling dangling. Route to the recompute branch instead,
            //    which steps the voucher back (PAID → PARTIALLY_PAID) and leaves the split
            //    intact. The last deposit's removal is handled by Step 0's full-undo.
            const remainingOnVoucher = await tx.deposit_allocations.count({
                where: { voucher_id: voucherId },
            });

            if (isPaidVoucher && isSplitVoucher && remainingOnVoucher === 0) {
                // ── PAID + SPLIT, last payment removed: delete the voucher entirely and reset
                // all heads to NOT_ISSUED. Same logic as remove() — split artifacts are cleaned
                // up, superseded VOID vouchers are reactivated, and the voucher row is
                // hard-deleted. Reached for legacy splits (no split_parent_id, so Step 0 never
                // runs) and for marker splits whose full-undo bailed for a non-independent-deposit
                // reason (multi-level / re-split / unexpected shape).
                await this._destroyVoucherInTx(voucherId, voucher as any, tx, true, auditEvents);
                await this._settleFeesAfterReversalInTx(tx, affectedFeeIds);
                voucherDestroyed = true;
            } else {
                // ── PAID (non-split) / PARTIALLY_PAID / UNPAID path: recalculate from the
                // remaining allocations and re-derive the voucher status (the exact inverse of
                // recordDeposit), preserving all original dates. Removing one of several deposits
                // steps the voucher back PAID → PARTIALLY_PAID → UNPAID/OVERDUE according to what
                // payment still remains; the voucher row and its dates are preserved (NOT deleted).

                // Recalculate student_fees.amount_paid from whatever allocations remain.
                if (affectedFeeIds.length > 0) {
                    const remainingByFee = await tx.deposit_allocations.groupBy({
                        by: ['student_fee_id'],
                        where: { student_fee_id: { in: affectedFeeIds } },
                        _sum: { amount: true },
                    });
                    const remainingMap = new Map(
                        remainingByFee.map(r => [r.student_fee_id, new Prisma.Decimal(r._sum.amount ?? 0)])
                    );

                    const fees = await tx.student_fees.findMany({
                        where: { id: { in: affectedFeeIds } },
                    });

                    for (const fee of fees) {
                        const paid = remainingMap.get(fee.id) ?? new Prisma.Decimal(0);
                        const canon = new Prisma.Decimal(fee.amount ?? 0);
                        const status = paid.gte(canon) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'ISSUED';
                        await tx.student_fees.update({
                            where: { id: fee.id },
                            data: { amount_paid: paid, status: status as any },
                        });
                    }
                }

                // Recalculate voucher_heads from remaining allocations for this voucher.
                const headTotals = await tx.deposit_allocations.groupBy({
                    by: ['student_fee_id'],
                    where: { voucher_id: voucherId, student_fee_id: { not: null } },
                    _sum: { amount: true },
                });
                const headMap = new Map(
                    headTotals.map(r => [r.student_fee_id, new Prisma.Decimal(r._sum.amount ?? 0)])
                );
                const allHeads = await tx.voucher_heads.findMany({
                    where: { voucher_id: voucherId },
                    select: { id: true, student_fee_id: true, net_amount: true },
                });
                for (const head of allHeads) {
                    const deposited = headMap.get(head.student_fee_id) ?? new Prisma.Decimal(0);
                    const balance = Prisma.Decimal.max(
                        new Prisma.Decimal(head.net_amount as any ?? 0).sub(deposited),
                        new Prisma.Decimal(0),
                    );
                    await tx.voucher_heads.update({
                        where: { id: head.id },
                        data: { amount_deposited: deposited, balance },
                    });
                }

                // ── Recompute late_fee_deposited from the LATE_FEE allocations that REMAIN
                //    on this voucher. recordDeposit writes one LATE_FEE allocation per deposit
                //    recording exactly the late fee it filled, and Step 1 already deleted the
                //    reversed deposit's row — so this reverses precisely that deposit's late fee.
                const remLate = await tx.deposit_allocations.aggregate({
                    where: { voucher_id: voucherId, type: 'LATE_FEE' },
                    _sum: { amount: true },
                });
                const lateFeeDeposited = new Prisma.Decimal(remLate._sum.amount ?? 0);

                // ── Reverse arrear-surcharge amount_paid for every surcharge this deposit
                //    touched, recomputed from whatever allocations still remain against it.
                for (const sid of affectedSurchargeIds) {
                    const remSur = await tx.deposit_allocations.aggregate({
                        where: { surcharge_id: sid },
                        _sum: { amount: true },
                    });
                    await tx.voucher_arrear_surcharges.update({
                        where: { id: sid },
                        data: { amount_paid: new Prisma.Decimal(remSur._sum.amount ?? 0) },
                    });
                }

                // ── Derive the voucher status from what payment actually remains — the exact
                //    inverse of recordDeposit's status logic (PAID → PARTIALLY_PAID → UNPAID/
                //    OVERDUE). Re-fetch heads so the freshly-recalculated balances are read back.
                const refreshed = await tx.vouchers.findUnique({
                    where: { id: voucherId },
                    include: { voucher_heads: true },
                });
                if (!refreshed) {
                    throw new NotFoundException(`Voucher with ID ${voucherId} not found`);
                }

                const remainingHeads = refreshed.voucher_heads.reduce(
                    (sum, h) => sum.add(new Prisma.Decimal(h.balance as any ?? 0)),
                    new Prisma.Decimal(0),
                );
                const allMainHeadsPaid = remainingHeads.lte(0);
                const anyHeadDeposited = refreshed.voucher_heads.some((h) =>
                    new Prisma.Decimal(h.amount_deposited as any ?? 0).gt(0),
                );

                const surcharges = await (tx as any).voucher_arrear_surcharges.findMany({
                    where: { voucher_id: voucherId, waived: false },
                });
                const surchargeRem = surcharges.reduce(
                    (sum: Prisma.Decimal, s: any) =>
                        sum.add(new Prisma.Decimal(s.amount).sub(new Prisma.Decimal(s.amount_paid ?? 0))),
                    new Prisma.Decimal(0),
                );
                const anySurchargeDep = surcharges.some((s: any) =>
                    new Prisma.Decimal(s.amount_paid ?? 0).gt(0),
                );

                const hasAnyDeposit = anyHeadDeposited || lateFeeDeposited.gt(0) || anySurchargeDep;
                const allSurchargesPaid = surchargeRem.lte(0);

                const today = pktToday();
                const dueDate = dateOnly(refreshed.due_date);
                const isOverdue = today > dueDate;

                let nextStatus: string;
                if (allMainHeadsPaid && allSurchargesPaid) {
                    nextStatus = 'PAID';
                } else if (hasAnyDeposit) {
                    nextStatus = 'PARTIALLY_PAID';
                } else {
                    nextStatus = unpaidVoucherStatus(refreshed.due_date, refreshed.validity_date);
                }

                // `refreshed` was read before the status write below, so its status
                // is still the pre-reversal one.
                const wasPaid = refreshed.status === 'PAID';

                await tx.vouchers.update({
                    where: { id: voucherId },
                    data: {
                        status: nextStatus,
                        late_fee_deposited: lateFeeDeposited,
                        pdf_url: null,
                        // A payment reversal is the ONLY thing that unfreezes a paid
                        // receipt. A receipt documenting a payment that no longer
                        // exists must not survive to be re-served if the voucher is
                        // later paid again for a different amount — the next full
                        // payment mints a fresh one. A gr_number change never reaches
                        // here, so the frozen-name guarantee is untouched.
                        // The Spaces object is intentionally left in place, never
                        // deleted (see the orphan note in generateMainColumnReceipt).
                        ...(wasPaid && nextStatus !== 'PAID'
                            ? { paid_pdf_url: null, paid_pdf_filename: null, paid_pdf_generated_at: null }
                            : {}),
                    } as any,
                });
            }
        }, { timeout: 15000 });

        if (deposit) {
            const parentId = await this.auditLogs.log({
                entity_type: 'DEPOSIT',
                entity_id: String(depositId),
                action: 'DELETED',
                changed_by: changedBy,
                student_id: voucher.student_id,
                note: `Deposit of Rs. ${new Prisma.Decimal(deposit.total_amount).toFixed(2)} cleared/reversed (Ref: ${deposit.reference_number || 'N/A'}) against Voucher #${voucherId}.`,
            });

            // Flush voucher-level side effects as children of the deposit clear.
            await this.flushAuditEvents(auditEvents, changedBy, parentId);
        } else {
            await this.flushAuditEvents(auditEvents, changedBy);
        }

        // The PAID + split delete path and the full split-undo both remove this voucher —
        // nothing to fetch back in either case. A split voucher that another deposit still
        // funds took the recompute branch and still exists, so it is fetched back.
        await this.reholdRunStudentsForDeposit(depositId);
        if (fullUndoHandled) return { voucher: null, outcome: 'SPLIT_UNDONE' };
        if (voucherDestroyed) return { voucher: null, outcome: 'VOUCHER_DELETED' };

        return { voucher: await this.findOne(voucherId), outcome: 'RECALCULATED' };
    }

    /**
     * Full split-undo for the clean, common case: a deposit recorded BEFORE a
     * splitPartiallyPaid is being reversed. Reconstructs the original (now VOID)
     * voucher — recreating its heads, taking this deposit's payment back off its fees
     * (any earlier deposit's payment stays, TAFSD-695), and
     * merging any partial-split fee rows back — then deletes both split children.
     *
     * Returns true if it handled the reversal; false if the situation is NOT the
     * clean single-level / single-deposit case, in which case the caller falls
     * back to the existing per-voucher reversal flow (delete + NOT_ISSUED).
     *
     * Deliberately self-contained: it does NOT modify _destroyVoucherInTx or the
     * protected splitPartiallyPaid internals. The tight guard below means anything
     * remotely complex (multi-level splits, children with independent deposits,
     * re-split children) bails safely to the proven existing behavior.
     */
    private async _reverseSplitFamilyInTx(child: any, depositId: number, tx: any, auditEvents?: VoucherAuditEvent[], changedBy: string = 'system'): Promise<boolean> {
        const parentId = child.split_parent_id;
        if (parentId == null) return false;

        // The original voucher must still exist and be VOID (the split's end state).
        const parent = await tx.vouchers.findUnique({
            where: { id: parentId },
            include: { voucher_arrear_surcharges: true },
        });
        if (!parent || parent.status !== 'VOID') return false;

        // Exactly the two direct split children, neither itself re-split or VOID.
        const children = await tx.vouchers.findMany({
            where: { split_parent_id: parentId },
            include: { voucher_heads: { include: { student_fees: true } } },
        });
        // A split that discarded its balance voucher (balance_disposition DO_NOT_ISSUE)
        // leaves ONE child, the paid receipt. TAFSD-613: it used to bail here, so clearing
        // its deposit took the fallback destroy path, which leaves the receipt's older
        // (arrear) heads marked PAID with no money behind them (CC 7542, 25 Nov 2026).
        // The balance side is rebuilt instead, and only when it reconciles exactly to
        // the original voucher's stored total; anything else still bails.
        let rebuiltBalanceSide: Array<{ sf: any; net: Prisma.Decimal }> = [];
        if (children.length === 1) {
            const rebuilt = await this._rebuildDiscardedBalanceSideInTx(tx, parent, children[0]);
            if (!rebuilt) return false;
            rebuiltBalanceSide = rebuilt;
        } else if (children.length !== 2) {
            return false;
        }
        for (const c of children) {
            if (c.status === 'VOID') return false;
            const grandchildren = await tx.vouchers.count({ where: { split_parent_id: c.id } });
            if (grandchildren > 0) return false;
        }

        const childIds = children.map((c: any) => c.id);

        // Every deposit_allocation on the children must belong to the deposit being
        // reversed — otherwise an independent payment exists and a clean undo is impossible.
        // This is also the "last deposit" gate: it only holds when the deposit being
        // reversed is the final payment left across the whole split family.
        const childAllocs = await tx.deposit_allocations.findMany({
            where: { voucher_id: { in: childIds } },
        });
        if (childAllocs.some((a: any) => a.deposit_id !== depositId)) return false;

        // The two children must still form a settled-side + balance-side pair. Identify the
        // settled side by which child the (single, last) remaining deposit funds — NOT by
        // voucher status. Reversing an earlier deposit of a MULTI-deposit split steps the
        // settled child PAID → PARTIALLY_PAID (see clearDeposit's recompute branch), so by
        // the time the final deposit is reversed the settled child is no longer PAID; the old
        // "one PAID + one UNPAID/OVERDUE" shape check wrongly blocked the merge here. The
        // merge below is driven purely by split_pair_id / PARTIAL|BALANCE prefixes and summed
        // head net_amount — not by payment status — so it reconstructs the parent correctly
        // however far the settled child was stepped down. Require exactly one child carrying
        // deposit allocations (the settled side) and one carrying none (the balance side);
        // anything else — e.g. an independent payment on the balance side — bails to the
        // caller's proven fallback.
        const childIdsWithAllocs = new Set(childAllocs.map((a: any) => a.voucher_id));
        if (childIdsWithAllocs.size !== 1) return false;

        // ─────────────────────────────────────────────────────────────────────
        // Guard passed — perform the clean full-undo.
        // ─────────────────────────────────────────────────────────────────────
        // In the one-child case the discarded balance voucher's heads are stood in for by
        // the rebuilt balance side, so every step below treats both shapes alike.
        const allChildHeads = [
            ...children.flatMap((c: any) => c.voucher_heads),
            ...rebuiltBalanceSide.map(({ sf, net }) => ({
                student_fee_id: sf.id,
                net_amount: net,
                discount_amount: new Prisma.Decimal(0),
                discount_label: null,
                student_fees: sf,
            })),
        ];

        // 1. Merge each partial-split PAID fee row back into its BALANCE row, restoring
        //    the original amount and ISSUED status. Single-level only (guarded above).
        const mergedPaidToBalance = new Map<number, number>(); // paidSfId -> balanceSfId
        for (const h of allChildHeads) {
            const sf = h.student_fees;
            if (!sf) continue;
            const prefix = (sf.description_prefix ?? '') as string;
            if (!prefix.startsWith('PARTIAL PAYMENT OF')) continue;
            if (mergedPaidToBalance.has(sf.id)) continue;

            // Prefer the direct split_pair_id pointer (exact, and survives the balance
            // row's fee_date having moved away from sf.fee_date — see
            // use_nearest_future_fee_date in splitPartiallyPaid). Fall back to the
            // legacy fee_date-based match for rows split before this column existed.
            const balanceSf = (sf as any).split_pair_id
                ? await tx.student_fees.findUnique({ where: { id: (sf as any).split_pair_id } })
                : await tx.student_fees.findFirst({
                    where: {
                        student_id: parent.student_id,
                        fee_type_id: sf.fee_type_id,
                        fee_date: sf.fee_date,
                        id: { not: sf.id },
                        description_prefix: { startsWith: 'BALANCE PAYMENT OF' },
                    } as any,
                });
            if (!balanceSf) return false; // unexpected shape — bail (tx rolls back cleanly)

            // Restore balanceSf's prefix correctly for MULTI-LEVEL splits. If OTHER
            // "PARTIAL PAYMENT OF" rows still exist for this fee slot, balanceSf is still
            // the balance row of a higher-level split and must KEEP its "BALANCE PAYMENT OF
            // [base]" prefix. Only when this is the last/only partial being reversed do we
            // restore it to the bare base label (null for normally-named fees). Mirrors the
            // otherPartialCount logic in _destroyVoucherInTx STEP 2. (sf.id is excluded —
            // it's the partial row being merged away in this same pass.)
            const otherPartialCount = await tx.student_fees.count({
                where: {
                    student_id: parent.student_id,
                    fee_type_id: sf.fee_type_id,
                    fee_date: sf.fee_date,
                    id: { not: sf.id },
                    description_prefix: { startsWith: 'PARTIAL PAYMENT OF' },
                } as any,
            });
            const baseLabel = this.stripSplitPrefix(sf.description_prefix);
            const restoredPrefix = otherPartialCount > 0
                ? this.buildSplitPrefixes(baseLabel).prefixBalance
                : (baseLabel || null);
            await tx.student_fees.update({
                where: { id: balanceSf.id },
                data: {
                    status: 'ISSUED',
                    amount: new Prisma.Decimal(balanceSf.amount ?? 0).add(new Prisma.Decimal(sf.amount ?? 0)),
                    amount_before_discount: new Prisma.Decimal(balanceSf.amount_before_discount ?? 0)
                        .add(new Prisma.Decimal(sf.amount_before_discount ?? 0)),
                    amount_paid: new Prisma.Decimal(0),
                    description_prefix: restoredPrefix,
                    // Restore fee_date to the partial (paid) row's fee_date — undoes any
                    // use_nearest_future_fee_date/balance_fee_date shift applied at split time
                    // (see splitPartiallyPaid), so the merged row lands back on its original period.
                    fee_date: sf.fee_date,
                    // issue/due/validity dates are retained from the original row.
                } as any,
            });
            mergedPaidToBalance.set(sf.id, balanceSf.id);

            // The split's creation step re-points ANY other voucher's heads/allocations
            // that referenced the old fee row onto this PARTIAL row (see splitPartiallyPaid,
            // ~line 3038-3048) — e.g. an arrear/surcharge voucher sharing the same fee slot.
            // Reverse that here: re-link anything still pointing at sf.id onto the restored
            // balance row before sf.id is deleted below, otherwise the FK delete fails for
            // any reference outside the two known split children.
            await tx.voucher_heads.updateMany({
                where: { student_fee_id: sf.id },
                data: { student_fee_id: balanceSf.id },
            });
            await tx.deposit_allocations.updateMany({
                where: { student_fee_id: sf.id },
                data: { student_fee_id: balanceSf.id },
            });
        }

        // 2. Collect every other paid fee row; it is re-derived in step 4b from the
        //    allocations that survive, once this deposit's are gone. Only PAID /
        //    PARTIALLY_PAID rows are touched — ISSUED and DISCOUNT rows are left
        //    exactly as they are.
        //    TAFSD-695: this used to set them straight to ISSUED + amount_paid 0, which
        //    also wiped what an EARLIER deposit had paid on the same fee through an older
        //    (now VOID) voucher. CC 7854 lost Rs 9,663 of August MTF that way: Payment
        //    History still showed the deposit, SF and the voucher billed August in full.
        const feesToResettle = new Set<number>(mergedPaidToBalance.values());
        const seen = new Set<number>();
        for (const h of allChildHeads) {
            const sf = h.student_fees;
            if (!sf || mergedPaidToBalance.has(sf.id) || seen.has(sf.id)) continue;
            seen.add(sf.id);
            if (sf.status === 'PAID' || sf.status === 'PARTIALLY_PAID') feesToResettle.add(sf.id);
        }

        // 2b. The rebuilt balance rows were put back to NOT_ISSUED by the split; the
        //     reactivated parent holds them again. (A merged balance row was already set
        //     ISSUED in step 1.)
        const rebuiltIssueIds = rebuiltBalanceSide
            .map(({ sf }) => sf.id)
            .filter((id: number) => ![...mergedPaidToBalance.values()].includes(id));
        if (rebuiltIssueIds.length > 0) {
            await tx.student_fees.updateMany({
                where: { id: { in: rebuiltIssueIds }, status: 'NOT_ISSUED' },
                data: { status: 'ISSUED' } as any,
            });
        }

        // 3. Aggregate the parent's heads: group child heads by their restored fee row,
        //    summing the net (paid-side net + balance-side net = original net).
        const headAgg = new Map<number, { net: Prisma.Decimal; discount: Prisma.Decimal; label: string | null }>();
        for (const h of allChildHeads) {
            if (h.student_fee_id == null) continue;
            const restoredId = mergedPaidToBalance.get(h.student_fee_id) ?? h.student_fee_id;
            const cur = headAgg.get(restoredId) ?? { net: new Prisma.Decimal(0), discount: new Prisma.Decimal(0), label: null };
            cur.net = cur.net.add(new Prisma.Decimal(h.net_amount ?? 0));
            cur.discount = cur.discount.add(new Prisma.Decimal(h.discount_amount ?? 0));
            if (!cur.label && h.discount_label) cur.label = h.discount_label;
            headAgg.set(restoredId, cur);
        }

        // 4. Delete the reversed deposit's child allocations, then the child vouchers
        //    (cascades their heads + surcharge copies), then the merged-away paid fee rows.
        await tx.deposit_allocations.deleteMany({ where: { voucher_id: { in: childIds } } });
        await tx.vouchers.deleteMany({ where: { id: { in: childIds } } });
        if (mergedPaidToBalance.size > 0) {
            await tx.student_fees.deleteMany({ where: { id: { in: [...mergedPaidToBalance.keys()] } } });
        }

        // 4b. Finance rule 7: reversal recomputes, never zeroes. With this deposit's
        //     allocations gone, each fee keeps exactly what other deposits still pay on it
        //     (ISSUED when nothing, PARTIALLY_PAID when some), including the merged
        //     balance rows step 1 set to 0.
        await this._recomputeFeesFromAllocationsInTx(tx, [...feesToResettle]);

        // 5. Recreate the parent's heads from the aggregation (parent had none after the split).
        await tx.voucher_heads.deleteMany({ where: { voucher_id: parent.id } });
        const restoredSfRows = await tx.student_fees.findMany({
            where: { id: { in: [...headAgg.keys()] } },
            select: { id: true, description_prefix: true },
        });
        const sfPrefix = new Map(restoredSfRows.map((r: any) => [r.id, r.description_prefix]));
        await tx.voucher_heads.createMany({
            data: [...headAgg.entries()].map(([sfId, agg]) => ({
                voucher_id: parent.id,
                student_fee_id: sfId,
                discount_amount: agg.discount,
                discount_label: agg.label,
                net_amount: agg.net,
                amount_deposited: new Prisma.Decimal(0),
                balance: agg.net,
                description_prefix: (sfPrefix.get(sfId) ?? null) as any,
            } as any)),
        });

        // 6. Restore the parent's surcharges (undo their payment) and clear the late-fee cache.
        await tx.voucher_arrear_surcharges.updateMany({
            where: { voucher_id: parent.id },
            data: { amount_paid: new Prisma.Decimal(0) },
        });

        // 7. Reactivate the parent voucher: EXPIRED / OVERDUE / UNPAID by its dates (TAFSD-622).
        const reactivatedStatus = unpaidVoucherStatus(parent.due_date, parent.validity_date);
        await tx.vouchers.update({
            where: { id: parent.id },
            data: { status: reactivatedStatus, late_fee_deposited: new Prisma.Decimal(0) } as any,
        });

        // 8. Delete the deposit if it is now fully orphaned.
        const remaining = await tx.deposit_allocations.count({ where: { deposit_id: depositId } });
        if (remaining === 0) {
            await this.reverseFamilyCreditForDepositInTx(tx, depositId, changedBy, auditEvents ?? []);
            await tx.deposits.delete({ where: { id: depositId } });
        }

        this.logger.log(
            `clearDeposit: full split-undo — reactivated voucher #${parent.id}, deleted split children [${childIds.join(', ')}], reversed deposit #${depositId}.`,
        );

        auditEvents?.push({
            entity_type: 'VOUCHER',
            entity_id: String(parent.id),
            action: 'UPDATED',
            field: 'status',
            old_value: 'VOID',
            new_value: reactivatedStatus,
            student_id: parent.student_id,
            note: `Split fully reversed after clearing deposit #${depositId}: original Voucher #${parent.id} (no. ${parent.voucher_number || 'N/A'}) reactivated (status → ${reactivatedStatus}) with this deposit's payment taken back off its fees, and ${childIds.length === 2 ? `its two split children [#${childIds.join(', #')}]` : `its split receipt #${childIds[0]} (the balance had not been issued)`} deleted.`,
        });
        return true;
    }

    /**
     * TAFSD-613. A split with balance_disposition DO_NOT_ISSUE deletes the balance
     * voucher it would have created and puts its rows back to NOT_ISSUED, so nothing
     * records which heads the original voucher held on the unpaid side. To undo such a
     * split the unpaid side is rebuilt from what the split leaves behind:
     *   - the BALANCE row of every PARTIAL row on the paid receipt (split_pair_id), and
     *   - the student's unbilled rows on or before the original's fee date that no
     *     live voucher holds (the fully unpaid heads the split routed to the balance).
     * It is accepted only when the receipt's heads plus these rows add up exactly to
     * the original voucher's stored fee total (total_payable_before_due less its own
     * arrear surcharges and reprint fee). Anything that has moved since the split (a
     * row billed on a newer voucher, a discount on the unpaid side, a head added
     * later) breaks the sum and returns null, and the caller falls back.
     */
    private async _rebuildDiscardedBalanceSideInTx(
        tx: any,
        parent: any,
        child: any,
    ): Promise<Array<{ sf: any; net: Prisma.Decimal }> | null> {
        if (!parent.fee_date) return null;
        const childSfs = (child.voucher_heads as any[]).map((h) => h.student_fees).filter(Boolean);
        const childFeeIds = (child.voucher_heads as any[])
            .map((h) => h.student_fee_id)
            .filter((id: any): id is number => id != null);

        const partialRows = childSfs.filter((sf: any) =>
            ((sf.description_prefix ?? '') as string).startsWith('PARTIAL PAYMENT OF'));
        // A legacy PARTIAL row with no pointer to its balance row can't be paired safely.
        if (partialRows.some((sf: any) => sf.split_pair_id == null)) return null;
        const pairIds: number[] = partialRows.map((sf: any) => sf.split_pair_id);

        const liveHeld = (ids: number[]) =>
            tx.voucher_heads.count({
                where: { student_fee_id: { in: ids }, vouchers: { status: { not: 'VOID' } } },
            });

        const pairRows = pairIds.length
            ? await tx.student_fees.findMany({ where: { id: { in: pairIds } } })
            : [];
        if (pairRows.length !== pairIds.length) return null;
        if (pairRows.some((r: any) => r.status !== 'NOT_ISSUED' || new Prisma.Decimal(r.amount_paid ?? 0).gt(0))) {
            return null;
        }
        if (pairIds.length && (await liveHeld(pairIds)) > 0) return null;

        const loose = await tx.student_fees.findMany({
            where: {
                student_id: parent.student_id,
                status: 'NOT_ISSUED',
                is_discount: false,
                is_arrear_surcharge: false,
                fee_date: { lte: parent.fee_date },
                id: { notIn: [...childFeeIds, ...pairIds] },
                voucher_heads: { none: { vouchers: { status: { not: 'VOID' } } } },
            },
        });
        if (loose.some((r: any) => new Prisma.Decimal(r.amount_paid ?? 0).gt(0))) return null;

        const surcharges = (parent.voucher_arrear_surcharges ?? []) as any[];
        const surchargeTotal = surcharges
            .filter((s) => !s.waived)
            .reduce((sum, s) => sum.add(new Prisma.Decimal(s.amount ?? 0)), new Prisma.Decimal(0));
        const reprint = parent.reprint_fee_charge ? new Prisma.Decimal(parent.reprint_fee_amount ?? 0) : new Prisma.Decimal(0);
        const expectedHeads = new Prisma.Decimal(parent.total_payable_before_due ?? 0).sub(surchargeTotal).sub(reprint);

        const childNet = (child.voucher_heads as any[])
            .reduce((sum, h) => sum.add(new Prisma.Decimal(h.net_amount ?? 0)), new Prisma.Decimal(0));
        const rebuilt = [...pairRows, ...loose].map((sf: any) => ({ sf, net: new Prisma.Decimal(sf.amount ?? 0) }));
        const rebuiltNet = rebuilt.reduce((sum, r) => sum.add(r.net), new Prisma.Decimal(0));

        if (!childNet.add(rebuiltNet).eq(expectedHeads)) {
            this.logger.warn(
                `clearDeposit: split #${parent.id} left no balance voucher and its unpaid side doesn't reconcile ` +
                `(receipt ${childNet} + unbilled ${rebuiltNet} ≠ ${expectedHeads}); not undoing the split.`,
            );
            return null;
        }
        return rebuilt;
    }

    /**
     * TAFSD-613. After clearDeposit destroys a voucher, every fee the deposit paid is
     * re-derived from the allocations that survive (finance rule 7), and one left
     * unpaid with no live voucher holding it goes back to NOT_ISSUED for the next run.
     * _destroyVoucherInTx only resets the voucher's current-period heads, so an older
     * head the deposit paid used to stay PAID with nothing behind it. Fee rows the
     * destroy already removed (merged split halves) are simply not found.
     */
    private async _settleFeesAfterReversalInTx(tx: any, feeIds: number[]): Promise<void> {
        if (feeIds.length === 0) return;
        await this._recomputeFeesFromAllocationsInTx(tx, feeIds);
        const unpaid = await tx.student_fees.findMany({
            where: { id: { in: feeIds }, status: 'ISSUED', is_discount: false },
            select: { id: true },
        });
        if (unpaid.length === 0) return;
        const held = await tx.voucher_heads.findMany({
            where: { student_fee_id: { in: unpaid.map((r: any) => r.id) }, vouchers: { status: { not: 'VOID' } } },
            select: { student_fee_id: true },
        });
        const heldSet = new Set(held.map((h: any) => h.student_fee_id));
        const free = unpaid.map((r: any) => r.id).filter((id: number) => !heldSet.has(id));
        if (free.length > 0) {
            await tx.student_fees.updateMany({
                where: { id: { in: free } },
                data: { status: 'NOT_ISSUED', issue_date: null, due_date: null, validity_date: null } as any,
            });
        }
    }

    /** Resolve the logged-in staff member's full name for the "Generated By" stamp on a voucher PDF. */
    async resolveGeneratedByName(userIdOrUsername?: string): Promise<string | undefined> {
        if (!userIdOrUsername || userIdOrUsername === 'system') return undefined;
        const byId = await this.prisma.users.findUnique({
            where: { id: userIdOrUsername },
            select: { full_name: true },
        });
        if (byId?.full_name) return byId.full_name;
        const byUsername = await this.prisma.users.findFirst({
            where: { username: userIdOrUsername },
            select: { full_name: true },
        });
        return byUsername?.full_name || undefined;
    }

    /**
     * Stamps generated_by_name / generated_at once. Subsequent regenerations
     * reuse the persisted values so the PDF footer never drifts to "now" or
     * "TAFSync System" for human-created vouchers.
     *
     * Rules:
     * - If both are already set → always reuse (never overwrite).
     * - If generated_at is set but name is missing → keep the timestamp and
     *   leave the name unset (PDF shows TAFSync System). Do NOT attribute the
     *   voucher to whoever is regenerating/downloading it.
     * - If both are missing and a name was passed → stamp both (first generate
     *   for legacy vouchers that predate the columns).
     */
    private async ensureVoucherGenerationMeta(
        voucherId: number,
        voucher: { generated_by_name?: string | null; generated_at?: Date | null },
        generatedByName: string | undefined,
        voucherData: { generatedByName?: string; generatedAt?: Date | string },
    ) {
        if (voucher.generated_by_name && voucher.generated_at) {
            voucherData.generatedByName = voucher.generated_by_name;
            voucherData.generatedAt = voucher.generated_at;
            return;
        }

        if (voucher.generated_at && !voucher.generated_by_name) {
            voucherData.generatedAt = voucher.generated_at;
            // Name stays unset → PDF falls back to TAFSync System.
            return;
        }

        if (voucher.generated_by_name && !voucher.generated_at) {
            const at = new Date();
            await this.prisma.vouchers.update({
                where: { id: voucherId },
                data: { generated_at: at },
            });
            voucherData.generatedByName = voucher.generated_by_name;
            voucherData.generatedAt = at;
            return;
        }

        if (!generatedByName) {
            // Leave unset → PDF shows TAFSync System; timestamp falls back to issue date.
            return;
        }

        const at = new Date();
        await this.prisma.vouchers.update({
            where: { id: voucherId },
            data: {
                generated_by_name: generatedByName,
                generated_at: at,
            },
        });
        voucherData.generatedByName = generatedByName;
        voucherData.generatedAt = at;
    }

    private rebuildFilename(voucher: {
        id: number;
        student_id: number;
        fee_date: Date | string | null;
        students?: { gr_number?: string | null } | null;
    }): string {
        return buildVoucherFilename({
            grNumber: voucher.students?.gr_number ?? `CC${voucher.student_id}`,
            feeDate: voucher.fee_date,
            voucherId: voucher.id,
        });
    }

    /**
     * Paid receipts use paid_pdf_url, waived challans use waived_pdf_url, and
     * everything else uses pdf_url. Never mix the three — each is a distinct
     * storage object under a distinct key (see prepareVoucherPdfData's suffix).
     */
    private storedPdfUrl(voucher: PdfFreezeRow): string | null {
        if (voucher.status === 'PAID') return voucher.paid_pdf_url;
        if (voucher.status === 'WAIVED') return voucher.waived_pdf_url;
        return voucher.pdf_url;
    }

    /** The frozen download name that goes with storedPdfUrl(), if one exists. */
    private storedPdfFilename(voucher: PdfFreezeRow): string | null {
        if (voucher.status === 'PAID') return voucher.paid_pdf_filename;
        if (voucher.status === 'WAIVED') return voucher.waived_pdf_filename;
        return null;
    }

    private uniquifyZipName(name: string, used: Set<string>): string {
        if (!used.has(name)) {
            used.add(name);
            return name;
        }
        const base = name.replace(/\.pdf$/i, '');
        let n = 2;
        let candidate = `${base}-${n}.pdf`;
        while (used.has(candidate)) {
            n += 1;
            candidate = `${base}-${n}.pdf`;
        }
        used.add(candidate);
        return candidate;
    }

    private async tryFetchStoredPdf(
        voucher: PdfFreezeRow,
    ): Promise<{ buffer: Buffer; url: string; filename: string } | null> {
        const url = this.storedPdfUrl(voucher);
        if (!url) return null;
        try {
            const { buffer } = await this.storage.getFile(this.storage.extractKeyFromUrl(url));
            return {
                buffer,
                url,
                filename: this.storedPdfFilename(voucher) ?? this.rebuildFilename(voucher),
            };
        } catch (err: any) {
            this.logger.warn(
                `Stored PDF unreadable for voucher #${voucher.id}; re-rendering. ${err?.message}`,
            );
            return null;
        }
    }

    private async renderAndStorePdfBuffer(
        voucherId: number,
        generatedByName?: string,
    ): Promise<{ buffer: Buffer; url: string; filename: string }> {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            include: VOUCHER_INCLUDE,
        });
        if (!voucher) throw new NotFoundException(`Voucher ${voucherId} not found`);

        const finalPaidStamp = voucher.status === 'PAID';
        const finalWaived = voucher.status === 'WAIVED';
        const { voucherData, key, filename } = await this.prepareVoucherPdfData(voucher, finalPaidStamp, false, finalWaived);
        await this.ensureVoucherGenerationMeta(voucherId, voucher, generatedByName, voucherData);
        const buffer = await this.pdfService.generateVoucherPdf(voucherData);
        const url = await this.storage.upload(key, buffer);
        // pdf_url is the *unpaid challan* cache. A PAID receipt and a WAIVED
        // challan are separate frozen artifacts under their own keys — writing
        // either into pdf_url would leave a stamped file behind as the "issued"
        // challan once the payment is reversed or the waiver is undone.
        if (!finalPaidStamp && !finalWaived) {
            await this.prisma.vouchers.update({ where: { id: voucherId }, data: { pdf_url: url } });
        }

        if (finalPaidStamp) {
            const frozen = await this.freezePaidPdf(voucherId, url, filename);
            return { buffer, url: frozen.pdf_url, filename: frozen.filename };
        }
        if (finalWaived) {
            const frozen = await this.freezeWaivedPdf(voucherId, url, filename);
            return { buffer, url: frozen.pdf_url, filename: frozen.filename };
        }
        return { buffer, url, filename };
    }

    /**
     * Load freeze metadata for a batch in one query, then fetch stored bytes
     * (I/O) in parallel and render stragglers with a tighter cap.
     */
    private async buffersForIdBatch(
        batch: number[],
        byId: Map<number, PdfFreezeRow>,
        generatedByName: string | undefined,
    ): Promise<Array<{ buffer: Buffer; url: string; filename: string } | null>> {
        const slot: Array<{ buffer: Buffer; url: string; filename: string } | null | undefined> =
            Array(batch.length);

        await Promise.all(batch.map(async (id, index) => {
            const row = byId.get(id);
            if (!row) {
                slot[index] = null;
                return;
            }
            const stored = await this.tryFetchStoredPdf(row);
            if (stored) slot[index] = stored;
        }));

        const needRender: { index: number; id: number }[] = [];
        for (let index = 0; index < batch.length; index++) {
            if (slot[index] === undefined) needRender.push({ index, id: batch[index] });
        }

        const RENDER_CONCURRENCY = 5;
        for (let j = 0; j < needRender.length; j += RENDER_CONCURRENCY) {
            const slice = needRender.slice(j, j + RENDER_CONCURRENCY);
            await Promise.all(slice.map(async ({ index, id }) => {
                try {
                    slot[index] = await this.renderAndStorePdfBuffer(id, generatedByName);
                } catch (err: any) {
                    this.logger.error(`Failed to generate PDF for voucher ${id}: ${err.message}`);
                    slot[index] = null;
                }
            }));
        }

        return slot.map((result) => result ?? null);
    }

    private async loadFreezeRows(voucherIds: number[]): Promise<Map<number, PdfFreezeRow>> {
        const rows = await this.prisma.vouchers.findMany({
            where: { id: { in: voucherIds } },
            select: PDF_FREEZE_SELECT,
        });
        return new Map(rows.map((r) => [r.id, r as PdfFreezeRow]));
    }

    /**
     * TAFSD-550 (Rule B): Regenerate on a student's latest voucher reissues it.
     *
     * The settings come from the caller (the same ones /fee-challan takes, via the
     * shared VoucherSettingsPanel). What is billed comes from the voucher itself:
     * same student, class, campus, fee date, academic year, month and heads. The
     * reissue goes through create(), so it gets everything single and bulk
     * issuance get, with no third copy of the issuance code:
     *  - arrears and surcharge months re-derived (computeArrears), so waiving the
     *    surcharge or a payment since issue is reflected;
     *  - PAY IMMEDIATELY decided again (and pay_immediately_custom_dates honoured);
     *  - the old voucher has the same fee date, so supersession voids it and
     *    stamps superseded_by_voucher_id. Deleting the new voucher reactivates it
     *    (Rule A), and its own predecessors stay linked to it as before.
     *
     * Only UNPAID / OVERDUE / EXPIRED vouchers can be reissued. A PARTIALLY_PAID
     * one is split instead; PAID / WAIVED vouchers keep their frozen artifacts; a
     * VOID one has already been replaced.
     */
    async regenerateVoucher(
        voucherId: number,
        dto: RegenerateVoucherDto,
        changedBy: string = 'system',
    ) {
        const old = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            select: {
                id: true,
                student_id: true,
                campus_id: true,
                class_id: true,
                section_id: true,
                bank_account_id: true,
                status: true,
                fee_date: true,
                issue_date: true,
                academic_year: true,
                month: true,
                voucher_heads: {
                    orderBy: { id: 'asc' },
                    select: {
                        student_fee_id: true,
                        discount_label: true,
                        student_fees: { select: { status: true, is_discount: true } },
                    },
                },
            },
        });
        if (!old) throw new NotFoundException(`Voucher #${voucherId} not found`);

        // Same "latest" as remove(): reissuing an older voucher would void it while
        // a newer one stands, breaking the most-recent-first chain.
        const latest = await this.prisma.vouchers.findFirst({
            where: { student_id: old.student_id },
            orderBy: [{ issue_date: 'desc' }, { id: 'desc' }],
            select: { id: true },
        });
        if (latest && latest.id !== old.id) {
            throw new BadRequestException(
                `Only the student's most recent voucher can be regenerated. Voucher #${latest.id} is newer.`,
            );
        }

        const status = old.status ?? 'UNPAID';
        if (status === 'PARTIALLY_PAID') {
            throw new BadRequestException(
                `Voucher #${voucherId} is partially paid. Split it to issue a balance voucher instead.`,
            );
        }
        if (!['UNPAID', 'OVERDUE', 'EXPIRED'].includes(status)) {
            throw new BadRequestException(
                `Voucher #${voucherId} is ${status}. Only unpaid, overdue or expired vouchers can be regenerated.`,
            );
        }
        if (!old.fee_date) {
            // Without a fee date supersession cannot void the old voucher, and the
            // new one would bill the same heads a second time.
            throw new BadRequestException(
                `Voucher #${voucherId} has no fee date, so it cannot be reissued. Delete it and issue a new one from Fee Challan.`,
            );
        }
        // The new voucher must be the latest (issue_date desc, id desc) so it can
        // be deleted first and bring the old one back.
        const issueDate = new Date(dto.issue_date);
        if (old.issue_date && issueDate.getTime() < new Date(old.issue_date).getTime()) {
            throw new BadRequestException(
                `The issue date can't be earlier than the voucher being regenerated (${new Date(old.issue_date).toISOString().slice(0, 10)}).`,
            );
        }

        const heads = old.voucher_heads.filter((h) => h.student_fee_id != null);
        const charged = heads.filter((h) => !h.student_fees?.is_discount);
        if (charged.length > 0 && charged.every((h) => h.student_fees?.status === 'WAIVED')) {
            // create() would issue a WAIVED challan and skip supersession, leaving
            // this voucher standing. Write-offs go through waiveVoucher().
            throw new BadRequestException(`Every fee head on voucher #${voucherId} is waived; there is nothing to reissue.`);
        }

        const createDto: CreateVoucherDto = {
            ...dto,
            student_id: old.student_id,
            campus_id: old.campus_id,
            class_id: old.class_id,
            section_id: old.section_id ?? undefined,
            bank_account_id: dto.bank_account_id ?? old.bank_account_id,
            fee_date: old.fee_date.toISOString().slice(0, 10),
            academic_year: old.academic_year ?? undefined,
            month: old.month ?? undefined,
            precedence: 1,
            orderedFeeIds: heads.map((h) => h.student_fee_id as number),
            fee_lines: heads
                .filter((h) => h.discount_label)
                .map((h) => ({ student_fee_id: h.student_fee_id as number, discount_label: h.discount_label as string })),
        };

        const created = await this.create(createDto, undefined, changedBy);

        // Unreachable in practice (same fee date, live status), but a reissue that
        // left the old voucher live would bill its heads twice. Say so loudly.
        const after = await this.prisma.vouchers.findUnique({ where: { id: voucherId }, select: { status: true } });
        if (after?.status !== 'VOID') {
            this.logger.error(
                `[Voucher ${voucherId}] Regenerated as #${created.id} but is still ${after?.status}; expected VOID.`,
            );
        }

        await this.auditLogs.log({
            entity_type: 'VOUCHER',
            entity_id: String(created.id),
            action: 'UPDATED',
            field: 'regenerated_from',
            old_value: String(voucherId),
            new_value: String(created.id),
            changed_by: changedBy,
            student_id: old.student_id,
            note: `Voucher #${voucherId} regenerated as #${created.id} with new issuance settings.`,
        });

        // The reissue is committed; a render failure must not read as a failed
        // regenerate. The next download renders it (pdf_url is null until then).
        let pdf: { pdf_url: string | null; filename?: string } = { pdf_url: null };
        try {
            const generatedByName = await this.resolveGeneratedByName(changedBy);
            pdf = await this.generatePdf(created.id, true, false, generatedByName);
        } catch (err) {
            this.logger.error(`[Voucher ${created.id}] PDF render after regenerate failed: ${(err as Error).message}`);
        }
        return { voucher: created, replaced_voucher_id: voucherId, pdf_url: pdf.pdf_url, filename: pdf.filename };
    }

    /**
     * Generate a voucher PDF server-side, upload it, persist pdf_url, and return the URL.
     * Used by both the single-voucher challan flow and the PAID-stamp download on the vouchers list.
     *
     * The PAID render is generated at most once — see the frozen-receipt block below.
     * Unpaid `pdf_url` is a cache: served as-is unless `opts.force` (Regenerate) or it is null.
     */
    async generatePdf(
        voucherId: number,
        showDiscount = true,
        paidStamp = false,
        generatedByName?: string,
        opts?: {
            force?: boolean;
            send_notification?: boolean;
            requires_release?: boolean;
            releasedBy?: string;
            is_revised?: boolean;
            changedBy?: string;
        },
    ) {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            select: PDF_FREEZE_SELECT,
        });

        if (!voucher) throw new NotFoundException(`Voucher ${voucherId} not found`);

        // Enforce paid stamp strictly based on whether the voucher is fully paid in DB
        const isActuallyPaid = voucher.status === 'PAID';
        const finalPaidStamp = isActuallyPaid;
        const finalWaived = voucher.status === 'WAIVED';

        // ── FROZEN PAID RECEIPT ──────────────────────────────────────────────
        // A paid receipt is a permanent artifact of a payment that happened, not
        // a cache. Once minted we serve the stored object forever: no re-render,
        // no upload, and — the point of the exercise — a filename that cannot
        // drift when the student's gr_number is corrected later on.
        //
        // This must short-circuit BEFORE prepareVoucherPdfData(), which is the
        // expensive part (siblings, arrears, installment + payment history). It
        // also keeps the QR honest: the QR encodes storage.getPublicUrl(key), so
        // as long as the only path that renders is the path that computes the
        // key, the frozen key is by construction the key baked into the PDF.
        //
        // Cleared only by a genuine payment reversal — see clearDeposit().
        // `opts.force` does not apply — a wrong paid receipt is fixed via reversal.
        if (finalPaidStamp && voucher.paid_pdf_url) {
            return {
                pdf_url: voucher.paid_pdf_url,
                filename: voucher.paid_pdf_filename ?? undefined,
                frozen: true,
            };
        }

        // ── FROZEN WAIVED CHALLAN ────────────────────────────────────────────
        // Same contract as the paid receipt above, for the same reasons: the
        // WAIVED challan is the permanent artifact of a write-off decision, so
        // once minted (normally by waiveVoucher() itself, on the spot) it is
        // served byte-for-byte forever. `opts.force` does not apply — a wrong
        // waiver is fixed by un-waiving, which is what clears this.
        if (finalWaived && (voucher as any).waived_pdf_url) {
            return {
                pdf_url: (voucher as any).waived_pdf_url,
                filename: (voucher as any).waived_pdf_filename ?? undefined,
                frozen: true,
            };
        }

        if (!opts?.force && !finalPaidStamp && !finalWaived && voucher.pdf_url) {
            return {
                pdf_url: voucher.pdf_url,
                filename: this.rebuildFilename(voucher),
                frozen: true,
            };
        }

        // TAFSD-419: an explicit regenerate may turn the REVISED stamp on or off.
        // Written before the render below, which reads the stamp from the row.
        // TAFSD-625: while REVISED is paused it can still be turned off, not on.
        if (
            opts?.force &&
            opts.is_revised !== undefined &&
            !finalPaidStamp &&
            !finalWaived &&
            (opts.is_revised === false || (await this.voucherStampFlags(this.prisma)).revised)
        ) {
            await this.setVoucherRevised(voucherId, opts.is_revised, opts.changedBy ?? generatedByName ?? 'system');
        }

        const full = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            include: VOUCHER_INCLUDE,
        });
        if (!full) throw new NotFoundException(`Voucher ${voucherId} not found`);

        const { voucherData, key, filename } = await this.prepareVoucherPdfData(full, finalPaidStamp, false, finalWaived);
        voucherData.showDiscount = showDiscount;
        // Prefer persisted stamp; if missing and a name was passed (first generate),
        // write it once so regenerations stay stable.
        await this.ensureVoucherGenerationMeta(voucherId, full, generatedByName, voucherData);

        const pdfBuffer = await this.pdfService.generateVoucherPdf(voucherData);
        const pdfUrl = await this.storage.upload(key, pdfBuffer);

        const releasePatch = this.regenerateReleasePatch(opts);
        await this.prisma.vouchers.update({
            where: { id: voucherId },
            data: {
                // Never let a stamped render become the unpaid challan cache —
                // see renderAndStorePdfBuffer for the full reasoning.
                ...(finalPaidStamp || finalWaived ? {} : { pdf_url: pdfUrl }),
                ...releasePatch,
            },
        });

        if (finalPaidStamp) {
            const frozen = await this.freezePaidPdf(voucherId, pdfUrl, filename);
            return { pdf_url: frozen.pdf_url, filename: frozen.filename, frozen: false };
        }

        if (finalWaived) {
            const frozen = await this.freezeWaivedPdf(voucherId, pdfUrl, filename);
            return { pdf_url: frozen.pdf_url, filename: frozen.filename, frozen: false };
        }

        if (opts?.force) {
            this.notifyAfterRegenerate(voucherId, opts);
        }

        return { pdf_url: pdfUrl, filename, frozen: false };
    }

    /** TAFSD-419: change the REVISED flag, leaving an audit entry when it really changes. */
    private async setVoucherRevised(voucherId: number, isRevised: boolean, changedBy: string) {
        const current = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            select: { is_revised: true, student_id: true },
        });
        if (!current || current.is_revised === isRevised) return;
        await this.prisma.vouchers.update({ where: { id: voucherId }, data: { is_revised: isRevised } });
        await this.auditLogs.log({
            entity_type: 'VOUCHER',
            entity_id: String(voucherId),
            action: 'UPDATED',
            field: 'is_revised',
            old_value: String(current.is_revised),
            new_value: String(isRevised),
            changed_by: changedBy,
            student_id: current.student_id,
            note: isRevised ? 'Voucher marked REVISED on regenerate.' : 'REVISED stamp removed on regenerate.',
        });
    }

    /** Hold/release writes that apply only on an explicit regenerate. */
    private regenerateReleasePatch(opts?: {
        force?: boolean;
        requires_release?: boolean;
        releasedBy?: string;
    }): { released_to_parent_at: Date | null; released_by: string | null } | Record<string, never> {
        if (!opts?.force || opts.requires_release === undefined) return {};
        if (opts.requires_release) {
            return { released_to_parent_at: null, released_by: null };
        }
        return {
            released_to_parent_at: new Date(),
            released_by: opts.releasedBy ?? null,
        };
    }

    private notifyAfterRegenerate(
        voucherId: number,
        opts: { requires_release?: boolean; send_notification?: boolean },
    ) {
        if (opts.requires_release) {
            this.logger.log(
                `[Voucher ${voucherId}] Regenerated and held — issued notification deferred until release.`,
            );
            return;
        }
        if (opts.send_notification === false) {
            this.logger.log(
                `[Voucher ${voucherId}] Regenerated; instant issued notification suppressed.`,
            );
            return;
        }
        if (opts.send_notification !== true) return;
        this.voucherNotificationService
            .sendVoucherIssuedNotification(voucherId)
            .catch((err) =>
                this.logger.error(
                    `[Voucher ${voucherId}] Issued notification after regenerate failed: ${(err as Error).message}`,
                ),
            );
    }

    /**
     * Write-once persistence of the PAID receipt, mirroring
     * ensureVoucherGenerationMeta's never-overwrite rule.
     *
     * The `paid_pdf_url: null` guard on the updateMany makes this safe under
     * concurrent first requests: both would have computed the SAME deterministic
     * key, so whichever transaction lands first wins and the loser's identical
     * upload is harmless. We then read back so every caller returns the value
     * that actually won.
     */
    private async freezePaidPdf(voucherId: number, pdfUrl: string, filename: string) {
        await this.prisma.vouchers.updateMany({
            where: { id: voucherId, paid_pdf_url: null },
            data: {
                paid_pdf_url: pdfUrl,
                paid_pdf_filename: filename,
                paid_pdf_generated_at: new Date(),
            },
        });

        const row = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            select: { paid_pdf_url: true, paid_pdf_filename: true },
        });

        return {
            pdf_url: row?.paid_pdf_url ?? pdfUrl,
            filename: row?.paid_pdf_filename ?? filename,
        };
    }

    /**
     * Write-once persistence of the WAIVED challan — the exact mirror of
     * freezePaidPdf, with the same concurrent-first-request reasoning (both
     * racers computed the same deterministic key, so the loser's identical
     * upload is harmless; we read back so every caller returns the winner).
     *
     * A waived challan documents a write-off decision, not a cache of the
     * current row. Cleared ONLY by unwaiveVoucher() — the counterpart of
     * clearDeposit() clearing paid_pdf_url on a payment reversal.
     */
    private async freezeWaivedPdf(voucherId: number, pdfUrl: string, filename: string) {
        await this.prisma.vouchers.updateMany({
            where: { id: voucherId, waived_pdf_url: null } as any,
            data: {
                waived_pdf_url: pdfUrl,
                waived_pdf_filename: filename,
                waived_pdf_generated_at: new Date(),
            } as any,
        });

        const row = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            select: { waived_pdf_url: true, waived_pdf_filename: true } as any,
        }) as any;

        return {
            pdf_url: row?.waived_pdf_url ?? pdfUrl,
            filename: row?.waived_pdf_filename ?? filename,
        };
    }

    /**
     * ───────────────────────────────────────────────────────────────────────
     * SPECIAL ADMIN WORKFLOW — "arrears paid off, shown as a normal receipt".
     *
     * Context: splitPartiallyPaid() is untouched and correct. Its PAID output
     * voucher inherits its fee_date/month/academic_year from the original
     * voucher's current period (see splitPartiallyPaid's `currentPeriodHead`/
     * `feeRef`/`commonFields`), so an old head left alone on it still reads
     * as an "arrear" by the standard rule (headIsArrear / prepareVoucherPdfData)
     * — there's no "current" head left on that voucher to contrast it
     * against. Admins want an on-demand, alternate rendering of exactly that
     * voucher where the old head(s) show as normal main-column lines instead
     * of the consolidated "ARREARS" line + 4th-column history sidebar. The
     * Rs. 1,000 late-payment surcharge already renders unconditionally in the
     * main columns regardless of any head's arrear flag, so it needs no
     * change here.
     *
     * This method changes nothing about the split, deposits, or any other
     * voucher's PDF — it is read-only (no DB writes), regenerable any number
     * of times, and safe to call concurrently (deterministic storage key, see
     * the `-main-receipt` suffix in prepareVoucherPdfData).
     *
     * Eligibility is intentionally narrow so this can never be used to mask a
     * genuine arrears situation: the voucher must be PAID, must be a product
     * of a split (`split_parent_id` set), and every real (non-discount) head
     * on it must already be a genuine arrear by the unmodified rule. Any
     * voucher with a real *current* head is rejected outright.
     *
     * REMOVAL: delete this method, its controller route
     * (`POST :id/generate-main-column-receipt`), the `forceHeadsAsCurrent`
     * parameter + override line and the `paidSuffix` change in
     * prepareVoucherPdfData, and the one frontend button + handler on each
     * voucher list page. `headIsArrear()` can stay as a harmless extracted
     * helper or be re-inlined. Nothing else depends on any of this.
     * ───────────────────────────────────────────────────────────────────────
     */
    async generateMainColumnReceipt(voucherId: number, changedBy: string = 'system') {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            include: VOUCHER_INCLUDE,
        });
        if (!voucher) throw new NotFoundException(`Voucher ${voucherId} not found`);

        if (voucher.status !== 'PAID') {
            throw new BadRequestException('Only a fully PAID voucher can use the main-column receipt format.');
        }
        if ((voucher as any).split_parent_id == null) {
            throw new BadRequestException(
                'This receipt format only applies to a PAID voucher produced by splitting a partially-paid voucher.',
            );
        }

        // Eligibility guard: every real (non-discount) head must already be a
        // genuine arrear by the unmodified rule. Checked directly against the
        // raw voucher_heads already loaded above — never against
        // prepareVoucherPdfData's synthetic missedArrearFeeItems rows (those
        // represent unrelated overdue installment plans and must keep
        // showing as real arrears) — so a voucher with any real *current*
        // head is rejected outright instead of silently hiding it.
        const realHeads = (voucher.voucher_heads as any[]).filter((h) => h.student_fees?.is_discount !== true);
        if (realHeads.length === 0) {
            throw new BadRequestException('This voucher has no fee heads to render.');
        }
        const receiptClassTerms = await getClassTermMap(this.prisma);
        if (!realHeads.every((h) => this.headIsArrear(h, voucher, receiptClassTerms))) {
            throw new BadRequestException(
                'This voucher still has a current-period head — the main-column receipt is only for paid vouchers made up entirely of old (arrear) heads.',
            );
        }

        const { voucherData, key } = await this.prepareVoucherPdfData(voucher, /* paidStamp */ true, /* forceHeadsAsCurrent */ true);
        voucherData.showDiscount = true; // match the existing "PAID PDF" download convention
        await this.ensureVoucherGenerationMeta(voucherId, voucher, undefined, voucherData);

        const buffer = await this.pdfService.generateVoucherPdf(voucherData);
        const url = await this.storage.upload(key, buffer);

        // Deliberately NOT persisted to vouchers.pdf_url, vouchers.paid_pdf_url,
        // or any other column — this is a stateless, on-demand alternate render
        // of an existing PAID voucher, not a new canonical artifact. Its key
        // suffix ('paid-main-receipt') cannot collide with the frozen paid
        // receipt's ('paid'), so the two never overwrite each other. Known
        // accepted trade-off: if the underlying deposit is later reversed via
        // clearDeposit (which hard-deletes a PAID split voucher), a previously
        // generated receipt becomes a harmless orphaned object in storage — as
        // does a frozen paid receipt whose voucher is unfrozen or deleted. We
        // never delete from storage: a receipt a parent already downloaded, or
        // whose QR they scanned, must keep resolving.
        this.logger.log(
            `generateMainColumnReceipt: ${changedBy} generated a main-column receipt for voucher #${voucherId} (key=${key}).`,
        );

        return { pdf_url: url };
    }

    /**
     * Like generatePdf() but returns the raw buffer alongside the URL.
     * Used by bulk-voucher jobs to collect individual buffers for merging.
     */
    async generatePdfBuffer(
        voucherId: number,
        paidStamp = false,
        generatedByName?: string,
    ): Promise<{ buffer: Buffer; url: string; filename: string }> {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            select: PDF_FREEZE_SELECT,
        });

        if (!voucher) throw new NotFoundException(`Voucher ${voucherId} not found`);

        const stored = await this.tryFetchStoredPdf(voucher as PdfFreezeRow);
        if (stored) return stored;

        return this.renderAndStorePdfBuffer(voucherId, generatedByName);
    }

    /**
     * `voucherIds` narrowed to the ones the caller may see, order kept.
     * Out-of-scope ids are dropped silently, same as releaseVouchers — never a
     * hard error that would leak whether an out-of-scope id exists.
     */
    async filterVisibleVoucherIds(user: IJwtStaffPayload, voucherIds: number[]): Promise<number[]> {
        const visible = await this.visibleVoucherIds(user, voucherIds);
        return voucherIds.filter((id) => visible.has(id));
    }

    async batchExport(voucherIds: number[], generatedByName: string | undefined, res: Response): Promise<void> {
        if (!voucherIds || voucherIds.length === 0) {
            throw new BadRequestException('No vouchers selected or accessible.');
        }
        const archive = archiver('zip', { store: true });
        const done = new Promise<void>((resolve, reject) => {
            archive.on('end', () => resolve());
            archive.on('error', (err: Error) => reject(err));
            res.on('error', (err: Error) => reject(err));
            res.on('close', () => {
                archive.destroy();
                resolve();
            });
        });
        archive.pipe(res);

        const FETCH_CONCURRENCY = 25;
        const byId = await this.loadFreezeRows(voucherIds);
        const usedNames = new Set<string>();
        for (let i = 0; i < voucherIds.length; i += FETCH_CONCURRENCY) {
            const batch = voucherIds.slice(i, i + FETCH_CONCURRENCY);
            const results = await this.buffersForIdBatch(batch, byId, generatedByName);
            for (const result of results) {
                if (!result) continue;
                archive.append(result.buffer, { name: this.uniquifyZipName(result.filename, usedNames) });
            }
        }

        await archive.finalize();
        await done;
    }

    async batchMerge(voucherIds: number[], generatedByName?: string): Promise<Buffer> {
        if (!voucherIds || voucherIds.length === 0) {
            throw new BadRequestException('No vouchers selected or accessible.');
        }
        const mergedPdf = await PDFDocument.create();
        const FETCH_CONCURRENCY = 25;
        const byId = await this.loadFreezeRows(voucherIds);

        for (let i = 0; i < voucherIds.length; i += FETCH_CONCURRENCY) {
            const batch = voucherIds.slice(i, i + FETCH_CONCURRENCY);
            const results = await this.buffersForIdBatch(batch, byId, generatedByName);
            for (const result of results) {
                if (!result) continue;
                const pdf = await PDFDocument.load(result.buffer);
                const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
                copiedPages.forEach((page: any) => mergedPdf.addPage(page));
            }
        }

        if (mergedPdf.getPageCount() === 0) {
            throw new BadRequestException('No voucher PDFs could be retrieved or generated for merge.');
        }

        return Buffer.from(await mergedPdf.save());
    }

    // ============================================================================
    // !! AI AGENTS / ASSISTANTS: DO NOT MODIFY ANYTHING IN THIS SECTION !!
    //
    // This covers stripSplitPrefix, buildSplitPrefixes, and splitPartiallyPaid
    // below, as well as the STEP 2 merge block inside _destroyVoucherInTx that
    // reverses splits when a split voucher is deleted/reactivated.
    //
    // This voucher-splitting / merge-on-reversal mechanism — including the
    // prefix scheme, the amount-merge arithmetic, and the multi-level
    // description_prefix cascade-restoration logic — has been carefully
    // audited and fixed end-to-end. It is correct and perfected.
    //
    // Any change here — including "small" refactors, renames, or "obvious"
    // simplifications — risks silently reintroducing data-corruption bugs
    // in student fee balances that are extremely hard to detect and undo.
    //
    // Do not touch this code. If a change genuinely seems necessary, stop
    // and flag it to a human for explicit review instead of editing.
    // ============================================================================

    private stripSplitPrefix(raw: string | null | undefined): string {
        if (!raw) return '';
        const s = raw.trim();
        if (s.startsWith('PARTIAL PAYMENT OF ')) return s.slice('PARTIAL PAYMENT OF '.length).trim();
        if (s.startsWith('BALANCE PAYMENT OF ')) return s.slice('BALANCE PAYMENT OF '.length).trim();
        if (s === 'PARTIAL PAYMENT OF' || s === 'BALANCE PAYMENT OF') return '';
        return s;
    }

    // Build the new prefix for the paid / balance side.
    // Reads from student_fees.description_prefix (source of truth), strips any old split
    // prefix first so re-splitting never stacks.
    // student_fees.description_prefix is VarChar(50).
    private buildSplitPrefixes(sfDescriptionPrefix: string | null | undefined): {
        prefixPaid: string;
        prefixBalance: string;
    } {
        const base = this.stripSplitPrefix(sfDescriptionPrefix); // e.g. "" or "TRANSPORT FEE" (if custom)
        const prefixPaid = base
            ? `PARTIAL PAYMENT OF ${base}`.slice(0, SF_PREFIX_MAX)
            : 'PARTIAL PAYMENT OF';
        const prefixBalance = base
            ? `BALANCE PAYMENT OF ${base}`.slice(0, SF_PREFIX_MAX)
            : 'BALANCE PAYMENT OF';
        return { prefixPaid, prefixBalance };
    }



    /**
     * Split a PARTIALLY_PAID voucher into a PAID voucher and an UNPAID balance voucher.
     *
     * Per head (linked student_fees row):
     * - PARTIALLY_PAID (Case A): split student_fees into paid + balance rows; optional
     *   description_prefix lines use "PARTIAL PAYMENT OF …" / "BALANCE PAYMENT OF …" unless
     *   the fee type label is already prefixed.
     * - PAID / ISSUED / NOT_ISSUED (Case B): keep student_fees; no description_prefix;
     *   route fully paid lines to the PAID voucher and outstanding lines to the UNPAID voucher.
     */
    async splitPartiallyPaid(
        voucherId: number,
        dto: SplitPartiallyPaidDto,
        changedBy: string = 'system',
    ) {
        const original = await this.prisma.vouchers.findUnique({
            where: { id: voucherId },
            include: VOUCHER_INCLUDE,
        });

        if (!original) throw new NotFoundException(`Voucher ${voucherId} not found`);
        if (original.status !== 'PARTIALLY_PAID') {
            throw new BadRequestException(
                `Voucher ${voucherId} is not PARTIALLY_PAID (current status: ${original.status}).`,
            );
        }

        const allHeads = await this.prisma.voucher_heads.findMany({
            where: { voucher_id: voucherId },
            include: { student_fees: { include: { fee_types: true } } },
        });

        if (allHeads.length === 0) {
            throw new BadRequestException('This voucher has no fee heads to split.');
        }

        const sortedHeads = [...allHeads].sort((a, b) => a.id - b.id);

        type HeadInsert = {
            student_fee_id: number;
            discount_amount: Prisma.Decimal;
            discount_label: string | null;
            net_amount: Prisma.Decimal;
            amount_deposited: Prisma.Decimal;
            balance: Prisma.Decimal;
            // This is set from student_fees.description_prefix — always the source of truth.
            description_prefix: string | null;
            scholarship_amount: Prisma.Decimal;
            scholarship_label: string | null;
        };

        const paidHeadRows: HeadInsert[] = [];
        const unpaidHeadRows: HeadInsert[] = [];

        for (const h of sortedHeads) {
            const sf = h.student_fees;
            if (!sf) {
                throw new BadRequestException(`Voucher head #${h.id} has no linked student_fees row.`);
            }

            const dep = new Prisma.Decimal(h.amount_deposited as any ?? 0);
            const canon = new Prisma.Decimal(sf.amount ?? sf.amount_before_discount ?? 0);
            const paidOnFee = new Prisma.Decimal(sf.amount_paid ?? 0);
            const outstanding = Prisma.Decimal.max(canon.sub(paidOnFee), new Prisma.Decimal(0));
            const balanceFromHead = Prisma.Decimal.max(canon.sub(dep), new Prisma.Decimal(0));

            if (sf.status === 'PARTIALLY_PAID') {
                if (dep.lte(0)) {
                    throw new BadRequestException(
                        `Cannot split head #${h.id}: student fee #${sf.id} is PARTIALLY_PAID but this head has no deposit.`,
                    );
                }
                const depPaidDiff = dep.sub(paidOnFee).abs();
                if (depPaidDiff.gt(0.05)) {
                    throw new BadRequestException(
                        `Cannot split head #${h.id}: head deposit (${dep.toFixed(2)}) does not match ` +
                        `student_fees.amount_paid (${paidOnFee.toFixed(2)}). Reconcile before splitting.`,
                    );
                }
                if (balanceFromHead.lte(0)) {
                    throw new BadRequestException(
                        `Cannot split head #${h.id}: student fee #${sf.id} is marked PARTIALLY_PAID but has no outstanding balance.`,
                    );
                }

                // ── Read from student_fees (source of truth), NOT from h.description_prefix.
                // buildSplitPrefixes strips any existing PARTIAL/BALANCE prefix first,
                // so splitting twice never produces "PARTIAL PAYMENT OF BALANCE PAYMENT OF".
                const { prefixPaid, prefixBalance } = this.buildSplitPrefixes((sf as any).description_prefix);

                paidHeadRows.push({
                    student_fee_id: sf.id,   // will be replaced by resolveSfId in tx
                    discount_amount: new Prisma.Decimal(0),
                    discount_label: h.discount_label,
                    net_amount: dep,
                    amount_deposited: dep,
                    balance: new Prisma.Decimal(0),
                    description_prefix: prefixPaid,
                    // Re-allocation of an already-issued fee by amount, not a fresh
                    // scholarship grant — never show a scholarship on a split row.
                    scholarship_amount: new Prisma.Decimal(0),
                    scholarship_label: null,
                });
                unpaidHeadRows.push({
                    student_fee_id: sf.id,   // will be replaced by resolveSfId in tx
                    discount_amount: new Prisma.Decimal(0),
                    discount_label: h.discount_label,
                    net_amount: balanceFromHead,
                    amount_deposited: new Prisma.Decimal(0),
                    balance: balanceFromHead,
                    description_prefix: prefixBalance,
                    scholarship_amount: new Prisma.Decimal(0),
                    scholarship_label: null,
                } as any);

            } else if (sf.status === 'PAID') {
                const linePaid = dep.gt(0) ? dep : new Prisma.Decimal(h.net_amount ?? 0);
                if (linePaid.lte(0)) {
                    throw new BadRequestException(
                        `Cannot place head #${h.id} on the paid voucher: no deposited or net amount.`,
                    );
                }
                // Read prefix from student_fees — source of truth.
                paidHeadRows.push({
                    student_fee_id: sf.id,
                    discount_amount: new Prisma.Decimal(h.discount_amount ?? 0),
                    discount_label: h.discount_label,
                    net_amount: linePaid,
                    amount_deposited: linePaid,
                    balance: new Prisma.Decimal(0),
                    description_prefix: (sf as any).description_prefix ?? null,
                    scholarship_amount: new Prisma.Decimal((h as any).scholarship_amount ?? 0),
                    scholarship_label: (h as any).scholarship_label ?? null,
                });

            } else if (sf.status === 'ISSUED' || sf.status === 'NOT_ISSUED') {
                const netOutstanding = outstanding.gt(0)
                    ? outstanding
                    : new Prisma.Decimal(h.net_amount ?? 0);
                if (netOutstanding.lte(0)) {
                    throw new BadRequestException(
                        `Cannot place head #${h.id} on the unpaid voucher: no outstanding amount.`,
                    );
                }
                // Read prefix from student_fees — source of truth.
                unpaidHeadRows.push({
                    student_fee_id: sf.id,
                    discount_amount: new Prisma.Decimal(h.discount_amount ?? 0),
                    discount_label: h.discount_label,
                    net_amount: netOutstanding,
                    amount_deposited: new Prisma.Decimal(0),
                    balance: netOutstanding,
                    description_prefix: (sf as any).description_prefix ?? null,
                    scholarship_amount: new Prisma.Decimal((h as any).scholarship_amount ?? 0),
                    scholarship_label: (h as any).scholarship_label ?? null,
                });

            } else if (sf.status === 'DISCOUNT' || (sf as any).is_discount === true) {
                // Discount rows reduce what's owed and never receive a deposit — they
                // always travel with the balance/unpaid side, unchanged (student_fee_id
                // stays put; only the owning voucher changes).
                unpaidHeadRows.push({
                    student_fee_id: sf.id,
                    discount_amount: new Prisma.Decimal(h.discount_amount ?? 0),
                    discount_label: h.discount_label,
                    net_amount: new Prisma.Decimal(h.net_amount ?? 0),
                    amount_deposited: new Prisma.Decimal(0),
                    balance: new Prisma.Decimal(h.balance ?? 0),
                    description_prefix: (sf as any).description_prefix ?? null,
                    scholarship_amount: new Prisma.Decimal((h as any).scholarship_amount ?? 0),
                    scholarship_label: (h as any).scholarship_label ?? null,
                });

            } else if (sf.status === 'WAIVED') {
                // A PARTIALLY_PAID voucher must never carry a WAIVED head: a head
                // with any payment cannot be waived, and waiving any head waives
                // the whole voucher (status → 'WAIVED', which is rejected above).
                // If one is seen here the family is already corrupt — fail loudly
                // rather than silently drop it from both output vouchers.
                throw new BadRequestException(
                    `Voucher head #${h.id}: student fee #${sf.id} is WAIVED — a PARTIALLY_PAID ` +
                    `voucher should not contain a waived head. Un-waive it, or reverse the deposit, before splitting.`,
                );
            } else {
                throw new BadRequestException(
                    `Voucher head #${h.id}: unsupported student_fees.status ${sf.status} for split.`,
                );
            }
        }

        if (paidHeadRows.length === 0) {
            throw new BadRequestException('No lines could be placed on the paid voucher.');
        }
        if (unpaidHeadRows.length === 0) {
            throw new BadRequestException('No lines could be placed on the unpaid voucher.');
        }
        // TAFSD-511, mirrors create() step 1.a.iii: the balance voucher may not bill
        // a head another live voucher still bills. Only the voucher being split
        // (voided by this split) is allowed to hold them.
        await this._assertHeadsNotOnOtherLiveVoucher(
            this.prisma,
            unpaidHeadRows.map((r) => r.student_fee_id),
            [voucherId],
        );

        const issueDate = new Date(dto.issue_date);
        let dueDate = new Date(dto.due_date);
        let validityDate = dto.validity_date ? new Date(dto.validity_date) : null;

        // ── Shared voucher-issuance settings for the BALANCE (unpaid) voucher ──
        // These mirror the single-issuance form (`create()` / CreateVoucherDto).
        // The webapp sends them from the SAME shared component that /fee-challan
        // uses (VoucherSettingsPanel.tsx) — any change to the set of settings
        // here must be mirrored there and in create-voucher.dto.ts. An unset
        // field means "inherit the original voucher's value" (historical split
        // behaviour), which is NOT necessarily the CreateVoucherDto default.
        // NOTE: every setting below is applied to the BALANCE voucher only —
        // the PAID receipt is a record of money already taken against the
        // original voucher and its bank/dates/flags are never re-chosen here.
        const disposition = dto.balance_disposition ?? 'ISSUE_AND_NOTIFY';
        const issueBalance = disposition !== 'DO_NOT_ISSUE';
        const holdBalance =
            disposition === 'ISSUE_AND_HOLD' || dto.requires_release === true;
        // Fire the instant "issued" push only for the explicit notify disposition,
        // and never when held (the push is deferred to release time) or when the
        // caller explicitly passed send_notification=false.
        const notifyBalance =
            issueBalance &&
            !holdBalance &&
            disposition === 'ISSUE_AND_NOTIFY' &&
            dto.send_notification !== false;
        // The Charge/Waive toggle for the BALANCE voucher's own arrear surcharges
        // (Step 8), mirroring CreateVoucherDto.waive_surcharge. A waiver on the
        // original voucher is never inherited — only this decides.
        const waiveBalanceSurcharge = dto.waive_surcharge === true;
        const surchargeWaivedBy = waiveBalanceSurcharge
            ? (dto.waived_by ?? changedBy ?? null)
            : null;

        const balanceBankAccountId = dto.bank_account_id ?? original.bank_account_id;
        const balanceLateFeeCharge = dto.late_fee_charge ?? original.late_fee_charge;
        // Historical split used a hardcoded 1000; honour an explicit amount now.
        const balanceLateFeeAmount = dto.late_fee_amount ?? 1000;
        const balanceReprintCharge = dto.reprint_fee_charge === true;
        const balanceReprintAmount = balanceReprintCharge
            ? new Prisma.Decimal(dto.reprint_fee_amount ?? 100)
            : new Prisma.Decimal(0);

        const lateFeeVal = balanceLateFeeCharge
            ? new Prisma.Decimal(balanceLateFeeAmount)
            : new Prisma.Decimal(0);
        const paidTotal = paidHeadRows.reduce((s, r) => s.add(r.net_amount), new Prisma.Decimal(0));
        const unpaidTotal = unpaidHeadRows.reduce((s, r) => s.add(r.net_amount), new Prisma.Decimal(0));

        const { paidVoucher, unpaidVoucher } = await this.prisma.$transaction(async (tx) => {

            // ── PAY IMMEDIATELY (balance voucher only) — decided FIRST, before Step 1
            //    re-dates anything. See splitPayImmediate(); the deposit page's
            //    prefill (previewSplitPayImmediate) asks the very same question.
            const payImmediate = await this.splitPayImmediate(tx, original, allHeads);
            // TAFSD-420: the balance is the same bill again, so it keeps the level
            // of the voucher being split rather than escalating it.
            // TAFSD-625: both stamps are paused unless switched on in app_config.
            const stampFlags =
                payImmediate || dto.is_revised === true
                    ? await this.voucherStampFlags(tx)
                    : { revised: false, repeat: false };
            const payImmediateRepeat =
                payImmediate && stampFlags.repeat && (original as any).pay_immediately_repeat === true;
            if (payImmediate && !dto.pay_immediately_custom_dates) {
                dueDate = payImmediateDueDate(issueDate);
                validityDate = dueDate;
            }

            // ── Step 1: For every PARTIALLY_PAID student_fees row, create two new rows
            //           (paid side + balance side) and delete the original.
            //           The map now carries the correct prefixes derived above.
            const splitReplacement = new Map<number, {
                paidId: number;
                unpaidId: number;
                prefixPaid: string;
                prefixBalance: string;
            }>();

            const partialFeeIds = Array.from(
                new Set(
                    sortedHeads
                        .filter((h) => h.student_fees?.status === 'PARTIALLY_PAID')
                        .map((h) => h.student_fee_id),
                )
            );

            for (const oldFeeId of partialFeeIds) {
                const head = sortedHeads.find((h) => h.student_fee_id === oldFeeId)!;
                const oldFee = head.student_fees!;

                // ── Use the TOTAL paid on the fee row (from all vouchers) as the paid portion,
                //    ensuring the balance row is strictly (Original - Total Paid).
                const totalPaidOnFee = new Prisma.Decimal(oldFee.amount_paid as any ?? 0);
                const canonAmt = new Prisma.Decimal(oldFee.amount ?? oldFee.amount_before_discount ?? 0);
                const grossOld = new Prisma.Decimal(oldFee.amount_before_discount ?? oldFee.amount ?? 0);

                const paidGross = canonAmt.gt(0)
                    ? grossOld.mul(totalPaidOnFee).div(canonAmt)
                    : totalPaidOnFee;
                const unpaidGross = Prisma.Decimal.max(grossOld.sub(paidGross), new Prisma.Decimal(0));
                const unpaidNet = Prisma.Decimal.max(canonAmt.sub(totalPaidOnFee), new Prisma.Decimal(0));

                // ── Compute prefixes from student_fees source of truth
                const { prefixPaid, prefixBalance } = this.buildSplitPrefixes((oldFee as any).description_prefix);

                // ── Resolve the balance head's fee_date. Default is to preserve it exactly
                //    (the only behavior before this option existed). dto.use_nearest_future_fee_date
                //    takes precedence: it looks up the next student_fees row already on this
                //    student's schedule for the same fee_type (e.g. next month's NOT_ISSUED/ISSUED
                //    row) and rolls the balance onto that period instead — typical case: an arrear
                //    deposit where a Rs.1000 late-payment surcharge is settled now and the
                //    remaining balance should travel to the next voucher rather than sit on the
                //    already-overdue original period. dto.balance_fee_date is a manual admin
                //    override used when no future schedule row exists yet or a specific date is wanted.
                let balanceFeeDate = oldFee.fee_date;
                if (dto.use_nearest_future_fee_date && oldFee.fee_date) {
                    const nextScheduled = await tx.student_fees.findFirst({
                        where: {
                            student_id: oldFee.student_id,
                            fee_type_id: oldFee.fee_type_id,
                            fee_date: { gt: oldFee.fee_date },
                        },
                        orderBy: { fee_date: 'asc' },
                        select: { fee_date: true },
                    });
                    if (nextScheduled?.fee_date) balanceFeeDate = nextScheduled.fee_date;
                } else if (dto.balance_fee_date) {
                    balanceFeeDate = new Date(dto.balance_fee_date);
                }

                // ── Update the original row in-place to become the BALANCE (unpaid) row.
                //    The migration that accompanies this change relaxes the unique constraint
                //    so two rows with split prefixes can share the same
                //    (student_id, fee_type_id, fee_date) when fee_date is left unchanged.
                await tx.student_fees.update({
                    where: { id: oldFeeId },
                    data: {
                        status: 'ISSUED',
                        amount_before_discount: unpaidGross,
                        amount: unpaidNet,
                        amount_paid: new Prisma.Decimal(0),
                        description_prefix: prefixBalance,
                        fee_date: balanceFeeDate,
                        // Scholarship identity (percentage/type) carries over unchanged —
                        // this is still the same MTF fee, just tracking the unpaid portion.
                        scholarship_percentage: oldFee.scholarship_percentage,
                        scholarship_type_id: oldFee.scholarship_type_id,
                    } as any,
                });

                // ── Create a NEW row for the PAID side, sharing the same fee_date.
                //    The partial unique constraint excludes PARTIAL/BALANCE-prefixed rows,
                //    so both halves can coexist with identical (student_id, fee_type_id, fee_date).
                const paidSf = await tx.student_fees.create({
                    data: {
                        student_id: oldFee.student_id,
                        fee_type_id: oldFee.fee_type_id,
                        month: oldFee.month,
                        academic_year: oldFee.academic_year,
                        precedence_override: oldFee.precedence_override,
                        issue_date: oldFee.issue_date,
                        due_date: oldFee.due_date,
                        validity_date: oldFee.validity_date,
                        status: 'PAID',
                        amount_before_discount: paidGross,
                        target_month: oldFee.target_month,
                        // Inherited, never re-derived from the student's current class:
                        // this row is the paid half of an existing head and must keep
                        // labelling under the term that head was written with.
                        term_start_month: oldFee.term_start_month,
                        amount: totalPaidOnFee,
                        bundle_id: oldFee.bundle_id,
                        fee_date: oldFee.fee_date,
                        amount_paid: totalPaidOnFee,
                        description_prefix: prefixPaid,
                        // Keep this row attached to the original installment plan (if any) —
                        // otherwise the paid portion silently drops out of the plan's head
                        // list/total. installment_amount is deliberately left unset: it
                        // stays on balanceSf as the full snapshot, so aggregates that sum
                        // it (e.g. calculateFeeSuggestions) keep adding up to the original
                        // total instead of double-counting across both halves.
                        installment_id: oldFee.installment_id,
                        // Pointer back to the balance row (oldFeeId, updated in-place above),
                        // so reversal in _destroyVoucherInTx can find it directly even when
                        // balanceFeeDate above has moved it off oldFee.fee_date.
                        split_pair_id: oldFeeId,
                        // Scholarship identity carries over unchanged (see balance-row update above).
                        scholarship_percentage: oldFee.scholarship_percentage,
                        scholarship_type_id: oldFee.scholarship_type_id,
                    } as any,
                });

                // ── Re-link ALL deposit allocations (from all vouchers) to the new paid fee row.
                await tx.deposit_allocations.updateMany({
                    where: { student_fee_id: oldFeeId },
                    data: { student_fee_id: paidSf.id },
                });

                // ── Re-link ALL other voucher heads to the new paid fee row (so they don't orphan).
                //    Heads on the current voucherId will be deleted in Step 2 anyway.
                await tx.voucher_heads.updateMany({
                    where: { student_fee_id: oldFeeId, NOT: { voucher_id: voucherId } },
                    data: { student_fee_id: paidSf.id },
                });

                splitReplacement.set(oldFeeId, {
                    paidId: paidSf.id,
                    unpaidId: oldFeeId,   // original row updated in-place as the balance row
                    prefixPaid,
                    prefixBalance,
                });
            }

            // ── Step 1b: Build a uniform lineage map covering EVERY fee head — not just
            //    the PARTIALLY_PAID ones splitReplacement tracks — so the re-link pass
            //    below can be comprehensive. This is what restores the
            //    deposit_allocations.voucher_id invariant that reverseDeposit/clearDeposit
            //    rely on as ground truth (see Step 9).
            const feeLineage = new Map<number, { side: 'paid' | 'unpaid'; newStudentFeeId: number }>();
            for (const row of paidHeadRows) {
                const rep = splitReplacement.get(row.student_fee_id);
                feeLineage.set(row.student_fee_id, { side: 'paid', newStudentFeeId: rep ? rep.paidId : row.student_fee_id });
            }
            for (const row of unpaidHeadRows) {
                const rep = splitReplacement.get(row.student_fee_id);
                feeLineage.set(row.student_fee_id, { side: 'unpaid', newStudentFeeId: rep ? rep.unpaidId : row.student_fee_id });
            }

            // ── Step 2: Delete all heads on the original voucher (they'll be re-created
            //           under the two new vouchers).
            await tx.voucher_heads.deleteMany({ where: { voucher_id: voucherId } });

            // ── Step 3: Helper — resolve student_fee_id for the new split rows.
            const resolveSfId = (oldId: number, side: 'paid' | 'unpaid'): number => {
                const rep = splitReplacement.get(oldId);
                if (!rep) return oldId;
                return side === 'paid' ? rep.paidId : rep.unpaidId;
            };

            // ── Step 4: Helper — resolve the correct description_prefix for a head row.
            //    For PARTIALLY_PAID rows that were split, use the prefix stored in the map
            //    (which came from student_fees, with no stacking).
            //    For other rows (PAID/ISSUED), the prefix is already on the row itself
            //    (read from sf.description_prefix in the loop above).
            const resolvePrefix = (row: HeadInsert, side: 'paid' | 'unpaid'): string | null => {
                const rep = splitReplacement.get(row.student_fee_id);
                if (!rep) return row.description_prefix;   // PAID/ISSUED — already correct
                return side === 'paid' ? rep.prefixPaid : rep.prefixBalance;
            };

            // ── Derive feeRef from the head whose fee_date matches the voucher's own
            //    fee_date (the "current period" head), not just the lowest-id head — an
            //    arrear head can easily have the lowest id, which would bake the wrong
            //    MMYY into the new voucher numbers via voucherNumberFor. Mirrors how
            //    _destroyVoucherInTx derives "current period" via MAX(fee_date).
            const feeRef = this.splitFeeRef(original, allHeads);
            const targetMonth = feeRef?.target_month ?? original.month;
            const targetYear = feeRef?.academic_year ?? original.academic_year;
            const targetFeeDate = feeRef?.fee_date ?? original.fee_date;

            // Each split half is numbered for the bank it collects into (voucherNumberFor):
            // the PAID receipt keeps the original's bank, the balance voucher takes the chosen one.
            const splitBankName = async (bankAccountId: number | null | undefined) =>
                bankAccountId == null
                    ? null
                    : (await tx.bank_accounts.findUnique({ where: { id: bankAccountId }, select: { bank_name: true } }))?.bank_name;

            const commonFields = {
                student_id: original.student_id,
                campus_id: original.campus_id,
                class_id: original.class_id,
                section_id: original.section_id,
                bank_account_id: original.bank_account_id,
                academic_year: targetYear,
                month: targetMonth,
                fee_date: targetFeeDate,
                late_fee_charge: original.late_fee_charge,
                // Stamp the splitter as generator of the new vouchers (new records).
                generated_by_name: (await this.resolveGeneratedByName(changedBy)) ?? null,
                generated_at: new Date(),
                bulk_voucher_job_id: original.bulk_voucher_job_id ?? null,
                released_to_parent_at: original.released_to_parent_at,
                released_by: original.released_by,
            };

            // ── Step 5: Compute arrear totals for each split side.
            const getArrearTotal = (rows: HeadInsert[]) => {
                let arrears = new Prisma.Decimal(0);
                for (const row of rows) {
                    const head = sortedHeads.find(h => h.student_fee_id === row.student_fee_id);
                    const fee = head?.student_fees;
                    if (!fee) continue;
                    const isArrear = fee.fee_date
                        && original.fee_date
                        && new Date(fee.fee_date) < new Date(original.fee_date);
                    if (isArrear) arrears = arrears.add(row.net_amount);
                }
                return arrears;
            };

            const paidArrears = getArrearTotal(paidHeadRows);
            const unpaidArrears = getArrearTotal(unpaidHeadRows);

            // ── Step 6: Create the two new vouchers.
            const paid = await tx.vouchers.create({
                data: {
                    ...commonFields,
                    issue_date: original.issue_date,
                    due_date: original.due_date,
                    validity_date: original.validity_date,
                    status: 'PAID',
                    total_payable_before_due: paidTotal,
                    total_payable_after_due: paidTotal,
                    total_arrears: paidArrears,
                    split_parent_id: original.id,
                } as any,
            });
            await tx.vouchers.update({
                where: { id: paid.id },
                data: { voucher_number: voucherNumberFor(paid.id, targetFeeDate ? new Date(targetFeeDate) : new Date(original.issue_date), await splitBankName(original.bank_account_id)) } as any,
            });

            // The BALANCE voucher carries the shared issuance settings resolved
            // above (bank / late fee / reprint fee / hold-for-release). The PAID
            // receipt above intentionally keeps `...commonFields` untouched.
            const unpaid = await tx.vouchers.create({
                data: {
                    ...commonFields,
                    bank_account_id: balanceBankAccountId,
                    late_fee_charge: balanceLateFeeCharge,
                    issue_date: issueDate,
                    due_date: dueDate,
                    validity_date: validityDate,
                    status: 'UNPAID',
                    // Reprint fee is folded into BOTH totals here (mirrors create()).
                    // Arrear surcharges are added later in Step 8c; when they are,
                    // that block re-adds balanceReprintAmount so it is not dropped.
                    total_payable_before_due: unpaidTotal.add(balanceReprintAmount),
                    total_payable_after_due: unpaidTotal.add(lateFeeVal).add(balanceReprintAmount),
                    total_arrears: unpaidArrears,
                    // Both, like create(): the PDF prints the reprint line only when
                    // reprint_fee_charge is set, so the amount alone left an
                    // unexplained Rs 100 in the challan's total.
                    reprint_fee_charge: balanceReprintCharge,
                    reprint_fee_amount: balanceReprintCharge ? balanceReprintAmount : null,
                    pay_immediately: payImmediate,
                    pay_immediately_repeat: payImmediateRepeat,
                    // TAFSD-419: a PAY IMMEDIATELY balance is always REVISED; any other
                    // balance only when the issuer asks for it.
                    is_revised: stampFlags.revised && (payImmediate || dto.is_revised === true),
                    // A new voucher of its own — it inherits none of the original's
                    // issuance traits (see CLAUDE.md). It wasn't produced by the
                    // original's bulk job, and it is released now (or held) exactly
                    // like a single-issued voucher: create() sets
                    // `requires_release ? null : new Date()` and no released_by.
                    bulk_voucher_job_id: null,
                    released_to_parent_at: holdBalance ? null : new Date(),
                    released_by: null,
                    split_parent_id: original.id,
                } as any,
            });
            await tx.vouchers.update({
                where: { id: unpaid.id },
                data: { voucher_number: voucherNumberFor(unpaid.id, targetFeeDate ? new Date(targetFeeDate) : issueDate, await splitBankName(balanceBankAccountId)) } as any,
            });

            // ── Step 7: Create voucher_heads.
            //    description_prefix is ALWAYS sourced from student_fees — either directly
            //    (PAID/ISSUED rows) or via splitReplacement (newly split rows).
            await tx.voucher_heads.createMany({
                data: paidHeadRows.map((row) => ({
                    voucher_id: paid.id,
                    student_fee_id: resolveSfId(row.student_fee_id, 'paid'),
                    discount_amount: row.discount_amount,
                    discount_label: row.discount_label,
                    net_amount: row.net_amount,
                    amount_deposited: row.amount_deposited,
                    balance: row.balance,
                    description_prefix: resolvePrefix(row, 'paid'),   // ← always from SF
                    scholarship_amount: row.scholarship_amount,
                    scholarship_label: row.scholarship_label,
                } as any)),
            });

            await tx.voucher_heads.createMany({
                data: unpaidHeadRows.map((row) => ({
                    voucher_id: unpaid.id,
                    student_fee_id: resolveSfId(row.student_fee_id, 'unpaid'),
                    discount_amount: row.discount_amount,
                    discount_label: row.discount_label,
                    net_amount: row.net_amount,
                    amount_deposited: row.amount_deposited,
                    balance: row.balance,
                    description_prefix: resolvePrefix(row, 'unpaid'),  // ← always from SF
                    scholarship_amount: row.scholarship_amount,
                    scholarship_label: row.scholarship_label,
                } as any)),
            });

            // ── Step 8: Classify and (re)create arrear surcharge rows on the correct
            //    side, symmetric to the fee-head treatment above. voucher_arrear_surcharges
            //    support partial payment (amount_paid increments independently of `amount`
            //    — see recordDeposit's surcharge_allocations handling), so a forward-copy
            //    -only approach is lossy: it drops waived rows entirely and discards
            //    payment history on consumed/partial ones. Each new row's id is captured
            //    immediately (via .create, not createMany) so surchargeLineage can drive
            //    the re-link pass below.
            const originalSurcharges: any[] = (original as any).voucher_arrear_surcharges ?? [];
            const surchargeLineage = new Map<number, { side: 'paid' | 'unpaid'; newSurchargeId: number }>();

            // Tracks every surcharge row landing on each side so the new vouchers'
            // own surcharge_waived flag can be derived afterwards (Step 8b) instead
            // of defaulting to false regardless of the rows actually on them.
            const sideSurchargeFlags: Record<'paid' | 'unpaid', { waived: boolean; waived_by: string | null }[]> = {
                paid: [],
                unpaid: [],
            };

            // Accumulate the active (non-waived) surcharge `amount` landing on each side
            // so the vouchers' total_payable_before/after_due can be corrected below —
            // total_payable_before_due/after_due were created from fee heads only
            // (paidTotal/unpaidTotal) and would otherwise drop every arrear surcharge.
            // Mirrors the create path, where activeSurchargeTotal is folded into the
            // before-due total. Waived rows are excluded (they are forgiven, not payable).
            const sideSurchargeBeforeDue: Record<'paid' | 'unpaid', Prisma.Decimal> = {
                paid: new Prisma.Decimal(0),
                unpaid: new Prisma.Decimal(0),
            };

            // PAID receipt: whatever part of each original surcharge was actually
            // collected travels to it with its payment history (so Step 9 can re-link
            // the allocations that funded it). A fully consumed row moves whole; a
            // partially consumed one moves as a paid portion of `amount_paid`. Waived
            // and untouched rows collected nothing and never reach the receipt.
            for (const s of originalSurcharges) {
                const amount = new Prisma.Decimal(s.amount || 0);
                const amountPaid = new Prisma.Decimal(s.amount_paid || 0);
                if (s.waived || amountPaid.lte(0)) continue;

                const rowAmount = Prisma.Decimal.min(amount, amountPaid);
                const created = await (tx as any).voucher_arrear_surcharges.create({
                    data: {
                        voucher_id: paid.id,
                        arrear_fee_date: s.arrear_fee_date,
                        arrear_month: s.arrear_month,
                        arrear_year: s.arrear_year,
                        amount: rowAmount,
                        amount_paid: amountPaid,
                        waived: false,
                        waived_by: null,
                    },
                });
                surchargeLineage.set(s.id, { side: 'paid', newSurchargeId: created.id });
                sideSurchargeFlags.paid.push({ waived: false, waived_by: null });
                sideSurchargeBeforeDue.paid = sideSurchargeBeforeDue.paid.add(rowAmount);
            }

            // BALANCE voucher: its own surcharges, never the original's — see
            // splitBalanceSurcharges(). Waived only if the split form's Charge/Waive
            // toggle says so (dto.waive_surcharge), exactly as on single issuance.
            const balanceSurcharges = splitBalanceSurcharges(
                unpaidHeadRows.map((row) => ({
                    student_fees: sortedHeads.find((h) => h.student_fee_id === row.student_fee_id)?.student_fees ?? null,
                    net_amount: row.net_amount,
                })),
                originalSurcharges,
                targetFeeDate ? new Date(targetFeeDate) : null,
            );
            for (const s of balanceSurcharges) {
                await (tx as any).voucher_arrear_surcharges.create({
                    data: {
                        voucher_id: unpaid.id,
                        ...s,
                        amount_paid: new Prisma.Decimal(0),
                        waived: waiveBalanceSurcharge,
                        waived_by: waiveBalanceSurcharge ? surchargeWaivedBy : null,
                    },
                });
                sideSurchargeFlags.unpaid.push({
                    waived: waiveBalanceSurcharge,
                    waived_by: waiveBalanceSurcharge ? surchargeWaivedBy : null,
                });
                if (!waiveBalanceSurcharge) {
                    sideSurchargeBeforeDue.unpaid = sideSurchargeBeforeDue.unpaid.add(s.amount);
                }
            }

            // ── Step 8b: Set surcharge_waived on each new voucher from the rows it
            //    actually ended up with — not left at the schema default (false)
            //    regardless of outcome. A side is "waived" only if it has at least
            //    one surcharge row and every one of them is waived.
            for (const side of ['paid', 'unpaid'] as const) {
                const flags = sideSurchargeFlags[side];
                if (flags.length === 0) continue;
                const allWaived = flags.every(f => f.waived);
                const waivedBy = allWaived ? (flags.find(f => f.waived_by)?.waived_by ?? null) : null;
                await tx.vouchers.update({
                    where: { id: side === 'paid' ? paid.id : unpaid.id },
                    data: { surcharge_waived: allWaived, surcharge_waived_by: waivedBy } as any,
                });
            }

            // ── Step 8c: Fold the per-side arrear surcharges into the payable totals.
            //    Step 6 created both vouchers with totals derived from fee heads only
            //    (paidTotal/unpaidTotal); the arrear surcharges classified above must be
            //    added so the printed challan shows fees + surcharges (matching the create
            //    path's totalBeforeDueWithSurcharge). On the PAID side both columns get
            //    the same bump here; the due-date late fee gap is applied just below
            //    from late_fee_deposited (splitPaidPayableTotals / TAFSD-285).
            if (sideSurchargeBeforeDue.paid.gt(0)) {
                const { beforeDue } = splitPaidPayableTotals(
                    paidTotal,
                    sideSurchargeBeforeDue.paid,
                    new Prisma.Decimal(0),
                );
                await tx.vouchers.update({
                    where: { id: paid.id },
                    data: {
                        total_payable_before_due: beforeDue,
                        total_payable_after_due: beforeDue,
                    } as any,
                });
            }
            if (sideSurchargeBeforeDue.unpaid.gt(0)) {
                // Re-add balanceReprintAmount: this overwrites the totals set at
                // create() time, which already included the reprint fee.
                const unpaidBeforeDue = unpaidTotal
                    .add(sideSurchargeBeforeDue.unpaid)
                    .add(balanceReprintAmount);
                await tx.vouchers.update({
                    where: { id: unpaid.id },
                    data: {
                        total_payable_before_due: unpaidBeforeDue,
                        total_payable_after_due: unpaidBeforeDue.add(lateFeeVal),
                    } as any,
                });
            }

            // ── Step 9: Re-link every live deposit_allocations row so its voucher_id
            //    (and, for surcharges, surcharge_id) points at whichever new voucher now
            //    owns the underlying student_fee / surcharge. Both reverseDeposit and
            //    clearDeposit trust deposit_allocations.voucher_id as ground truth — if
            //    this invariant breaks, reversing a deposit after a split corrupts data
            //    (resurrected "ghost" vouchers, or vouchers permanently stuck PAID).
            //    feeLineage/surchargeLineage are comprehensive — built from the very same
            //    arrays used to create the new heads/surcharges — so this single pass
            //    supersedes the old narrow `paidSfIds`-only re-link, which silently missed
            //    every originally-PAID head and EVERY surcharge allocation (surcharges have
            //    student_fee_id=null and can never match a student_fee_id-keyed filter).
            for (const side of ['paid', 'unpaid'] as const) {
                const targetVoucherId = side === 'paid' ? paid.id : unpaid.id;

                const feeIdsForSide = new Set<number>();
                for (const [oldId, lineage] of feeLineage) {
                    if (lineage.side !== side) continue;
                    feeIdsForSide.add(oldId);
                    feeIdsForSide.add(lineage.newStudentFeeId);
                }
                if (feeIdsForSide.size > 0) {
                    await tx.deposit_allocations.updateMany({
                        where: { voucher_id: voucherId, student_fee_id: { in: [...feeIdsForSide] } },
                        data: { voucher_id: targetVoucherId },
                    });
                }

                for (const [oldSurchargeId, lineage] of surchargeLineage) {
                    if (lineage.side !== side) continue;
                    await tx.deposit_allocations.updateMany({
                        where: { voucher_id: voucherId, surcharge_id: oldSurchargeId },
                        data: { voucher_id: targetVoucherId, surcharge_id: lineage.newSurchargeId },
                    });
                }
            }

            // Late-fee allocations (student_fee_id=null, surcharge_id=null, type=LATE_FEE)
            // represent a flat charge already paid against this voucher — not tied to any
            // single head — so they (and the cached late_fee_deposited total) travel with
            // the settled/paid side as a unit. Mirror create()/recordDeposit: before_due
            // stays fees (+ paid arrear surcharges from Step 8c); after_due = before + the
            // late fee actually collected. Without that gap the PAID receipt prints only
            // the fee total and hides the LATE PAYMENT SURCHARGE line (TAFSD-285 —
            // agreed layout 99,000 / surcharge 1,000 / 100,000). When nothing was
            // deposited, before === after and pdfLateFeeAmount correctly prints 0 (#232).
            const lateFeeDeposited = new Prisma.Decimal((original as any).late_fee_deposited ?? 0);
            if (lateFeeDeposited.gt(0)) {
                await tx.deposit_allocations.updateMany({
                    where: { voucher_id: voucherId, type: 'LATE_FEE' },
                    data: { voucher_id: paid.id },
                });
                const { beforeDue, afterDue } = splitPaidPayableTotals(
                    paidTotal,
                    sideSurchargeBeforeDue.paid,
                    lateFeeDeposited,
                );
                await tx.vouchers.update({
                    where: { id: paid.id },
                    data: {
                        late_fee_deposited: lateFeeDeposited,
                        // before_due was already set in Step 6 / 8c; only the after-due
                        // gap needs writing here (and late_fee_deposited itself).
                        total_payable_before_due: beforeDue,
                        total_payable_after_due: afterDue,
                    } as any,
                });
            }

            // ── Sweep safety net: validate the invariant directly instead of trusting the
            //    bookkeeping above. In steady state this finds nothing. If it finds rows, a
            //    status branch (or surcharge disposition) was added without registering
            //    lineage — log loudly, self-heal what's discoverable, and abort rather than
            //    silently void a voucher that live payment history still depends on. Modeled
            //    on _destroyVoucherInTx's "idempotent — clearDeposit may have already done
            //    this" defense-in-depth philosophy.
            const stragglers = await tx.deposit_allocations.findMany({ where: { voucher_id: voucherId } });
            if (stragglers.length > 0) {
                this.logger.warn(
                    `splitPartiallyPaid: ${stragglers.length} deposit_allocations row(s) still ` +
                    `reference voucher #${voucherId} after re-link (about to be voided) — self-healing.`,
                );
                for (const alloc of stragglers) {
                    if (alloc.student_fee_id != null) {
                        const head = await tx.voucher_heads.findFirst({
                            where: { student_fee_id: alloc.student_fee_id, voucher_id: { in: [paid.id, unpaid.id] } },
                            select: { voucher_id: true },
                        });
                        if (head) {
                            await tx.deposit_allocations.update({ where: { id: alloc.id }, data: { voucher_id: head.voucher_id } });
                            continue;
                        }
                    }
                    // Surcharge allocations can't be discovered post-hoc: splitting always
                    // mints fresh voucher_arrear_surcharges rows, so the old surcharge_id has
                    // no queryable new home outside the surchargeLineage map built above — if
                    // we're here, that map is incomplete and must be fixed, not papered over.
                    throw new BadRequestException(
                        `splitPartiallyPaid: could not resolve deposit_allocation #${alloc.id} ` +
                        `(student_fee_id=${alloc.student_fee_id}, surcharge_id=${alloc.surcharge_id}, type=${alloc.type}) ` +
                        `to either split voucher — aborting to avoid orphaning live payment history.`,
                    );
                }
            }

            // ── Step 10: Void the original voucher.
            await tx.vouchers.update({
                where: { id: voucherId },
                data: { status: 'VOID' },
            });

            // ── Step 11 (DO_NOT_ISSUE): run the full split — paid receipt, fee-row
            //    split, deposit re-link, original voided — but discard the balance
            //    voucher itself. The split-created BALANCE student_fees rows go back
            //    to NOT_ISSUED so a later voucher run bills them normally. Nothing
            //    that carries live payment history is removed: the balance voucher
            //    only ever holds zero-deposit heads / untouched surcharge rows
            //    (all deposits were re-linked to the paid side in Step 9), which
            //    the guard below asserts before deleting.
            if (!issueBalance) {
                const strayBalanceAllocs = await tx.deposit_allocations.count({
                    where: { voucher_id: unpaid.id },
                });
                if (strayBalanceAllocs > 0) {
                    throw new BadRequestException(
                        `splitPartiallyPaid: balance voucher #${unpaid.id} unexpectedly holds ` +
                        `${strayBalanceAllocs} deposit allocation(s); cannot discard it for ` +
                        `DO_NOT_ISSUE without orphaning payment history — aborting.`,
                    );
                }
                await tx.voucher_heads.deleteMany({ where: { voucher_id: unpaid.id } });
                await (tx as any).voucher_arrear_surcharges.deleteMany({
                    where: { voucher_id: unpaid.id },
                });
                await tx.vouchers.delete({ where: { id: unpaid.id } });

                // Every non-discount student_fees row that would have landed on the
                // balance voucher goes back to NOT_ISSUED so a later voucher run
                // bills it. Covers BOTH the split-created balance rows (Case A,
                // updated in-place to ISSUED above) and any Case B ISSUED rows that
                // were routed to the unpaid side. Discount rows keep their status —
                // they are consumed against the fee, not "issued" on their own.
                const discountSfIds = new Set(
                    sortedHeads
                        .filter((h) => h.student_fees?.status === 'DISCOUNT' || (h.student_fees as any)?.is_discount === true)
                        .map((h) => h.student_fee_id),
                );
                const balanceRowIds = Array.from(
                    new Set(
                        unpaidHeadRows
                            .filter((r) => !discountSfIds.has(r.student_fee_id))
                            .map((r) => {
                                const rep = splitReplacement.get(r.student_fee_id);
                                return rep ? rep.unpaidId : r.student_fee_id;
                            }),
                    ),
                );
                if (balanceRowIds.length > 0) {
                    await tx.student_fees.updateMany({
                        where: { id: { in: balanceRowIds }, status: 'ISSUED' },
                        data: { status: 'NOT_ISSUED' },
                    });
                }

                return { paidVoucher: paid, unpaidVoucher: null as any };
            }

            return { paidVoucher: paid, unpaidVoucher: unpaid };

        }, { timeout: 30000 });

        // When balance_disposition === 'DO_NOT_ISSUE' the transaction returns a
        // null unpaidVoucher — the split ran, but there is no balance voucher to
        // render, release or notify for. Everything unpaid-side below is guarded.
        const hasBalanceVoucher = !!unpaidVoucher;

        // ── Generate and upload PDFs (outside transaction to avoid timeout) ────────
        const paidFull = await this.prisma.vouchers.findUnique({ where: { id: paidVoucher.id }, include: VOUCHER_INCLUDE });
        const pData = await this.prepareVoucherPdfData(paidFull, true);
        await this.ensureVoucherGenerationMeta(paidVoucher.id, paidFull!, undefined, pData.voucherData);
        const pBuf = await this.pdfService.generateVoucherPdf(pData.voucherData);
        const pUrl = await this.storage.upload(pData.key, pBuf);

        await this.prisma.vouchers.update({
            where: { id: paidVoucher.id },
            data: {
                pdf_url: pUrl,
                // This child is born PAID, so its receipt is final the moment
                // it renders — freeze it here rather than waiting for someone
                // to download it. No write-once guard needed: the row was
                // created inside the transaction above, so these are null.
                paid_pdf_url: pUrl,
                paid_pdf_filename: pData.filename,
                paid_pdf_generated_at: new Date(),
            },
        });

        let uUrl: string | null = null;
        let uData: Awaited<ReturnType<typeof this.prepareVoucherPdfData>> | null = null;
        if (hasBalanceVoucher) {
            const unpaidFull = await this.prisma.vouchers.findUnique({ where: { id: unpaidVoucher.id }, include: VOUCHER_INCLUDE });
            uData = await this.prepareVoucherPdfData(unpaidFull, false);
            await this.ensureVoucherGenerationMeta(unpaidVoucher.id, unpaidFull!, undefined, uData.voucherData);
            const uBuf = await this.pdfService.generateVoucherPdf(uData.voucherData);
            uUrl = await this.storage.upload(uData.key, uBuf);
            await this.prisma.vouchers.update({ where: { id: unpaidVoucher.id }, data: { pdf_url: uUrl } });
        }

        // ── Instant "voucher issued" push for the balance voucher ─────────────
        // Only for balance_disposition === 'ISSUE_AND_NOTIFY' (see notifyBalance).
        // ISSUE_AND_HOLD defers the push to release time; ISSUE_AND_RELEASE and
        // DO_NOT_ISSUE never fire one. Historically the split notified nobody, so
        // an omitted disposition (defaulting to ISSUE_AND_NOTIFY) is a deliberate
        // behaviour change requested for the shared-settings work.
        if (hasBalanceVoucher && notifyBalance) {
            this.voucherNotificationService
                .sendVoucherIssuedNotification(unpaidVoucher.id)
                .catch((err) =>
                    this.logger.error(
                        `[Voucher ${unpaidVoucher.id}] split balance voucher issued-notification failed: ${(err as Error).message}`,
                    ),
                );
        }

        try {
            const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
            const monthLabel = original.month ? months[original.month - 1] : null;

            const paidAmtStr = paidVoucher.total_payable_before_due ? `Rs. ${Number(paidVoucher.total_payable_before_due).toLocaleString()}` : 'N/A';
            const paidIssueStr = paidVoucher.issue_date ? new Date(paidVoucher.issue_date).toLocaleDateString('en-PK', { day: 'numeric', month: 'short', year: 'numeric' }) : 'N/A';

            const originalAmtStr = original.total_payable_before_due ? `Rs. ${Number(original.total_payable_before_due).toLocaleString()}` : 'N/A';
            const originalIssueStr = original.issue_date ? new Date(original.issue_date).toLocaleDateString('en-PK', { day: 'numeric', month: 'short', year: 'numeric' }) : 'N/A';

            const dispositionLabel =
                disposition === 'DO_NOT_ISSUE'
                    ? 'balance NOT issued (left NOT_ISSUED for a later run)'
                    : disposition === 'ISSUE_AND_HOLD'
                        ? 'balance held for release'
                        : disposition === 'ISSUE_AND_RELEASE'
                            ? 'balance issued, parents not notified'
                            : 'balance issued, parents notified';
            const surchargeLabel = waiveBalanceSurcharge ? ' | balance arrear surcharge WAIVED' : '';

            const voidNote = [
                hasBalanceVoucher
                    ? `Voucher #${voucherId} split into PAID #${paidVoucher.id} and UNPAID #${unpaidVoucher.id} and marked VOID.`
                    : `Voucher #${voucherId} split — PAID #${paidVoucher.id} created, balance left unissued — and marked VOID.`,
                `Disposition: ${dispositionLabel}${surchargeLabel}`,
                `Original Amount: ${originalAmtStr}`,
                `Original Issue Date: ${originalIssueStr}`,
                monthLabel ? `Month: ${monthLabel}` : null,
                original.academic_year ? `AY: ${original.academic_year}` : null,
            ].filter(Boolean).join(' | ');

            const paidNote = [
                `Paid Voucher #${paidVoucher.id} created from split of Voucher #${voucherId}.`,
                `Amount: ${paidAmtStr}`,
                `Issue Date: ${paidIssueStr}`,
                monthLabel ? `Month: ${monthLabel}` : null,
                paidVoucher.academic_year ? `AY: ${paidVoucher.academic_year}` : null,
            ].filter(Boolean).join(' | ');

            const auditWrites = [
                this.auditLogs.log({
                    entity_type: 'VOUCHER',
                    entity_id: String(voucherId),
                    action: 'UPDATED',
                    field: 'status',
                    old_value: 'PARTIALLY_PAID',
                    new_value: 'VOID',
                    changed_by: changedBy,
                    student_id: original.student_id,
                    note: voidNote,
                }),
                this.auditLogs.log({
                    entity_type: 'VOUCHER',
                    entity_id: String(paidVoucher.id),
                    action: 'CREATED',
                    changed_by: changedBy,
                    student_id: original.student_id,
                    note: paidNote,
                }),
            ];

            if (hasBalanceVoucher) {
                const unpaidAmtStr = unpaidVoucher.total_payable_before_due ? `Rs. ${Number(unpaidVoucher.total_payable_before_due).toLocaleString()}` : 'N/A';
                const unpaidIssueStr = unpaidVoucher.issue_date ? new Date(unpaidVoucher.issue_date).toLocaleDateString('en-PK', { day: 'numeric', month: 'short', year: 'numeric' }) : 'N/A';
                const unpaidNote = [
                    `Balance Voucher #${unpaidVoucher.id} created from split of Voucher #${voucherId}.`,
                    `Amount: ${unpaidAmtStr}`,
                    `Issue Date: ${unpaidIssueStr}`,
                    `Disposition: ${dispositionLabel}${surchargeLabel}`,
                    monthLabel ? `Month: ${monthLabel}` : null,
                    unpaidVoucher.academic_year ? `AY: ${unpaidVoucher.academic_year}` : null,
                ].filter(Boolean).join(' | ');
                auditWrites.push(
                    this.auditLogs.log({
                        entity_type: 'VOUCHER',
                        entity_id: String(unpaidVoucher.id),
                        action: 'CREATED',
                        changed_by: changedBy,
                        student_id: original.student_id,
                        note: unpaidNote,
                    }),
                );
            }

            await Promise.all(auditWrites);
        } catch (logErr) {
            this.logger.error(`Failed to write audit logs for split voucher: ${(logErr as Error).message}`);
        }

        return {
            paid_voucher_id: paidVoucher.id,
            unpaid_voucher_id: unpaidVoucher?.id ?? null,
            paid_pdf_url: pUrl,
            unpaid_pdf_url: uUrl,
            // Each child is keyed off its OWN fee_date, which for the balance
            // child is frequently not the original voucher's — so callers must
            // use these rather than rebuilding a name from the parent voucher.
            paid_pdf_filename: pData.filename,
            unpaid_pdf_filename: uData?.filename ?? null,
            balance_disposition: disposition,
        };
    }

    /**
     * Adapts a raw voucher_heads row (with its student_fees/fee_types relation
     * already loaded by VOUCHER_INCLUDE) into the shared voucher-head-order
     * input shape. Used by normalizeVoucher to enforce the one fixed
     * group-by-fee-type / priority / target-month rule everywhere heads render.
     */
    private toOrderableVoucherHead(
        h: any,
        voucher: any,
        classTerms?: ReadonlyMap<number, number>,
    ): OrderableHead<any> {
        const fee = h.student_fees;
        return {
            ref: h,
            headId: h.id ?? null,
            feeTypeId: fee?.fee_type_id ?? null,
            priorityOrder: fee?.fee_types?.priority_order ?? null,
            targetMonth: fee?.target_month ?? null,
            academicYear: fee?.academic_year ?? null,
            term: termOfHead(fee, { classId: voucher.class_id, classTerms }),
            isDiscount: fee?.is_discount === true,
        };
    }

    private normalizeVoucher(voucher: any, classTerms?: ReadonlyMap<number, number>) {
        if (!voucher) return null;

        // The months actually being billed, consolidated into ranges — same string
        // the challan PDF prints under "FOR MONTH(S) OF". Clients must render this
        // rather than deriving a month from vouchers.month, which names at most one
        // month of a multi-month voucher and is often null. See buildVoucherMonthsLabel.
        const monthsLabel = buildVoucherMonthsLabel(voucher.voucher_heads, {
            month: voucher.month,
            feeDate: voucher.fee_date,
            classId: voucher.class_id,
        });

        // VOID is a manual override (superseded voucher) — never recalculate it.
        // PAID is also definitional — hardcoded by deposit flow or split transaction.
        // WAIVED is a manual write-off (see waiveVoucher) — only un-waive restores it.
        // Re-deriving it from student_fees breaks split vouchers where a head only
        // covers a *portion* of the underlying student_fee amount.
        //
        // EXPIRED is NOT terminal here (TAFSD-581). It is a live voucher whose
        // validity window closed, and recordDeposit still accepts deposits on it,
        // so it needs the same derived balances as OVERDUE. It used to take this
        // early return, which attached no total_balance / total_discount_unapplied:
        // the deposit page then fell back to summing the heads and skipped any
        // attached discount, asking for the gross amount. Voucher 14176 printed
        // Rs 233,943 after due, the deposit page asked for Rs 273,599, and that is
        // what was recorded; the Rs 39,656 discount was never used. Its status is
        // still kept as EXPIRED below — the validity-date cron set it and it must
        // not be overridden back to OVERDUE.
        if (
            voucher.status === 'VOID' ||
            voucher.status === 'PAID' ||
            voucher.status === 'WAIVED'
        ) {
            const getAcademicMonthIndex = (m: number) => m >= 8 ? m - 8 : m + 4;
            const mappedHeads = (voucher.voucher_heads || []).map((h: any) => {
                const fee = h.student_fees;
                // Surcharges no longer appear in voucher_heads.
                if (!fee) return { ...h, isArrear: false, isSurcharge: false };

                const feeMonth = fee.month ?? fee.target_month;
                const feeYear = fee.academic_year || '';
                const voucherMonth = voucher.month;
                const voucherYear = voucher.academic_year || '';
                const isSurchargeTotal = false; // surcharges live in voucher_arrear_surcharges now
                let isArrear = false;

                const feeDateStr = fee.fee_date ? new Date(fee.fee_date).toISOString().slice(0, 10) : null;
                const voucherDateStr = voucher.fee_date ? new Date(voucher.fee_date).toISOString().slice(0, 10) : null;
                const sameFeeDate = feeDateStr && voucherDateStr && feeDateStr === voucherDateStr;

                if (!sameFeeDate) {
                    if (isSurchargeTotal) {
                        isArrear = true;
                    } else if (feeYear && voucherYear && feeMonth != null && voucherMonth != null) {
                        if (feeYear < voucherYear) {
                            isArrear = true;
                        } else if (feeYear === voucherYear) {
                            if (getAcademicMonthIndex(feeMonth) < getAcademicMonthIndex(voucherMonth)) {
                                isArrear = true;
                            }
                        }
                    }

                    if (!isArrear && fee.fee_date && voucher.fee_date) {
                        isArrear = new Date(fee.fee_date) < new Date(voucher.fee_date);
                    }
                }

                const isInstallment = !!fee.installment_id;
                const hasInstallmentMerged = !!fee.bundle_id &&
                    (fee.student_fee_bundles?.student_fees?.some((sf: any) => !!sf.installment_id) ?? false);

                return {
                    ...h,
                    isArrear,
                    is_arrear: isArrear,
                    isSurcharge: isSurchargeTotal,
                    is_surcharge: isSurchargeTotal,
                    is_installment: isInstallment,
                    has_installment_merged: hasInstallmentMerged
                };
            });
            const orderedMappedHeads = orderVoucherHeads(
                mappedHeads.map((h: any) => this.toOrderableVoucherHead(h, voucher, classTerms)),
            );
            return { ...voucher, voucher_heads: orderedMappedHeads, months_label: monthsLabel };
        }

        const originalHeads: any[] = voucher.voucher_heads || [];
        const updatedHeads: any[] = [];
        let totalRemHeads = new Prisma.Decimal(0);
        let anyHeadPaidSomewhere = false;
        // How much of this voucher's attached discount(s) hasn't yet been consumed
        // by applyDiscountCreditInTx — subtracted from the live balance below so
        // total_balance (what the deposit UI asks for) is net-of-discount. amount_paid
        // on a discount row is stored positive and only ever moves via that helper /
        // syncDiscountHeadsAmountPaidInTx, never by a cash deposit against the row itself.
        let totalUnappliedDiscount = new Prisma.Decimal(0);

        this.logger.debug(`Normalizing Voucher #${voucher.id} (DB Status: ${voucher.status})`);

        for (const h of originalHeads) {
            const fee = h.student_fees;
            if (!fee) {
                const bal = new Prisma.Decimal(h.balance ?? 0);
                totalRemHeads = totalRemHeads.add(bal);
                updatedHeads.push(h);
                continue;
            }

            // Discount rows (is_discount=true) have net_amount<0 and balance=0.
            // They reduce total_payable at voucher creation time and must never be
            // counted in totalRemHeads — doing so would add the discount amount as
            // positive debt instead of subtracting it. Their still-unconsumed
            // capacity is tracked separately (totalUnappliedDiscount) and subtracted
            // from the live balance further down.
            if (fee.is_discount) {
                const capacity = new Prisma.Decimal(fee.amount ?? 0);
                const consumed = new Prisma.Decimal(fee.amount_paid ?? 0);
                totalUnappliedDiscount = totalUnappliedDiscount.add(
                    Prisma.Decimal.max(capacity.sub(consumed), new Prisma.Decimal(0)),
                );
                updatedHeads.push({
                    ...h,
                    balance: '0',
                    isArrear: false,
                    is_arrear: false,
                    isSurcharge: false,
                    is_surcharge: false,
                    is_installment: false,
                    has_installment_merged: false,
                });
                continue;
            }

            // Waived rows are a permanent write-off riding on a *mixed* voucher
            // (some heads charged, some written off — a wholly-waived voucher
            // never reaches this loop, it takes the status early-return above).
            // student_fees.amount is still the full charge and amount_paid is 0,
            // so the generic branch below would bill it: the head would carry its
            // whole amount into totalRemHeads, inflating total_balance AND making
            // allHeadsPaid unreachable, so the voucher could never settle to PAID
            // no matter how much was collected against the heads that are real.
            // Excluded here exactly as discount rows are, and reported at zero.
            if (h.waived === true || fee.status === 'WAIVED') {
                updatedHeads.push({
                    ...h,
                    balance: '0',
                    isArrear: false,
                    is_arrear: false,
                    isSurcharge: false,
                    is_surcharge: false,
                    is_installment: false,
                    has_installment_merged: false,
                });
                continue;
            }

            // student_fees is the SINGLE SOURCE OF TRUTH for amounts and paid state.
            const canonicalAmount = new Prisma.Decimal(fee.amount ?? fee.amount_before_discount ?? 0);
            const totalPaidOnFee = new Prisma.Decimal(fee.amount_paid ?? 0);
            const headRem = Prisma.Decimal.max(canonicalAmount.sub(totalPaidOnFee), new Prisma.Decimal(0));

            this.logger.debug(`  Head #${h.id}: SF Amount=${canonicalAmount}, SF Paid=${totalPaidOnFee} => Derived Balance=${headRem}`);

            // Use the head's own amount_deposited, NOT student_fees.amount_paid.
            // student_fees.amount_paid is a GLOBAL counter — it is also non-zero on the
            // balance voucher's heads after a split, which would falsely flag it as
            // PARTIALLY_PAID even though this specific head never received a deposit.
            if (new Prisma.Decimal(h.amount_deposited ?? 0).gt(0)) anyHeadPaidSomewhere = true;
            totalRemHeads = totalRemHeads.add(headRem);

            const feeMonth = fee.month ?? fee.target_month;
            const feeYear = fee.academic_year || '';
            const voucherMonth = voucher.month;
            const voucherYear = voucher.academic_year || '';
            // Surcharges no longer appear in voucher_heads — always false here.
            const isSurchargeTotal = false;
            let isArrear = false;

            const getAcademicMonthIndex = (m: number) => m >= 8 ? m - 8 : m + 4;

            const feeDateStr = fee.fee_date ? new Date(fee.fee_date).toISOString().slice(0, 10) : null;
            const voucherDateStr = voucher.fee_date ? new Date(voucher.fee_date).toISOString().slice(0, 10) : null;
            const sameFeeDate = feeDateStr && voucherDateStr && feeDateStr === voucherDateStr;

            if (!sameFeeDate) {
                if (feeYear && voucherYear && feeMonth != null && voucherMonth != null) {
                    if (feeYear < voucherYear) {
                        isArrear = true;
                    } else if (feeYear === voucherYear) {
                        const feeMonthIdx = getAcademicMonthIndex(feeMonth);
                        const voucherMonthIdx = getAcademicMonthIndex(voucherMonth);
                        if (feeMonthIdx < voucherMonthIdx) {
                            isArrear = true;
                        }
                    }
                }
                if (!isArrear && fee.fee_date && voucher.fee_date) {
                    isArrear = new Date(fee.fee_date) < new Date(voucher.fee_date);
                }
            }

            const isInstallment = !!fee.installment_id;
            const hasInstallmentMerged = !!fee.bundle_id &&
                (fee.student_fee_bundles?.student_fees?.some((sf: any) => !!sf.installment_id) ?? false);

            // Overwrite stored balance with the canonical derived value and attach UI flags
            updatedHeads.push({
                ...h,
                balance: headRem.toString(), // Stringify for reliable JSON serialization
                isArrear,
                is_arrear: isArrear,
                isSurcharge: isSurchargeTotal,
                is_surcharge: isSurchargeTotal,
                is_installment: isInstallment,
                has_installment_merged: hasInstallmentMerged
            });
        }

        // ── sf totals (for frontend display) ────────────────────────────────────
        // For discount heads net_amount is already negative (stored as -discountAmount),
        // so using it directly gives the correct sign for every row.
        const isWrittenOff = (head: any) =>
            head.waived === true || head.student_fees?.status === 'WAIVED';
        const sfNetTotal = originalHeads.reduce(
            (sum, head) => isWrittenOff(head) ? sum : sum.add(
                head.student_fees?.is_discount
                    ? new Prisma.Decimal(head.net_amount ?? 0)
                    : new Prisma.Decimal(head.student_fees?.amount ?? head.net_amount ?? 0)
            ),
            new Prisma.Decimal(0),
        );
        const sfGrossTotal = originalHeads.reduce(
            (sum, head) => head.student_fees?.is_discount || isWrittenOff(head)
                ? sum  // discount rows are not part of gross fees; waived rows are written off
                : sum.add(new Prisma.Decimal(head.student_fees?.amount_before_discount ?? head.student_fees?.amount ?? head.net_amount ?? 0)),
            new Prisma.Decimal(0),
        );
        const sfDiscountTotal = sfGrossTotal.sub(sfNetTotal);

        // ── Late-fee surcharge ────────────────────────────────────────────────────
        const tAfter = new Prisma.Decimal((voucher as any).total_payable_after_due ?? 0);
        const tBefore = new Prisma.Decimal((voucher as any).total_payable_before_due ?? 0);
        const depLS = new Prisma.Decimal((voucher as any).late_fee_deposited ?? 0);
        const totalLS = Prisma.Decimal.max(tAfter.sub(tBefore), new Prisma.Decimal(0));
        const remLS = Prisma.Decimal.max(totalLS.sub(depLS), new Prisma.Decimal(0));

        const today = pktToday();
        const dueDate = dateOnly(voucher.due_date);
        const isOverdue = today > dueDate;
        const remOverall = isOverdue ? totalRemHeads.add(remLS) : totalRemHeads;
        // A discount never offsets a late payment surcharge — only subtract it from
        // the heads portion before adding remLS, so total_balance (what staff are
        // asked to actually collect) is net-of-discount without ever waiving a late
        // fee. Status derivation (allHeadsPaid, below) intentionally still uses the
        // raw totalRemHeads — a voucher only becomes PAID from a real deposit.
        const netTotalRemHeads = Prisma.Decimal.max(
            totalRemHeads.sub(totalUnappliedDiscount),
            new Prisma.Decimal(0),
        );
        const netRemOverall = isOverdue ? netTotalRemHeads.add(remLS) : netTotalRemHeads;

        this.logger.debug(`  Voucher #${voucher.id} Final Calculation: headRemTotal=${totalRemHeads}, remLS=${remLS}, isOverdue=${isOverdue} => remOverall=${remOverall}`);

        const surchargeItems = voucher.voucher_arrear_surcharges || [];
        const activeSurchargeItems = surchargeItems.filter((s: any) => !s.waived);
        const surchargeNetTotal = activeSurchargeItems.reduce(
            (sum: Prisma.Decimal, s: any) => sum.add(new Prisma.Decimal(s.amount || 0)),
            new Prisma.Decimal(0),
        );
        const surchargeDepTotal = activeSurchargeItems.reduce(
            (sum: Prisma.Decimal, s: any) => sum.add(new Prisma.Decimal(s.amount_paid || 0)),
            new Prisma.Decimal(0),
        );
        const surchargeRemTotal = Prisma.Decimal.max(surchargeNetTotal.sub(surchargeDepTotal), new Prisma.Decimal(0));

        // ── Compute status entirely from derived state ──────────────────────────
        let computedStatus: string;

        // Rule: A voucher is PAID if and only if:
        // 1. All main fee heads are fully paid (totalRemHeads <= 0)
        // 2. All arrear surcharges are fully paid (surchargeRemTotal <= 0)
        // 3. Late fee (if applicable) is fully paid (remLS <= 0)
        const allHeadsPaid = totalRemHeads.lte(0);
        const allSurchargesPaid = surchargeRemTotal.lte(0);
        const lateFeePaid = remLS.lte(0);

        const fullyPaid = allHeadsPaid && allSurchargesPaid && (isOverdue ? lateFeePaid : true);
        const anyDep = anyHeadPaidSomewhere || depLS.gt(0) || surchargeDepTotal.gt(0);

        if (fullyPaid) {
            computedStatus = 'PAID';
        } else if (anyDep) {
            computedStatus = 'PARTIALLY_PAID';
        } else if (isOverdue) {
            computedStatus = 'OVERDUE';
        } else {
            computedStatus = 'UNPAID';
        }

        this.logger.debug(`  Voucher #${voucher.id} Result: Computed Status=${computedStatus}`);

        const orderedUpdatedHeads = orderVoucherHeads(
            updatedHeads.map((h) => this.toOrderableVoucherHead(h, voucher, classTerms)),
        );

        return {
            ...voucher,
            voucher_heads: orderedUpdatedHeads,
            months_label: monthsLabel,
            sf_net_total: sfNetTotal.add(surchargeNetTotal).toFixed(2),
            sf_gross_total: sfGrossTotal.add(surchargeNetTotal).toFixed(2),
            sf_discount_total: sfDiscountTotal.toFixed(2),
            // EXPIRED is the cron's call (see the early return above): keep it
            // unless a deposit has actually settled the voucher.
            status: voucher.status === 'EXPIRED' && computedStatus !== 'PAID' ? 'EXPIRED' : computedStatus,
            // Add explicitly for frontend convenience
            surcharge_balance: surchargeRemTotal.toFixed(2),
            head_balance: totalRemHeads.toFixed(2),
            total_balance: (netRemOverall.add(surchargeRemTotal)).toFixed(2),
            total_discount_unapplied: totalUnappliedDiscount.toFixed(2),
            total_deposited: (updatedHeads.reduce((s, h) => s.add(new Prisma.Decimal(h.amount_deposited ?? 0)), new Prisma.Decimal(0)).add(depLS).add(surchargeDepTotal)).toFixed(2),
        };
    }

    // ─── Arrears ─────────────────────────────────────────────────────────────

    /**
     * Pure, synchronous version of computeArrears.
     *
     * Accepts rows that were already fetched from `student_fees` (including the
     * `fee_types` relation) and filters/groups them to produce the same shape as
     * `computeArrears`. Used by the bulk-voucher pipeline which prefetches all
     * candidate rows in one query instead of one query per student.
     *
     * The caller must supply only rows where:
     *   - student_id === the target student
     *   - fee_date < targetFeeDate
     *   - status NOT IN (PAID, DISCOUNT, WAIVED)
     *   - is_arrear_surcharge = false  AND  is_discount = false
     *
     * Those filters mirror the WHERE clause in computeArrears so results are
     * identical. create() re-derives authoritatively inside its own transaction —
     * this is only used to build orderedFeeIds / fee_lines for the outer call.
     */
    static deriveArrearsFromPrefetchedRows(
        rows: Array<{
            id: number;
            fee_date: Date | null;
            amount: any;
            amount_before_discount: any;
            amount_paid: any;
            academic_year: string | null;
            target_month: number | null;
            fee_types: { description: string } | null;
        }>,
        waiveSurcharge: boolean,
    ) {
        const out: any[] = [];
        let totalArrearsCount = new Prisma.Decimal(0);
        const arrearFeeIds: number[] = [];
        const distinctGroups = new Map<string, { date: Date; target_month: number; academic_year: string }>();

        for (const fee of rows) {
            const amount = new Prisma.Decimal(fee.amount ?? fee.amount_before_discount ?? 0);
            const paid = new Prisma.Decimal(fee.amount_paid ?? 0);
            const outstanding = amount.sub(paid);
            if (outstanding.lte(0)) continue;

            totalArrearsCount = totalArrearsCount.add(outstanding);
            arrearFeeIds.push(fee.id);

            const dateStr = fee.fee_date ? fee.fee_date.toISOString().split('T')[0] : 'undated';
            const groupKey = `${fee.academic_year}_${fee.target_month}`;
            if (fee.academic_year && fee.target_month != null && !distinctGroups.has(groupKey)) {
                distinctGroups.set(groupKey, {
                    date: fee.fee_date!,
                    target_month: fee.target_month,
                    academic_year: fee.academic_year,
                });
            }

            out.push({
                student_fee_id: fee.id,
                fee_type: fee.fee_types?.description ?? 'Unknown',
                fee_date: dateStr,
                amount: amount.toFixed(2),
                amount_paid: paid.toFixed(2),
                outstanding: outstanding.toFixed(2),
                target_month: fee.target_month,
                academic_year: fee.academic_year,
                isSurcharge: false,
            });
        }

        const surchargeGroups = Array.from(distinctGroups.values());
        const totalSurchargeValue = new Prisma.Decimal(surchargeGroups.length * 1000);

        if (!waiveSurcharge) {
            for (const group of surchargeGroups) {
                out.push({
                    student_fee_id: -1,
                    fee_type: 'Late Payment Surcharge',
                    fee_date: group.date.toISOString().split('T')[0],
                    amount: '1000.00',
                    amount_paid: '0.00',
                    outstanding: '1000.00',
                    target_month: group.target_month,
                    academic_year: group.academic_year,
                    isSurcharge: true,
                });
            }
        }

        return {
            total_arrears: Number(totalArrearsCount.toFixed(2)),
            total_surcharge: Number(totalSurchargeValue.toFixed(2)),
            arrear_fee_ids: arrearFeeIds,
            surcharge_fee_ids: [] as number[],
            surcharge_groups: surchargeGroups,
            rows: out,
        };
    }

    /**
     * Compute all unpaid / partially-paid student_fees rows whose fee_date is
     * strictly before targetFeeDate. Returns one virtual surcharge row per distinct
     * arrear month for display. No student_fees rows are written — surcharges are
     * stored in voucher_arrear_surcharges (written by create()).
     */
    async computeArrears(
        studentId: number,
        targetFeeDate: Date,
        waiveSurcharge = false,
        tx?: Prisma.TransactionClient,
    ) {
        const client = tx || this.prisma;

        // 1. Fetch unpaid / partially-paid regular fees before targetFeeDate.
        //    WAIVED heads are a permanent write-off — excluded so they never
        //    accrue arrears or trigger a Rs 1000 late-payment surcharge.
        const candidates = await client.student_fees.findMany({
            where: {
                student_id: studentId,
                fee_date: { lt: targetFeeDate },
                status: { notIn: ['PAID', 'DISCOUNT', 'WAIVED'] as any[] },
                is_arrear_surcharge: false,
                is_discount: false,
            } as any,
            include: { fee_types: true },
            orderBy: { fee_date: 'asc' },
        });

        const rows: any[] = [];
        let totalArrearsCount = new Prisma.Decimal(0);
        const arrearFeeIds: number[] = [];
        const distinctGroups = new Map<string, { date: Date; target_month: number; academic_year: string }>();

        for (const fee of candidates) {
            const amount = new Prisma.Decimal(fee.amount ?? fee.amount_before_discount ?? 0);
            const paid = new Prisma.Decimal(fee.amount_paid ?? 0);
            const outstanding = amount.sub(paid);

            if (outstanding.lte(0)) continue;

            totalArrearsCount = totalArrearsCount.add(outstanding);
            arrearFeeIds.push(fee.id);

            const dateStr = fee.fee_date ? fee.fee_date.toISOString().split('T')[0] : 'undated';
            const groupKey = `${fee.academic_year}_${fee.target_month}`;
            if (fee.academic_year && fee.target_month != null && !distinctGroups.has(groupKey)) {
                distinctGroups.set(groupKey, {
                    date: fee.fee_date!,
                    target_month: fee.target_month,
                    academic_year: fee.academic_year,
                });
            }

            rows.push({
                student_fee_id: fee.id,
                fee_type: (fee as any).fee_types?.description ?? 'Unknown',
                fee_date: dateStr,
                amount: amount.toFixed(2),
                amount_paid: paid.toFixed(2),
                outstanding: outstanding.toFixed(2),
                target_month: fee.target_month,
                academic_year: fee.academic_year,
                isSurcharge: false,
            });
        }

        // 2. One virtual surcharge row per distinct arrear month (display only, no DB write)
        const surchargeGroups = Array.from(distinctGroups.values());
        const totalSurchargeValue = new Prisma.Decimal(surchargeGroups.length * 1000);

        if (!waiveSurcharge) {
            for (const group of surchargeGroups) {
                rows.push({
                    student_fee_id: -1,
                    fee_type: 'Late Payment Surcharge',
                    fee_date: group.date.toISOString().split('T')[0],
                    amount: '1000.00',
                    amount_paid: '0.00',
                    outstanding: '1000.00',
                    target_month: group.target_month,
                    academic_year: group.academic_year,
                    isSurcharge: true,
                });
            }
        }

        return {
            total_arrears: Number(totalArrearsCount.toFixed(2)),
            total_surcharge: Number(totalSurchargeValue.toFixed(2)),
            arrear_fee_ids: arrearFeeIds,
            surcharge_fee_ids: [] as number[], // always empty — surcharges no longer in student_fees
            surcharge_groups: surchargeGroups,
            rows,
        };
    }
    async bulkRemove(ids: number[], force = false, changedBy: string = 'system', user?: IJwtStaffPayload) {
        let deleted = 0, skipped = 0;
        const errors: { id: number; reason: string }[] = [];

        for (const id of ids) {
            try {
                force ? await this.forceRemove(id, changedBy, user) : await this.remove(id, changedBy, user);
                deleted++;
            } catch (e: any) {
                skipped++;
                errors.push({ id, reason: e.message });
            }
        }
        return { deleted, skipped, errors };
    }

    /**
     * Force hard delete a voucher, bypassing status guard.
     * Deletes ANY status including PAID/PARTIALLY_PAID — except WAIVED (un-waive first).
     * Resets linked student_fees back to NOT_ISSUED.
     * Deletes deposit_allocations (severs link from underlying deposit).
     */
    async forceRemove(id: number, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id },
            include: {
                voucher_heads: {
                    include: { student_fees: true }
                }
            }
        });

        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher #${id} not found`);
        }

        // A WAIVED voucher is the one status this does not force through: the
        // reset below would put its written-off heads back to NOT_ISSUED and
        // silently un-waive them. Un-waive first (same rule as remove()).
        if (voucher.status === 'WAIVED') {
            throw new BadRequestException(
                `Voucher #${id} is waived. Un-waive it before deleting it.`,
            );
        }

        // TAFSD-421: force-delete keeps the deposit but drops what it paid for. For
        // cash that is an old quirk; for a credit payment it would strand the
        // family's credit as spent on nothing. Reverse the deposit first.
        const creditPayment = await this.prisma.deposit_allocations.findFirst({
            where: { voucher_id: id, deposits: { from_credit: true } },
            select: { deposit_id: true },
        });
        if (creditPayment) {
            throw new BadRequestException(
                `Voucher #${id} was paid from family credit (deposit #${creditPayment.deposit_id}). Reverse that deposit before deleting the voucher.`,
            );
        }

        // No other status guard — allows deleting PAID/PARTIALLY_PAID

        let keptFeeIds: number[] = [];
        const result = await this.prisma.$transaction(async (tx) => {
            const heads = voucher.voucher_heads || [];
            const allFeeIds = heads
                .map(h => h.student_fee_id)
                .filter((fid): fid is number => fid != null);

            // TAFSD-511: heads another non-VOID voucher carries (still billing them,
            // or PAID for them) are not this voucher's to reset. Resetting them
            // un-paid fees whose deposit sits on the other voucher.
            const heldElsewhere = await this._feeIdsHeldElsewhereInTx(tx, id, allFeeIds);
            keptFeeIds = allFeeIds.filter((fid) => heldElsewhere.has(fid));
            const regularFeeIds = allFeeIds.filter((fid) => !heldElsewhere.has(fid));

            // 1. Delete deposit_allocations for this voucher
            await tx.deposit_allocations.deleteMany({
                where: { voucher_id: id }
            });

            // 2. Reset this voucher's own student_fees to NOT_ISSUED (amount_paid
            //    included — a "deleted/reversed" fee must not be left NOT_ISSUED with
            //    a stale paid amount). Heads held elsewhere are re-derived from the
            //    allocations that remain instead.
            if (regularFeeIds.length > 0) {
                await tx.student_fees.updateMany({
                    where: { id: { in: regularFeeIds } },
                    data: {
                        status: 'NOT_ISSUED',
                        amount_paid: new Prisma.Decimal(0),
                        issue_date: null,
                        due_date: null,
                        validity_date: null,
                    } as any
                });
            }
            await this._recomputeFeesFromAllocationsInTx(tx, keptFeeIds);

            // 3. Delete voucher_heads
            await tx.voucher_heads.deleteMany({ where: { voucher_id: id } });

            // 4. Delete the voucher — cascades to voucher_arrear_surcharges automatically.
            const deleted = await tx.vouchers.delete({ where: { id } });

            return deleted;
        }, {
            maxWait: 5000,
            timeout: 15000,
        });

        // Force-delete resets the voucher's heads (current + arrears), except those
        // another voucher still holds (TAFSD-511), and does NOT reactivate any
        // superseded voucher — record exactly that.
        const keptSet = new Set(keptFeeIds);
        const periodsOf = (keep: boolean) => (voucher.voucher_heads || [])
            .filter((h: any) => h.student_fee_id != null && keptSet.has(h.student_fee_id) === keep)
            .map((h: any) => this.feeHeadPeriodLabel(h.student_fees ?? { id: h.student_fee_id }))
            .join(', ') || 'none';
        const resetCount = (voucher.voucher_heads || []).filter((h: any) => h.student_fee_id != null && !keptSet.has(h.student_fee_id)).length;
        await this.auditLogs.log({
            entity_type: 'VOUCHER',
            entity_id: String(id),
            action: 'DELETED',
            changed_by: changedBy,
            student_id: voucher.student_id,
            note: [
                `Voucher #${id} (no. ${voucher.voucher_number || 'N/A'}) FORCE-deleted (status guard bypassed; prior status: ${voucher.status ?? 'N/A'}).`,
                `Reset ${resetCount} fee head(s) to Not Issued: ${periodsOf(false)}`,
                ...(keptSet.size ? [`Left ${keptSet.size} fee head(s) held by another voucher as they were: ${periodsOf(true)}`] : []),
                `No superseded voucher was reactivated.`,
            ].join(' | '),
        });

        return result;
    }
    /**
     * Core voucher deletion logic shared by remove() and the PAID path of clearDeposit().
     * Caller is responsible for opening the transaction and for any pre-delete steps
     * (e.g. clearing deposit allocations before calling this).
     *
     * @param reactivate - Whether to reactivate superseded VOID vouchers.
     *   Pass true for UNPAID/OVERDUE/EXPIRED/PAID deletions; false ONLY for VOID
     *   cleanup (a VOID voucher's own predecessors belong to the voucher that
     *   superseded IT, which is still standing — reactivating them would double-bill).
     */
    /**
     * Re-derives a voucher's voucher_heads.amount_deposited / balance from the
     * deposit_allocations that stand against it — the same derivation clearDeposit's
     * recompute branch uses. Reports whether any payment (head, late fee or arrear
     * surcharge) survives, so the caller can pick PARTIALLY_PAID over UNPAID/OVERDUE.
     */
    private async _recomputeVoucherHeadsFromAllocationsInTx(
        tx: any,
        voucherId: number,
    ): Promise<{ anyDeposit: boolean }> {
        const headTotals = await tx.deposit_allocations.groupBy({
            by: ['student_fee_id'],
            where: { voucher_id: voucherId, student_fee_id: { not: null } },
            _sum: { amount: true },
        });
        const headMap = new Map<number, Prisma.Decimal>(
            headTotals.map((r: any) => [r.student_fee_id, new Prisma.Decimal(r._sum.amount ?? 0)]),
        );
        const heads = await tx.voucher_heads.findMany({
            where: { voucher_id: voucherId },
            select: { id: true, student_fee_id: true, net_amount: true },
        });
        let anyDeposit = false;
        for (const head of heads) {
            const deposited = headMap.get(head.student_fee_id) ?? new Prisma.Decimal(0);
            const balance = Prisma.Decimal.max(
                new Prisma.Decimal(head.net_amount as any ?? 0).sub(deposited),
                new Prisma.Decimal(0),
            );
            if (deposited.gt(0)) anyDeposit = true;
            await tx.voucher_heads.update({
                where: { id: head.id },
                data: { amount_deposited: deposited, balance },
            });
        }

        const lateFee = await tx.deposit_allocations.aggregate({
            where: { voucher_id: voucherId, type: 'LATE_FEE' },
            _sum: { amount: true },
        });
        const lateFeeDeposited = new Prisma.Decimal(lateFee._sum?.amount ?? 0);
        if (lateFeeDeposited.gt(0)) anyDeposit = true;
        await tx.vouchers.update({
            where: { id: voucherId },
            data: { late_fee_deposited: lateFeeDeposited },
        });

        if (!anyDeposit) {
            const surcharges = await tx.voucher_arrear_surcharges.findMany({
                where: { voucher_id: voucherId, waived: false },
                select: { amount_paid: true },
            });
            anyDeposit = surcharges.some((s: any) => new Prisma.Decimal(s.amount_paid ?? 0).gt(0));
        }

        return { anyDeposit };
    }

    /**
     * TAFSD-511: of `feeIds`, the ones another non-VOID voucher (live, or PAID
     * for them) carries besides `voucherId`. Deleting `voucherId` must not reset
     * those to NOT_ISSUED with nothing paid: that voucher still bills them, or
     * holds the deposit that paid them.
     */
    private async _feeIdsHeldElsewhereInTx(tx: any, voucherId: number, feeIds: number[]): Promise<Set<number>> {
        if (feeIds.length === 0) return new Set();
        const rows = await tx.voucher_heads.findMany({
            where: {
                student_fee_id: { in: feeIds },
                voucher_id: { not: voucherId },
                vouchers: { status: { not: 'VOID' } },
            },
            select: { student_fee_id: true },
        });
        return new Set<number>(rows.map((r: any) => r.student_fee_id).filter((fid: any): fid is number => fid != null));
    }

    /**
     * Re-derives student_fees.amount_paid / status from the deposit allocations
     * that still stand (finance rule 7: reversal recomputes, never zeroes).
     * Discount and WAIVED rows are left alone.
     */
    private async _recomputeFeesFromAllocationsInTx(tx: any, feeIds: number[]): Promise<void> {
        if (feeIds.length === 0) return;
        const remainingByFee = await tx.deposit_allocations.groupBy({
            by: ['student_fee_id'],
            where: { student_fee_id: { in: feeIds } },
            _sum: { amount: true },
        });
        const remainingMap = new Map<number, Prisma.Decimal>(
            remainingByFee.map((r: any) => [r.student_fee_id, new Prisma.Decimal(r._sum.amount ?? 0)]),
        );
        const fees = await tx.student_fees.findMany({
            where: { id: { in: feeIds }, is_discount: false },
            select: { id: true, amount: true, amount_paid: true, status: true },
        });
        for (const fee of fees) {
            if (fee.status === 'WAIVED') continue;
            const paid = remainingMap.get(fee.id) ?? new Prisma.Decimal(0);
            const canon = new Prisma.Decimal(fee.amount ?? 0);
            const status = paid.gte(canon) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'ISSUED';
            if (new Prisma.Decimal(fee.amount_paid ?? 0).eq(paid) && fee.status === status) continue;
            await tx.student_fees.update({
                where: { id: fee.id },
                data: { amount_paid: paid, status: status as any },
            });
        }
    }

    private async _destroyVoucherInTx(id: number, voucher: any, tx: any, reactivate: boolean, auditEvents?: VoucherAuditEvent[]): Promise<any> {
        const heads: any[] = voucher.voucher_heads || [];
        const allFeeIds: number[] = heads
            .map((h: any) => h.student_fee_id)
            .filter((fid: any): fid is number => fid !== null);

        // Lookup so side-effect audit notes can name each head's billing period.
        const sfById = new Map<number, any>();
        for (const h of heads) {
            if (h.student_fee_id != null && h.student_fees) sfById.set(h.student_fee_id, h.student_fees);
        }
        const periodsFor = (ids: number[]): string =>
            ids.map((fid) => this.feeHeadPeriodLabel(sfById.get(fid) ?? { id: fid })).join(', ') || 'none';

        // Derive current-period fee_date = max of all head fee_dates.
        const headFeeDates: Date[] = heads
            .map((h: any) => h.student_fees?.fee_date ? new Date(h.student_fees.fee_date) : null)
            .filter((d: any): d is Date => d !== null);
        const derivedFeeDate = headFeeDates.length > 0
            ? headFeeDates.reduce((max, d) => d > max ? d : max).toISOString().split('T')[0]
            : (voucher.fee_date ? new Date(voucher.fee_date).toISOString().split('T')[0] : null);

        const currentHeads: any[] = derivedFeeDate
            ? heads.filter((h: any) => {
                const sfDate = h.student_fees?.fee_date
                    ? new Date(h.student_fees.fee_date).toISOString().split('T')[0]
                    : null;
                return sfDate === null || sfDate === derivedFeeDate;
            })
            : heads;

        // STEP 1: Find superseded VOID vouchers BEFORE modifying any head links.
        //
        // Primary source: the explicit superseded_by_voucher_id link written by
        // create() step 6 when this voucher superseded them by fee-date. Exact —
        // immune to discount heads and already-paid heads, which the old
        // head-containment heuristic below could never see (they are never
        // absorbed onto the superseding voucher, so containment never held and
        // the predecessor silently stayed VOID forever).
        //
        // Fallback heuristic (kept for vouchers voided before the link column
        // existed): reactivate the voucher(s) DIRECTLY superseded by this
        // deletion — completely-absorbed VOID vouchers (every one of their heads
        // is among this voucher's heads) whose head-set is not itself a subset of
        // another such candidate's head-set.
        //
        // Why the subset filter: in a chain V1 (heads=[Jan]) -> V2 (heads=[Jan,Feb])
        // -> V3 (heads=[Jan,Feb,Mar]), each fully absorbing the previous, deleting
        // V3 must reactivate only V2 — the previously-made voucher chronologically.
        // V1 stays VOID because V2, once reactivated, still carries Jan as an
        // arrear; reactivating V1 too would create a duplicate active voucher for
        // Jan. (The link handles this naturally: V1 was linked to V2, not V3.)
        // Independent arrear vouchers whose head-sets don't subset each other (e.g.
        // a standalone Feb voucher and a standalone Apr voucher both absorbed into a
        // new combined voucher) are unaffected and all reactivate, as before.
        const supersededById = new Map<number, { id: number; issue_date: Date | null; due_date: Date; validity_date: Date | null }>();

        if (reactivate) {
            const linked = await tx.vouchers.findMany({
                where: {
                    superseded_by_voucher_id: id,
                    student_id: voucher.student_id,
                    status: 'VOID',
                },
                select: { id: true, issue_date: true, due_date: true, validity_date: true },
            });
            for (const v of linked) supersededById.set(v.id, v);
        }

        if (reactivate && allFeeIds.length > 0) {
            const feeIdSet = new Set(allFeeIds);

            const overlappingHeads = await tx.voucher_heads.findMany({
                where: {
                    student_fee_id: { in: allFeeIds },
                    voucher_id: { not: id },
                },
                select: { voucher_id: true },
            });
            const overlappingIds = Array.from(new Set(overlappingHeads.map((h: any) => h.voucher_id)));

            const candidates = overlappingIds.length > 0
                ? await tx.vouchers.findMany({
                    where: { id: { in: overlappingIds }, student_id: voucher.student_id, status: 'VOID' },
                    select: { id: true, issue_date: true, due_date: true, validity_date: true },
                })
                : [];

            if (candidates.length > 0) {
                const candidateIds = candidates.map((c: any) => c.id);
                const allCandidateHeads = await tx.voucher_heads.findMany({
                    where: { voucher_id: { in: candidateIds } },
                    select: { voucher_id: true, student_fee_id: true },
                });

                const headsByVoucher = new Map<number, Set<number>>();
                for (const h of allCandidateHeads) {
                    if (h.student_fee_id === null) continue;
                    if (!headsByVoucher.has(h.voucher_id)) headsByVoucher.set(h.voucher_id, new Set());
                    headsByVoucher.get(h.voucher_id)!.add(h.student_fee_id);
                }

                // Completely superseded: every head of the candidate is among this voucher's heads.
                const fullyAbsorbed = candidateIds.filter((cid: number) => {
                    const heads = headsByVoucher.get(cid);
                    return !!heads && heads.size > 0 && [...heads].every(fid => feeIdSet.has(fid));
                });

                // Drop any candidate whose head-set is a proper subset of another
                // fully-absorbed candidate's — it's covered transitively through that
                // other voucher, not directly by this deletion.
                const directlySupersededIds = new Set(fullyAbsorbed.filter((cid: number) => {
                    const heads = headsByVoucher.get(cid)!;
                    return !fullyAbsorbed.some((otherId: number) => {
                        if (otherId === cid) return false;
                        const otherHeads = headsByVoucher.get(otherId)!;
                        return heads.size < otherHeads.size && [...heads].every(fid => otherHeads.has(fid));
                    });
                }));

                for (const c of candidates.filter((c: any) => directlySupersededIds.has(c.id))) {
                    if (!supersededById.has(c.id)) supersededById.set(c.id, c);
                }
            }
        }

        const supersededVouchers: { id: number; issue_date: Date | null; due_date: Date; validity_date: Date | null }[] = [...supersededById.values()];

        // !! AI AGENTS / ASSISTANTS: DO NOT MODIFY STEP 2 BELOW !!
        // This is the merge/reversal counterpart of the split mechanism documented
        // above stripSplitPrefix/buildSplitPrefixes/splitPartiallyPaid — it has been
        // carefully audited and fixed (amount-merge arithmetic, multi-level
        // description_prefix cascade restoration) and is correct and perfected.
        // Do not touch it; flag any perceived issue to a human instead.
        //
        // STEP 2: Split artifact cleanup.
        // When a PARTIALLY_PAID voucher was split, a new paid SF row was created
        // ('PARTIAL PAYMENT OF' prefix) and the original became the balance row
        // ('BALANCE PAYMENT OF'). Other vouchers' heads were re-linked to the paid row.
        // Undo that: re-link them back to the balance row, restore it, delete the paid row.
        const splitPaidHeads: any[] = currentHeads.filter((h: any) =>
            ((h.student_fees?.description_prefix ?? '') as string).startsWith('PARTIAL PAYMENT OF')
        );
        const splitPaidFeeIds: number[] = splitPaidHeads
            .map((h: any) => h.student_fee_id)
            .filter((fid: any): fid is number => fid !== null);

        // Arrear heads = heads carried on this voucher from earlier periods (fee_date
        // before the current period) — everything not in currentHeads and not a
        // split-paid row. STEP 7b below may need to unlock these if nothing else owns
        // them once this voucher is gone.
        const currentFeeIdSet = new Set<number>(
            currentHeads.map((h: any) => h.student_fee_id).filter((fid: any): fid is number => fid !== null),
        );
        const arrearFeeIds: number[] = allFeeIds.filter(
            (fid) => !currentFeeIdSet.has(fid) && !splitPaidFeeIds.includes(fid),
        );

        for (const splitHead of splitPaidHeads) {
            const sfPaid = splitHead.student_fees;
            if (!sfPaid?.fee_type_id || !sfPaid?.fee_date) continue;

            // Prefer the direct split_pair_id pointer (set at split time) — it's exact
            // and survives the balance row's fee_date having been moved away from
            // sfPaid.fee_date (see use_nearest_future_fee_date in splitPartiallyPaid).
            // Fall back to the legacy fee_date-based match for rows split before this
            // column existed (split_pair_id is NULL on them).
            const balanceSf = (sfPaid as any).split_pair_id
                ? await tx.student_fees.findUnique({ where: { id: (sfPaid as any).split_pair_id } })
                : await tx.student_fees.findFirst({
                    where: {
                        student_id: voucher.student_id,
                        fee_type_id: sfPaid.fee_type_id,
                        fee_date: sfPaid.fee_date,
                        id: { not: sfPaid.id },
                        description_prefix: { startsWith: 'BALANCE PAYMENT OF' },
                    } as any,
                });

            if (balanceSf) {
                await tx.voucher_heads.updateMany({
                    where: { student_fee_id: sfPaid.id, voucher_id: { not: id } },
                    data: { student_fee_id: balanceSf.id },
                });

                // The split divided the original amount exactly in two — paidGross/
                // unpaidGross and totalPaidOnFee/unpaidNet each sum back to the
                // pre-split amount_before_discount/amount (see splitPartiallyPaid's
                // Step 1). Re-merging must add sfPaid's half back onto balanceSf's
                // half to restore that original total — leaving balanceSf's figures
                // untouched would silently shrink the head to just its balance
                // portion, with the paid portion's amount lost forever once sfPaid
                // is deleted in STEP 5 below.
                const mergedAmount = new Prisma.Decimal(balanceSf.amount ?? 0)
                    .add(new Prisma.Decimal(sfPaid.amount ?? 0));
                const mergedGross = new Prisma.Decimal(balanceSf.amount_before_discount ?? 0)
                    .add(new Prisma.Decimal(sfPaid.amount_before_discount ?? 0));

                // Determine whether other "PARTIAL PAYMENT OF" rows still exist for
                // this fee slot. If yes, balanceSf is still the balance row for
                // those higher-level splits and must keep its "BALANCE PAYMENT OF"
                // prefix so the next reversal can locate it. If no (this was the
                // last/only split being reversed), restore the prefix to null — the
                // row goes back to its pristine pre-split state. Without this check
                // every multi-level reversal would wipe the prefix on the first
                // reversal, making every subsequent reversal silently skip the
                // merge (balanceSf query returns nothing) and lose the paid amount.
                const otherPartialCount = await tx.student_fees.count({
                    where: {
                        student_id: voucher.student_id,
                        fee_type_id: sfPaid.fee_type_id,
                        fee_date: sfPaid.fee_date,
                        id: { not: sfPaid.id },
                        description_prefix: { startsWith: 'PARTIAL PAYMENT OF' },
                    } as any,
                });
                // Derive the correct balance prefix from sfPaid's own prefix so
                // custom-named heads (e.g. "PARTIAL PAYMENT OF TRANSPORT FEE")
                // are correctly restored to "BALANCE PAYMENT OF TRANSPORT FEE"
                // rather than the bare "BALANCE PAYMENT OF".
                const baseLabel = this.stripSplitPrefix(sfPaid.description_prefix);
                const { prefixBalance: restoredPrefix } = otherPartialCount > 0
                    ? this.buildSplitPrefixes(baseLabel)
                    : { prefixBalance: null };

                await tx.student_fees.update({
                    where: { id: balanceSf.id },
                    data: {
                        status: 'NOT_ISSUED',
                        description_prefix: restoredPrefix,
                        amount: mergedAmount,
                        amount_before_discount: mergedGross,
                        amount_paid: new Prisma.Decimal(0),
                        issue_date: null,
                        due_date: null,
                        validity_date: null,
                        // Restore fee_date to the partial (paid) row's fee_date — undoes any
                        // use_nearest_future_fee_date/balance_fee_date shift applied at split
                        // time (see splitPartiallyPaid), so the merged row lands back on its
                        // original period.
                        fee_date: sfPaid.fee_date,
                    } as any,
                });
            }
        }

        // STEP 3: Delete deposit_allocations (idempotent — clearDeposit may have already done this).
        await tx.deposit_allocations.deleteMany({ where: { voucher_id: id } });

        // STEP 4: Delete this voucher's heads (must precede student_fees deletes due to FK).
        await tx.voucher_heads.deleteMany({ where: { voucher_id: id } });

        // STEP 5: Delete split-created paid SF rows (safe now — no heads or allocs reference them).
        const splitPaidFeeIdsToDelete = splitPaidHeads
            .filter((h: any) => h.student_fees?.fee_type_id != null && h.student_fees?.fee_date != null)
            .map((h: any) => h.student_fee_id)
            .filter((fid: any): fid is number => fid !== null);
        if (splitPaidFeeIdsToDelete.length > 0) {
            await tx.student_fees.deleteMany({ where: { id: { in: splitPaidFeeIdsToDelete } } });
        }

        // A predecessor about to be reactivated (STEP 7) still owns its heads —
        // if one of those heads is also a current-period head of the voucher
        // being deleted (same fee_date predecessor), it must NOT be reset to
        // NOT_ISSUED here or the reactivated voucher ends up UNPAID with a
        // NOT_ISSUED head.
        const reactivatedHeadFeeIds = new Set<number>();
        if (supersededVouchers.length > 0) {
            const rows = await tx.voucher_heads.findMany({
                where: { voucher_id: { in: supersededVouchers.map((v) => v.id) } },
                select: { student_fee_id: true },
            });
            for (const r of rows) if (r.student_fee_id != null) reactivatedHeadFeeIds.add(r.student_fee_id);
        }

        // Waived heads rode on this voucher only as zero-balance display heads —
        // deleting the voucher must NOT reset them to NOT_ISSUED; they stay WAIVED.
        const waivedHeadFeeIds = new Set<number>(
            heads
                .filter((h: any) => h.waived === true || h.student_fees?.status === 'WAIVED')
                .map((h: any) => h.student_fee_id)
                .filter((fid: any): fid is number => fid !== null),
        );

        // STEP 6: Reset regular current-period student_fees → NOT_ISSUED.
        //         amount_paid must be zeroed too — otherwise a "reversed" fee ends up
        //         NOT_ISSUED while still carrying its old paid amount, corrupting the
        //         very ledger this whole deletion/reversal path exists to restore.
        //         TAFSD-511: a head another non-VOID voucher still carries (live, or
        //         PAID for it) is not this voucher's to reset. It is recomputed in
        //         STEP 6b like a reactivated predecessor's, so a payment made through
        //         that other voucher survives.
        const heldElsewhereFeeIds = await this._feeIdsHeldElsewhereInTx(tx, id, allFeeIds);
        const regularCurrentFeeIds: number[] = currentHeads
            .map((h: any) => h.student_fee_id)
            .filter((fid: any): fid is number => fid !== null)
            .filter((fid: number) => !splitPaidFeeIds.includes(fid))
            .filter((fid: number) => !reactivatedHeadFeeIds.has(fid))
            .filter((fid: number) => !heldElsewhereFeeIds.has(fid))
            .filter((fid: number) => !waivedHeadFeeIds.has(fid));
        if (regularCurrentFeeIds.length > 0) {
            await tx.student_fees.updateMany({
                where: { id: { in: regularCurrentFeeIds } },
                data: {
                    status: 'NOT_ISSUED',
                    amount_paid: new Prisma.Decimal(0),
                    issue_date: null,
                    due_date: null,
                    validity_date: null,
                } as any,
            });
        }

        // STEP 6b: Recompute the heads STEP 6 skipped because a reactivated predecessor
        //          owns them. This voucher may have carried a payment on them (clearDeposit's
        //          destroy branch has already deleted that allocation), so their amount_paid /
        //          status must be re-derived from the allocations that survive — never left
        //          PAID with nothing behind it (finance rule 7: reversal recomputes). Same
        //          derivation as clearDeposit's recompute branch.
        //          TAFSD-511: heads held by another non-VOID voucher go the same way.
        const sharedWithPredecessorFeeIds = allFeeIds.filter(
            (fid) => (reactivatedHeadFeeIds.has(fid) || (heldElsewhereFeeIds.has(fid) && currentFeeIdSet.has(fid)))
                && !splitPaidFeeIds.includes(fid)
                && !waivedHeadFeeIds.has(fid),
        );
        await this._recomputeFeesFromAllocationsInTx(tx, sharedWithPredecessorFeeIds);

        // STEP 7: Reactivate superseded VOID vouchers. Its heads and status are re-derived
        //         from the allocations that still stand on it: PARTIALLY_PAID if any payment
        //         survives, otherwise EXPIRED / OVERDUE / UNPAID by its dates (TAFSD-622).
        for (const sv of supersededVouchers) {
            const svPaid = await this._recomputeVoucherHeadsFromAllocationsInTx(tx, sv.id);
            const newStatus = svPaid.anyDeposit ? 'PARTIALLY_PAID' : unpaidVoucherStatus(sv.due_date, sv.validity_date);
            const svRow = await tx.vouchers.update({
                where: { id: sv.id },
                data: { status: newStatus, superseded_by_voucher_id: null } as any,
                select: { id: true, voucher_number: true },
            });
            // TAFSD-646: the deleted voucher stamped its own issue/due/validity dates
            // onto the heads it absorbed from this one (create() step 4). Give them
            // back this voucher's dates, or they stay due on the deleted voucher's
            // date: the analytics Arrears tile and the student Overdue badge read
            // student_fees.due_date, and dropped Rs 595,991 that way after bulk job
            // #167 was undone. Only heads still owed — paid, discount and waived
            // heads were never absorbed, so their dates were never touched.
            const svHeadFeeIds = (await tx.voucher_heads.findMany({
                where: { voucher_id: sv.id },
                select: { student_fee_id: true },
            })).map((h: any) => h.student_fee_id).filter((fid: any): fid is number => fid != null);
            if (svHeadFeeIds.length > 0) {
                await tx.student_fees.updateMany({
                    where: {
                        id: { in: svHeadFeeIds },
                        is_discount: false,
                        status: { in: ['ISSUED', 'PARTIALLY_PAID'] },
                    },
                    data: {
                        issue_date: sv.issue_date,
                        due_date: sv.due_date,
                        validity_date: sv.validity_date,
                    } as any,
                });
            }
            auditEvents?.push({
                entity_type: 'VOUCHER',
                entity_id: String(sv.id),
                action: 'UPDATED',
                field: 'status',
                old_value: 'VOID',
                new_value: newStatus,
                student_id: voucher.student_id,
                note: `Voucher #${sv.id} (no. ${svRow.voucher_number || 'N/A'}) reactivated (status → ${newStatus}) — it was the previously-made voucher, restored because the voucher that had superseded it (#${id}) was deleted.`,
            });
        }

        // STEP 7b: Unlock orphaned arrear heads.
        // Older-period ("arrear") heads carried on this voucher were left ISSUED on the
        // assumption an earlier voucher still owns them. That fails when the admin
        // generated THIS voucher directly with arrears baked in, without ever generating
        // the earlier months' vouchers — after this voucher and its heads are gone,
        // nothing owns those heads and they would stay ISSUED forever. Reset any such
        // arrear head that no live (non-VOID) voucher still covers back to NOT_ISSUED.
        // Runs after STEP 4 (this voucher's heads deleted) and STEP 7 (predecessor
        // reactivated), so the coverage query excludes this voucher and counts any
        // reactivated predecessor as a live owner. Only purely-locked ISSUED heads are
        // touched — PARTIALLY_PAID/PAID heads keep their payment/ledger state.
        if (arrearFeeIds.length > 0) {
            const stillCovered = await tx.voucher_heads.findMany({
                where: {
                    student_fee_id: { in: arrearFeeIds },
                    vouchers: { status: { not: 'VOID' } },
                },
                select: { student_fee_id: true },
            });
            const coveredSet = new Set<number>(stillCovered.map((h: any) => h.student_fee_id));
            const orphanedArrearIds = arrearFeeIds.filter((fid) => !coveredSet.has(fid));
            if (orphanedArrearIds.length > 0) {
                // Only rows still purely-locked (ISSUED) are reset; capture which ones
                // actually transitioned so the audit note is accurate.
                const trulyOrphaned = await tx.student_fees.findMany({
                    where: { id: { in: orphanedArrearIds }, status: 'ISSUED' as any },
                    select: { id: true },
                });
                const trulyOrphanedIds = trulyOrphaned.map((r: any) => r.id);
                if (trulyOrphanedIds.length > 0) {
                    await tx.student_fees.updateMany({
                        where: { id: { in: trulyOrphanedIds } },
                        data: { status: 'NOT_ISSUED', issue_date: null, due_date: null, validity_date: null } as any,
                    });
                    auditEvents?.push({
                        entity_type: 'VOUCHER',
                        entity_id: String(id),
                        action: 'UPDATED',
                        field: 'orphaned_arrears',
                        old_value: 'ISSUED',
                        new_value: 'NOT_ISSUED',
                        student_id: voucher.student_id,
                        note: `Unlocked ${trulyOrphanedIds.length} orphaned arrear fee head(s) back to Not Issued after deleting Voucher #${id}: ${periodsFor(trulyOrphanedIds)}. These older-period heads had been baked into this voucher as arrears with no earlier voucher of their own, so nothing else covered them once it was deleted.`,
                    });
                }
            }
        }

        // Record the current-period heads that this deletion resets, for the audit note.
        const resetCurrentFeeIds: number[] = currentHeads
            .map((h: any) => h.student_fee_id)
            .filter((fid: any): fid is number => fid !== null)
            .filter((fid: number) => !splitPaidFeeIds.includes(fid));

        // STEP 8: Delete the voucher (cascades to voucher_arrear_surcharges automatically).
        const deleted = await tx.vouchers.delete({ where: { id } });

        auditEvents?.push({
            entity_type: 'VOUCHER',
            entity_id: String(id),
            action: 'DELETED',
            student_id: voucher.student_id,
            note: [
                `Voucher #${id} (no. ${voucher.voucher_number || 'N/A'}) ${reactivate ? 'deleted' : 'deleted (void cleanup)'}.`,
                `Prior status: ${voucher.status ?? 'N/A'}`,
                voucher.total_payable_before_due != null ? `Amount: ${this.fmtMoney(voucher.total_payable_before_due)}` : null,
                resetCurrentFeeIds.length > 0
                    ? `Reset ${resetCurrentFeeIds.length} current-period fee head(s) to Not Issued: ${periodsFor(resetCurrentFeeIds)}`
                    : null,
            ].filter(Boolean).join(' | '),
        });

        return deleted;
    }

    async releaseVouchers(ids: number[], changedBy: string = 'system', user?: IJwtStaffPayload) {
        const uniqueIds = [...new Set(ids.filter((id) => Number.isFinite(id)))];
        if (uniqueIds.length === 0) {
            return { released: 0, skipped: 0, voucher_ids: [] as number[] };
        }

        const candidates = await this.prisma.vouchers.findMany({
            where: { id: { in: uniqueIds } },
            select: { id: true, released_to_parent_at: true, student_id: true, voucher_number: true, campus_id: true, class_id: true, section_id: true },
        });

        // Out-of-scope candidates are silently skipped, same as already-
        // released ones — never released, never a hard error that would leak
        // whether an out-of-scope id exists.
        const visible = await this.visibleVoucherIds(user, candidates.map((v) => v.id));
        const held = candidates.filter((v) => v.released_to_parent_at == null && visible.has(v.id));
        const skipped = uniqueIds.length - held.length;
        const voucherIds = held.map((v) => v.id);

        if (voucherIds.length === 0) {
            return { released: 0, skipped, voucher_ids: [] as number[] };
        }

        const now = new Date();
        await this.prisma.vouchers.updateMany({
            where: { id: { in: voucherIds }, released_to_parent_at: null },
            data: {
                released_to_parent_at: now,
                released_by: changedBy,
            },
        });

        const [first, ...rest] = held;
        await this.auditLogs.logGroup(
            {
                entity_type: 'VOUCHER',
                entity_id: String(first.id),
                action: 'RELEASED',
                changed_by: changedBy,
                student_id: first.student_id,
                note: `Released ${voucherIds.length} voucher(s) to parents.`,
            },
            rest.map((v) => ({
                entity_type: 'VOUCHER',
                entity_id: String(v.id),
                action: 'RELEASED',
                student_id: v.student_id,
                note: `Voucher #${v.id} (no. ${v.voucher_number || 'N/A'}) released to parents.`,
            })),
        );

        for (const id of voucherIds) {
            this.voucherNotificationService
                .sendVoucherIssuedNotification(id)
                .catch((err) =>
                    this.logger.error(
                        `[Voucher ${id}] Issued notification after release failed: ${(err as Error).message}`,
                    ),
                );
        }

        return { released: voucherIds.length, skipped, voucher_ids: voucherIds };
    }

    async releaseByBulkJobId(jobId: number, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const held = await this.prisma.vouchers.findMany({
            where: { bulk_voucher_job_id: jobId, released_to_parent_at: null },
            select: { id: true },
        });
        return this.releaseVouchers(held.map((v) => v.id), changedBy, user);
    }

    /**
     * Waive a whole voucher — a permanent write-off of everything still owed on
     * the challan. This is the only way into WAIVED: there is no waiving of loose
     * fee heads before issue (TAFSD-269).
     *
     * What gets written off:
     * - every non-discount head with an unpaid balance (current heads AND the
     *   older arrear heads issuance folded onto this voucher). A head that was
     *   part-paid keeps its cash — only the remainder is waived
     *   (waived_amount = amount - amount_paid). Fully paid heads are untouched.
     * - the "missed" installments the challan prints as extra arrear lines
     *   (selectMissedArrearInstallments). They are not voucher heads yet, so
     *   they are attached to this voucher first and the totals grow by their
     *   balance — the WAIVED challan's total still adds up, and an un-waive
     *   leaves them billed here instead of loose.
     * - every late-payment surcharge row on the voucher.
     *
     * Allowed from UNPAID / OVERDUE / EXPIRED / PARTIALLY_PAID. Reversible via
     * unwaiveVoucher(), on the student's latest voucher only.
     */
    async waiveVoucher(id: number, reason: string | undefined, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id },
            include: { voucher_heads: { include: { student_fees: true } } },
        });
        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher #${id} not found`);
        }

        if (voucher.status === 'WAIVED') {
            throw new BadRequestException(`Voucher #${id} is already waived.`);
        }
        if (voucher.status === 'VOID') {
            throw new BadRequestException(`Voucher #${id} has been voided and cannot be waived.`);
        }
        if (voucher.status === 'PAID') {
            throw new BadRequestException(`Voucher #${id} is fully paid and cannot be waived.`);
        }
        if (!WAIVABLE_VOUCHER_STATUSES.includes(voucher.status as string)) {
            throw new BadRequestException(
                `Only UNPAID, OVERDUE, EXPIRED or PARTIALLY_PAID vouchers can be waived. Voucher #${id} is ${voucher.status}.`,
            );
        }

        const outstandingOf = (sf: { amount: Prisma.Decimal | null; amount_before_discount: Prisma.Decimal | null; amount_paid: Prisma.Decimal | null }) =>
            new Prisma.Decimal(sf.amount ?? sf.amount_before_discount ?? 0).sub(new Prisma.Decimal(sf.amount_paid ?? 0));

        const headsToWaive = voucher.voucher_heads.filter((h) => {
            const sf = h.student_fees;
            if (!sf || sf.is_discount) return false;
            if (sf.status === 'PAID' || sf.status === 'WAIVED') return false;
            return outstandingOf(sf).gt(0);
        });

        const classTerms = await getClassTermMap(this.prisma);
        const missed = (
            await this.selectMissedArrearInstallments(
                voucher,
                await this.loadStudentInstallmentFees(voucher),
                classTerms,
            )
        ).filter((f: any) => outstandingOf(f).gt(0));
        const missedTotal = missed.reduce(
            (sum: Prisma.Decimal, f: any) => sum.add(outstandingOf(f)),
            new Prisma.Decimal(0),
        );

        if (headsToWaive.length === 0 && missed.length === 0) {
            throw new BadRequestException(`Voucher #${id} has nothing left to waive.`);
        }

        const now = new Date();
        const waivedFields = {
            status: 'WAIVED',
            waived_at: now,
            waived_by: changedBy,
            waive_reason: reason ?? null,
        };

        await this.prisma.$transaction(async (tx) => {
            for (const h of headsToWaive) {
                await tx.student_fees.update({
                    where: { id: h.student_fee_id },
                    data: { ...waivedFields, waived_amount: outstandingOf(h.student_fees!) } as any,
                });
            }
            if (headsToWaive.length > 0) {
                await tx.$executeRaw`
                    UPDATE voucher_heads
                    SET waived = true, balance = 0
                    WHERE voucher_id = ${id}
                      AND student_fee_id IN (${Prisma.join(headsToWaive.map((h) => h.student_fee_id))})`;
            }

            // Missed installments: put them on the voucher (as issuance would
            // have, had they been due then), then write them off with the rest.
            for (const f of missed as any[]) {
                const owed = outstandingOf(f);
                await tx.voucher_heads.create({
                    data: {
                        voucher_id: id,
                        student_fee_id: f.id,
                        discount_amount: new Prisma.Decimal(0),
                        net_amount: owed,
                        amount_deposited: new Prisma.Decimal(0),
                        balance: new Prisma.Decimal(0),
                        description_prefix: f.description_prefix ?? null,
                        scholarship_amount: new Prisma.Decimal(0),
                        waived: true,
                    },
                });
                await tx.student_fees.update({
                    where: { id: f.id },
                    data: {
                        ...waivedFields,
                        waived_amount: owed,
                        issue_date: voucher.issue_date,
                        due_date: voucher.due_date,
                        validity_date: voucher.validity_date,
                    } as any,
                });
            }

            // The whole voucher is written off — its late-payment surcharges go with it.
            await tx.voucher_arrear_surcharges.updateMany({
                where: { voucher_id: id, waived: false },
                data: { waived: true, waived_by: changedBy },
            });
            await tx.vouchers.update({
                where: { id },
                data: {
                    status: 'WAIVED',
                    waived_at: now,
                    waived_by: changedBy,
                    waive_reason: reason ?? null,
                    surcharge_waived: true,
                    surcharge_waived_by: changedBy,
                    // Totals stay at face value (Rule D) — and now include the
                    // missed installments that just joined the voucher.
                    ...(missed.length > 0
                        ? {
                            total_payable_before_due: { increment: missedTotal },
                            total_payable_after_due: { increment: missedTotal },
                            total_arrears: { increment: missedTotal },
                        }
                        : {}),
                    // pdf_url (the ISSUED challan) is deliberately left in place.
                    // It is dormant while status = 'WAIVED' — storedPdfUrl() and
                    // generatePdf() both route a WAIVED voucher to waived_pdf_url
                    // instead. Exactly how recordDeposit leaves pdf_url alone when
                    // a voucher goes ISSUED -> PAID. (unwaiveVoucher drops it.)
                } as any,
            });
        });

        const partPaid = headsToWaive.filter((h) => Number(h.student_fees!.amount_paid ?? 0) > 0).length;
        await this.auditLogs.log({
            entity_type: 'VOUCHER',
            entity_id: String(id),
            action: 'UPDATED',
            field: 'status',
            old_value: voucher.status ?? null,
            new_value: 'WAIVED',
            changed_by: changedBy,
            student_id: voucher.student_id,
            note:
                `Voucher #${id} (no. ${voucher.voucher_number || 'N/A'}) waived — ${headsToWaive.length} fee head(s) written off` +
                (partPaid > 0 ? ` (${partPaid} part-paid: remainder only)` : '') +
                (missed.length > 0 ? `, plus ${missed.length} missed installment(s) [fee ids ${missed.map((f: any) => f.id).join(', ')}] added and written off` : '') +
                (reason ? `: ${reason}` : '') + '.',
        });

        // Mint the WAIVED-stamped challan on the spot, exactly as a fully-paid
        // voucher gets its PAID receipt. Must run AFTER the transaction commits:
        // prepareVoucherPdfData reads vouchers.status to decide the watermark,
        // so it has to see 'WAIVED' in the database.
        //
        // Deliberately non-fatal. The write-off is the state change that matters
        // and it is already durable; if rendering or the upload fails we log and
        // return, and the next generatePdf() call mints and freezes it instead.
        let waivedPdf: { pdf_url: string; filename?: string } | null = null;
        try {
            const gen = await this.generatePdf(id, true, false, changedBy);
            waivedPdf = { pdf_url: gen.pdf_url, filename: gen.filename ?? undefined };
        } catch (err: any) {
            this.logger.error(
                `[Voucher ${id}] Waived, but the WAIVED challan could not be generated: ${err?.message}. ` +
                `It will be minted on the next PDF request.`,
            );
        }

        // TAFSD-729: writing off old dues can release a held student's voucher.
        this.duesEvents?.emit({ studentId: voucher.student_id, source: 'WAIVER', actor: changedBy });

        const result: any = await this.findOne(id);
        return { ...result, waived_pdf: waivedPdf };
    }

    /**
     * Reverse a waiver — the mirror of reversing a payment, with the same
     * most-recent-first rule: only the student's latest live voucher can be
     * un-waived. A newer voucher was issued on the assumption this one was
     * written off (it carries none of these heads), so reviving this one under
     * it would bill the student twice over / leave an orphaned unpaid voucher.
     *
     * Heads go back to where the payments put them: ISSUED, or PARTIALLY_PAID
     * when part was paid before the waiver. Missed installments attached by the
     * waiver stay on the voucher as ordinary billed heads. The voucher returns
     * to PARTIALLY_PAID (money already on it), OVERDUE (past due) or UNPAID.
     */
    async unwaiveVoucher(id: number, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id },
            include: { voucher_heads: { include: { student_fees: true } } },
        });
        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher #${id} not found`);
        }
        if (voucher.status !== 'WAIVED') {
            throw new BadRequestException(`Voucher #${id} is not waived (status ${voucher.status}).`);
        }

        const newer = await this.prisma.vouchers.findFirst({
            where: {
                student_id: voucher.student_id,
                id: { not: id },
                status: { not: 'VOID' },
                OR: [
                    { id: { gt: id } },
                    ...(voucher.fee_date ? [{ fee_date: { gt: voucher.fee_date } }] : []),
                ],
            },
            orderBy: { id: 'desc' },
            select: { id: true, voucher_number: true },
        });
        if (newer) {
            throw new BadRequestException(
                `Only the student's latest voucher can be un-waived. Voucher #${newer.id} ` +
                `(no. ${newer.voucher_number || 'N/A'}) was issued after this one.`,
            );
        }

        const waivedHeads = voucher.voucher_heads.filter(
            (h) => h.student_fees && !h.student_fees.is_discount && (h.waived || h.student_fees.status === 'WAIVED'),
        );

        const surchargePaid = await this.prisma.voucher_arrear_surcharges.count({
            where: { voucher_id: id, amount_paid: { gt: 0 } },
        });
        const moneyOnVoucher =
            surchargePaid > 0 || voucher.voucher_heads.some((h) => Number(h.amount_deposited ?? 0) > 0);
        const restoredStatus = moneyOnVoucher ? 'PARTIALLY_PAID' : unpaidVoucherStatus(voucher.due_date, voucher.validity_date);

        await this.prisma.$transaction(async (tx) => {
            for (const h of waivedHeads) {
                const paid = Number(h.student_fees!.amount_paid ?? 0);
                await tx.student_fees.update({
                    where: { id: h.student_fee_id },
                    data: {
                        status: paid > 0 ? 'PARTIALLY_PAID' : 'ISSUED',
                        waived_amount: null,
                        waived_at: null,
                        waived_by: null,
                        waive_reason: null,
                    } as any,
                });
            }
            await tx.$executeRaw`
                UPDATE voucher_heads
                SET waived = false,
                    balance = GREATEST(net_amount - COALESCE(amount_deposited, 0), 0)
                WHERE voucher_id = ${id}`;
            // Reverse the surcharge write-off applied by waiveVoucher. (A surcharge
            // that was manually waived before the voucher waiver is also restored
            // here — an accepted edge case; re-waive it individually if needed.)
            await tx.voucher_arrear_surcharges.updateMany({
                where: { voucher_id: id },
                data: { waived: false, waived_by: null },
            });
            await tx.vouchers.update({
                where: { id },
                data: {
                    status: restoredStatus,
                    waived_at: null,
                    waived_by: null,
                    waive_reason: null,
                    surcharge_waived: false,
                    surcharge_waived_by: null,
                    // A waiver that has been reversed did not happen: the frozen
                    // WAIVED challan must not survive to be re-served if this
                    // voucher is waived again later (a second waiver mints a
                    // fresh one). This is the exact counterpart of clearDeposit()
                    // clearing paid_pdf_url on a payment reversal — un-waiving is
                    // the ONLY thing that unfreezes it. The storage object is
                    // intentionally left in place, never deleted.
                    waived_pdf_url: null,
                    waived_pdf_filename: null,
                    waived_pdf_generated_at: null,
                    // Drop the ISSUED challan cache too: the restored surcharges
                    // and any missed installments the waiver attached mean the
                    // cached render no longer matches, so the next fetch
                    // re-renders from live data.
                    pdf_url: null,
                } as any,
            });
        });

        await this.auditLogs.log({
            entity_type: 'VOUCHER',
            entity_id: String(id),
            action: 'UPDATED',
            field: 'status',
            old_value: 'WAIVED',
            new_value: restoredStatus,
            changed_by: changedBy,
            student_id: voucher.student_id,
            note: `Voucher #${id} (no. ${voucher.voucher_number || 'N/A'}) un-waived — ${waivedHeads.length} fee head(s) restored, voucher back to ${restoredStatus}.`,
        });

        return this.findOne(id);
    }

    async remove(id: number, changedBy: string = 'system', user?: IJwtStaffPayload) {
        const voucher = await this.prisma.vouchers.findUnique({
            where: { id },
            include: { voucher_heads: { include: { student_fees: true } } },
        });

        if (!voucher || !(await this.canSeeVoucher(user, voucher))) {
            throw new NotFoundException(`Voucher #${id} not found`);
        }

        // Vouchers may only be deleted most-recent-first — deleting an older voucher
        // while a newer one still stands can break the VOID-reactivation chain
        // _destroyVoucherInTx relies on (see its STEP 1 comment).
        const latestForStudent = await this.prisma.vouchers.findFirst({
            where: { student_id: voucher.student_id },
            orderBy: [{ issue_date: 'desc' }, { id: 'desc' }],
            select: { id: true },
        });
        if (latestForStudent && latestForStudent.id !== id) {
            throw new BadRequestException(
                'Only the most recent voucher for this student can be deleted. Delete newer vouchers first, in descending order.',
            );
        }

        // PAID and PARTIALLY_PAID vouchers cannot be deleted directly.
        // To undo a payment: clear the deposit via the deposit page — for PAID vouchers the
        // deposit clear automatically deletes the voucher; for PARTIALLY_PAID it reverts to UNPAID.
        // WAIVED vouchers must be un-waived first (restores heads + status).
        if (voucher.status === 'WAIVED') {
            throw new BadRequestException(
                `Voucher #${id} has been waived. Un-waive it before deleting.`,
            );
        }
        if (voucher.status !== 'UNPAID' && voucher.status !== 'OVERDUE' && voucher.status !== 'VOID' && voucher.status !== 'EXPIRED') {
            throw new BadRequestException(
                `Only UNPAID, OVERDUE, VOID, or EXPIRED vouchers can be deleted. ` +
                `Voucher #${id} is ${voucher.status}. Clear its deposits first.`
            );
        }

        const auditEvents: VoucherAuditEvent[] = [];
        const result = await this.prisma.$transaction(
            // Reactivate unless THIS voucher was itself superseded (VOID) — see
            // _destroyVoucherInTx STEP 1/7. EXPIRED must NOT be lumped in with VOID:
            // it is a live voucher whose validity window merely closed (the cron sets
            // it from UNPAID/OVERDUE, see vouchers-scheduler), it never replaced
            // anything, and deleting it must still restore the predecessor IT
            // superseded. Lumping the two together stranded that predecessor as VOID
            // permanently: its superseded_by_voucher_id kept pointing at this
            // now-deleted row (no FK backs that column) and STEP 1 only ever searches
            // by the id being deleted, so nothing could ever find it again.
            (tx) => this._destroyVoucherInTx(id, voucher, tx, voucher.status !== 'VOID', auditEvents),
            { maxWait: 5000, timeout: 15000 },
        );

        // One parent for the delete; side effects (heads reset, predecessors
        // reactivated, orphaned arrears unlocked) nest as children.
        if (auditEvents.length === 0) {
            await this.auditLogs.log({
                entity_type: 'VOUCHER',
                entity_id: String(id),
                action: 'DELETED',
                changed_by: changedBy,
                student_id: voucher.student_id,
                note: `Voucher #${id} (no. ${voucher.voucher_number || 'N/A'}, status ${voucher.status}) deleted.`,
            });
        } else {
            const [parentEvent, ...childEvents] = auditEvents;
            const parentId = await this.auditLogs.log({
                entity_type: parentEvent.entity_type,
                entity_id: parentEvent.entity_id,
                action: parentEvent.action,
                field: parentEvent.field ?? null,
                old_value: parentEvent.old_value ?? null,
                new_value: parentEvent.new_value ?? null,
                changed_by: changedBy,
                student_id: parentEvent.student_id ?? voucher.student_id,
                note: parentEvent.note,
            });
            await this.flushAuditEvents(childEvents, changedBy, parentId);
        }

        return result;
    }

    async batchPreview(dto: BatchPreviewDto, user: IJwtStaffPayload) {
        const feeDates = getMonthlyFeeDates(dto.fee_date_from, dto.fee_date_to);

        const { studentRecords, matchingFees, existingVouchers } = await this.bulkLogic.fetchBaseData({
            student_scope: this.scope.whereForStudents(user),
            campus_ids: dto.campus_ids,
            class_ids: dto.class_ids,
            section_ids: dto.section_ids,
            fee_date_from: dto.fee_date_from,
            fee_date_to: dto.fee_date_to,
            include_statuses: dto.include_statuses,
        });

        const { workItems, skips } = this.bulkLogic.resolveWorkItems({
            studentRecords,
            matchingFees,
            existingVouchers,
            fee_date_from: dto.fee_date_from,
            fee_date_to: dto.fee_date_to,
            expectedFeeDates: feeDates,
            skipAlreadyIssued: true, // Don't show already issued students
            academic_year_override: dto.academic_year,
        });

        // Group by student for response
        const studentsMap = new Map<number, any>();

        for (const student of studentRecords) {
            studentsMap.set(student.cc, {
                cc: student.cc,
                full_name: student.full_name,
                class: student.classes?.description || 'N/A',
                section: student.sections?.description || 'N/A',
                voucher_groups: [],
            });
        }

        // Add work items (successful groups)
        for (const item of workItems) {
            const studentEntry = studentsMap.get(item.cc);
            if (studentEntry) {
                studentEntry.voucher_groups.push({
                    fee_date: item.dateStr,
                    academic_year: item.academicYear,
                    heads: item.fees.map((f: any) => ({
                        id: f.id,
                        fee_type: f.fee_types?.description || 'Fee',
                        target_month: f.target_month || f.month,
                        amount: Number(f.amount),
                        status: f.status,
                    })),
                    already_issued: item.alreadyIssued,
                    skip_reason: item.alreadyIssued ? 'ALREADY_ISSUED' : undefined,
                });
            }
        }

        // Add skips
        for (const skip of skips) {
            const studentEntry = studentsMap.get(skip.cc);
            if (studentEntry) {
                studentEntry.voucher_groups.push({
                    fee_date: skip.dateStr,
                    heads: [],
                    already_issued: skip.reason.includes('already issued'),
                    skip_reason: skip.reason,
                });
            }
        }

        // Sort voucher groups by date
        for (const student of studentsMap.values()) {
            student.voucher_groups.sort((a: any, b: any) => a.fee_date.localeCompare(b.fee_date));
        }

        return Array.from(studentsMap.values());
    }
}
