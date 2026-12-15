import { PeriodTimingsRow, coveringPeriodIndex, scheduleFromSnapshot, timingsOnDate } from '../employees/timings-history.util';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { employeeCodePatternsFromDigits } from '../employees/employee-code.util';
import ExcelJS from 'exceljs';
import { AttendanceSource, CheckInSource, Prisma, PayrollAdjustmentKind, PayrollAdjustmentPaidVia, PayrollAdjustmentStatus, PayrollRunKind, PayrollRunStatus, OvertimeRateType, PayrollFlagType, PayrollFlagStatus, StaffAttendanceStatus, attendance_staff_daily, zk_attendance_scans } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { auditActorLabel } from '../../../common/utils/audit-actor.util';
import { pktDateKey } from '../../../common/utils/pkt-time.util';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { CalendarDayResolverService } from '../calendar/calendar-day-resolver.service';
import { EmployeeExpectedTimesService } from '../../timetables/employee-expected-times.service';
import { StorageService } from '../../../common/storage/storage.service';
import {
  AttendanceMatrixQueryDto,
  GenerateCustomPayrollRunDto,
  GeneratePayrollRunDto,
  ListPayrollRunsQueryDto,
  PayrollRunStaffFilters,
  PayrollRunType,
  PayrollSubtypeFilter,
  SearchPayrollRunsQueryDto,
} from './dto/payroll.dto';
import { DisbursePayrollLineDto, ExcludePayrollLineDto, SettlePayrollLineDto, UndoPayrollPaymentDto } from './dto/payroll-self.dto';
import { computePayrollWindow, monthShareOfDay, partialMonthDivisor } from './payroll-period.util';
import { EmployeeLineColumn, addEmployeeLinesSheet, addMatrixSheet, tagLabels, tenureLabel } from './payroll-excel.util';
import { PayslipPdfService } from './payslip-pdf/payslip-pdf.service';
import {
  ADJUSTMENT_KIND_LABEL,
  PayrollAdjustmentsService,
  assertMayRecordPaid,
  cycleMonthLabel,
  paidOutsideText,
} from './payroll-adjustments.service';
import {
  ChangeNpdDto,
  CreatePayrollAdjustmentDto,
  MarkAdjustmentPaidDto,
  NpdChangePreviewQueryDto,
  PreviewLineCorrectionDto,
  RecordLineCorrectionDto,
  UpdatePayrollAdjustmentDto,
} from './dto/payroll-adjustment.dto';
import {
  CORRECTION_COMPONENTS,
  componentsOf,
  componentsTotal,
  correctionDifference,
  describeCorrection,
  parseCorrection,
} from './line-correction.util';
import {
  applyDeductionWaiverChange,
  DEDUCTION_KINDS,
  DeductionKind,
  DeductionWaivers,
  describeDeductionWaivers,
  hasDeductionWaivers,
  isDeductionWaived,
  normalizeDeductionWaivers,
} from './deduction-waivers.util';
import { isStaffVisibleLine, STAFF_VISIBLE_LINE } from './staff-visibility.util';
import { computeTenureWindows, describeCycleTenure, isDateInAnyWindow, progressionOverlapWhere, totalWindowDays, TenureWindow } from './tenure-window.util';
import { EmployeeNoticeBoardService } from '../../employee-notice-board/employee-notice-board.service';
import { PayrollRulesService } from '../payroll-rules/payroll-rules.service';
import { calculateMonthlyIncomeTax, calculateStatutoryContributions } from '../payroll-rules/payroll-tax-calculator.util';
import { SecurityDepositsService } from '../security-deposits/security-deposits.service';
import { EmployeeLoansService } from '../employee-loans/employee-loans.service';
import { ScopeService } from '../../../common/scope/scope.service';
import { ZK_DEVICES } from '../../attendance/zk-device-health.util';
import { effectiveManualStatus, isLateCheckIn } from '../../attendance/manual-late.util';
import { manualBreakMinutes, manualDaySegments, parseManualBreaks } from '../../attendance/manual-breaks.util';
import { clipGapToShift, shiftBreakMinutes } from '../../attendance/shift-breaks.util';
import { assertMayChangeEmployee, isSuperAdmin } from '../../../common/auth/super-admin';
import { todayPkt } from '../employees/employee-timings.service';
import { renderNotification } from '../../../utils/notification-templates.util';

/** TAFSD-722: audit actions that make up one payroll line's payment history. */
const PAYMENT_HISTORY_ACTIONS = [
  'DISBURSED',
  'SETTLED',
  'SETTLEMENT_ADDED',
  'SETTLEMENT_EDITED',
  'PAYMENT_UNDONE',
  // TAFSD-726
  'ADJUSTMENT_ADDED',
  'ADJUSTMENT_APPLIED',
  'ADJUSTMENT_EDITED',
  'ADJUSTMENT_CANCELLED',
  'ADJUSTMENT_PAID',
  'ADJUSTMENT_UNPAID',
] as const;

type StaffCalendarRows = Awaited<ReturnType<CalendarDayResolverService['loadStaffCalendarRows']>>;
type AttendanceStaffDailyRow = attendance_staff_daily;

/** Longest date range the live attendance matrix will compute — two pay cycles. */
export const MAX_MATRIX_DAYS = 62;

interface EmployeeLineInput {
  id: number;
  monthly_pay: Prisma.Decimal | null;
  reporting_time: Date | null;
  leaving_time: Date | null;
  late_relaxation_minutes: number | null;
  department_id: number | null;
  staff_category_id: number | null;
  staff_categories: { code: string } | null;
  days_per_week: number | null;
  employee_work_schedules: { day_of_week: number; is_working: boolean }[];
  check_in_source?: CheckInSource | null;
  // Current join_date / date_of_leaving on employee_profiles. Both can change
  // mid-cycle: join_date is rewritten to the rejoin date on a rejoin, and
  // date_of_leaving is cleared at the same time. Prior tenure windows inside
  // the cycle live in employee_progression_periods (passed separately into
  // computeEmployeeLine via progression).
  join_date?: Date | null;
  date_of_leaving?: Date | null;
  // TAFSD-278: skip that scheme entirely for this employee.
  eobi_exempt?: boolean;
  sessi_exempt?: boolean;
  // TAFSD-437: no attendance deductions, every cycle.
  always_full_pay?: boolean;
}

type DayClassification = 'PRESENT' | 'LATE' | 'HALF_DAY' | 'ABSENT' | 'EXCUSED' | 'SICK_LEAVE' | 'CASUAL_LEAVE' | 'ANNUAL_LEAVE' | 'UNPAID_LEAVE' | 'UNRESOLVED' | 'DAY_OFF';

export interface DayBreakdownEntry {
  date: string;
  /** TAFSD-472: deductions switched off on this day for this payroll run only. */
  waived_deductions?: DeductionKind[];
  waiver_reason?: string;
  is_working_day: boolean;
  day_type: string | null;
  day_description: string | null;
  classification: DayClassification;
  check_in_at: string | null;
  check_out_at: string | null;
  break_minutes: number;
  late_minutes: number;
  /** TAFSD-434: minutes checked out before the expected leaving time. Absent on lines computed before. */
  early_leave_minutes?: number;
  source: AttendanceSource | null;
  segments?: { type: string; start: string; end: string; isMissingOut?: boolean }[];
  /** Raw device punches for the day, kept even when a manual override replaces them. */
  punches?: DayPunch[];
  /** Who last overrode this day (users.id, resolved to a name before it leaves the service) and when. */
  overridden_by?: string | null;
  overridden_at?: string | null;
  /**
   * TAFSD-500: set on the cycle's first day when it is an off day — the
   * nearest working day before the cycle, in the previous one. The sandwich
   * rule reads it so an off-block at the cycle's start isn't left paid just
   * because its "before" day falls outside the cycle. null: none found yet
   * (before joining, or nothing within EDGE_LOOKUP_DAYS).
   */
  prev_working_day?: OutsideWorkingDay | null;
  /** TAFSD-500: the same on the cycle's last day, looking into the next cycle (null until that day has passed). */
  next_working_day?: OutsideWorkingDay | null;
}

/** TAFSD-500: a working day just outside the cycle, as the sandwich rule sees it. */
export interface OutsideWorkingDay {
  date: string;
  classification: DayClassification;
  is_working_day: true;
  check_in_at: string | null;
  check_out_at: string | null;
  punches: DayPunch[];
}

/**
 * TAFSD-500: how far past either end of the cycle the sandwich rule looks for
 * the nearest working day (covers a long holiday stretch at the cycle's edge).
 */
const EDGE_LOOKUP_DAYS = 21;

function addUtcDays(d: Date, days: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days));
}

/** How a skip or overlap reason names a run: custom run, or payroll run (with its name, TAFSD-641). */
function runKindLabel(run: { kind: PayrollRunKind; group_name: string }): string {
  if (run.kind === PayrollRunKind.CUSTOM) return 'custom run';
  return run.group_name ? `payroll run "${run.group_name}"` : 'payroll run';
}

export interface DayPunch {
  at: string;
  device_sn: string;
  device_name: string;
  /** Campus the device sits at; null for a device not in ZK_DEVICES. */
  campus_code: string | null;
}

interface ComputedLine {
  has_salary: boolean;
  is_mapped: boolean;
  has_punches: boolean;
  scheduled_working_days: number;
  total_calendar_days: number;
  present_days: number;
  late_days: number;
  half_days: number;
  absent_days: number;
  excused_days: number;
  unpaid_leave_days: number;
  unresolved_days: number;
  total_break_minutes: number;
  total_late_minutes: number;
  total_early_leave_minutes: number;
  total_overtime_minutes: number;
  overtime_days: number;
  scheduled_minutes_per_day: number;
  monthly_pay: Prisma.Decimal;
  daily_rate: Prisma.Decimal;
  per_minute_rate: Prisma.Decimal;
  absence_deduction: Prisma.Decimal;
  half_day_deduction: Prisma.Decimal;
  late_deduction: Prisma.Decimal;
  early_leave_deduction: Prisma.Decimal;
  break_deduction: Prisma.Decimal;
  eobi_deduction: Prisma.Decimal;
  income_tax_deduction: Prisma.Decimal;
  eobi_employer_cost: Prisma.Decimal;
  sessi_employer_cost: Prisma.Decimal;
  /** TAFSD-500: this cycle's own statutory amounts before the pay-left cap (see applyStatutoryCapToLine). */
  statutory_due: StatutoryDue;
  eobi_carried_in: Prisma.Decimal;
  income_tax_carried_in: Prisma.Decimal;
  eobi_carried_out: Prisma.Decimal;
  income_tax_carried_out: Prisma.Decimal;
  eobi_exempt: boolean;
  sessi_exempt: boolean;
  total_deductions: Prisma.Decimal;
  net_pay: Prisma.Decimal;
  after_leaving_deduction: Prisma.Decimal;
  full_pay_override: boolean;
  always_full_pay: boolean;
  eobi_waived: boolean;
  sessi_waived: boolean;
  income_tax_waived: boolean;
  deduction_waivers: DeductionWaivers;
  daily_breakdown: DayBreakdownEntry[];
}

/** TAFSD-383: statutory items switched off for one line in one cycle. */
export interface StatutoryWaivers {
  eobi: boolean;
  sessi: boolean;
  income_tax: boolean;
  /** TAFSD-471/472: attendance deductions switched off, by type or by day. */
  deductions?: DeductionWaivers;
}

type StatutoryKey = 'eobi' | 'sessi' | 'income_tax';

const NO_WAIVERS: StatutoryWaivers = { eobi: false, sessi: false, income_tax: false };

/** TAFSD-500: a cycle's own EOBI, income tax and employer costs, before the pay-left cap. */
export interface StatutoryDue {
  eobi: number;
  income_tax: number;
  eobi_employer: number;
  sessi_employer: number;
}

/** TAFSD-500: EOBI / income tax owed from the previous cycle. */
export interface StatutoryCarry {
  eobi: Prisma.Decimal;
  income_tax: Prisma.Decimal;
}
const NO_CARRY: StatutoryCarry = { eobi: new Prisma.Decimal(0), income_tax: new Prisma.Decimal(0) };

/**
 * TAFSD-500: EOBI then income tax are taken only from the pay left after
 * attendance cuts (absence, late, sandwich…), so net pay never goes below 0
 * because of them. What doesn't fit is carried to the next cycle. When the
 * cycle earns nothing at all, the employer's EOBI / SESSI aren't recorded
 * for it either.
 */
export function capStatutory(
  monthlyPay: Prisma.Decimal,
  attendanceCuts: Prisma.Decimal,
  due: StatutoryDue,
  carriedIn: StatutoryCarry,
) {
  const D = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n);
  const earned = monthlyPay.minus(attendanceCuts);
  let left = Prisma.Decimal.max(0, earned);
  const eobiOwed = D(due.eobi).plus(carriedIn.eobi);
  const eobi = Prisma.Decimal.min(eobiOwed, left);
  left = left.minus(eobi);
  const taxOwed = D(due.income_tax).plus(carriedIn.income_tax);
  const tax = Prisma.Decimal.min(taxOwed, left);
  const earnedNothing = earned.lte(0);
  return {
    eobi_deduction: eobi.toDecimalPlaces(2),
    income_tax_deduction: tax.toDecimalPlaces(2),
    eobi_carried_out: eobiOwed.minus(eobi).toDecimalPlaces(2),
    income_tax_carried_out: taxOwed.minus(tax).toDecimalPlaces(2),
    eobi_employer_cost: earnedNothing ? D(0) : D(due.eobi_employer).toDecimalPlaces(2),
    sessi_employer_cost: earnedNothing ? D(0) : D(due.sessi_employer).toDecimalPlaces(2),
  };
}

function waiversOf(line: {
  eobi_waived: boolean;
  sessi_waived: boolean;
  income_tax_waived: boolean;
  deduction_waivers?: Prisma.JsonValue;
}): StatutoryWaivers {
  return {
    eobi: line.eobi_waived,
    sessi: line.sessi_waived,
    income_tax: line.income_tax_waived,
    deductions: normalizeDeductionWaivers(line.deduction_waivers),
  };
}

interface DetectedFlag {
  flag_type: PayrollFlagType;
  anchor_date: string;
  dates: string[];
  deduction_days: number;
}

const NON_WORKED_CLASSIFICATIONS = new Set<DayClassification>([
  'ABSENT',
  'UNPAID_LEAVE',
  'EXCUSED',
  'SICK_LEAVE',
  'CASUAL_LEAVE',
  'ANNUAL_LEAVE',
]);

const runInclude = {
  campuses: { select: { id: true, campus_name: true } },
  payroll_run_lines: {
    include: {
      employee_profiles: {
        select: { id: true, full_name: true, employee_code: true, job_title: true, photo_url: true },
      },
      // TAFSD-748: the run page needs each line's settlement on load, not only in a settle
      // response: the payslip link, Paid totals (net_paid includes overtime) and whether a
      // change to a paid line is a correction all come from it.
      payroll_settlements: true,
    },
  },
  payroll_flags: true,
  payroll_run_exclusions: {
    include: {
      employee_profiles: {
        select: { id: true, full_name: true, employee_code: true, job_title: true, photo_url: true },
      },
    },
  },
};

/**
 * Payroll calculation is a snapshot, not a live view: deductions are computed
 * and persisted at generation time so a finalized run stays stable even if
 * attendance records are corrected afterwards. Re-generating a DRAFT run for
 * the same period recomputes everything from current attendance data.
 *
 * Absence deduction = prorated daily rate (monthly_pay / total calendar days
 * in the period — weekends and holidays are paid days off, not a proration
 * base, so every day in the cycle counts toward the divisor even though only
 * working days can ever be marked absent/late). Break deduction = the part
 * of every OUT->IN gap between scan pairs that falls inside the shift
 * (TAFSD-699) (mirrors the pairing logic in zk-attendance-processor.service.ts /
 * staff-attendance.service.ts#buildDaySegments) at a per-minute rate derived
 * from the employee's own reporting_time/leaving_time window. Both formulas
 * were explicit product decisions, not inferred — see the conversation that
 * produced this module for the alternatives that were rejected.
 */
/**
 * Who is on a cycle's roster, by status: everyone ACTIVE, plus anyone who
 * left or was terminated on or after the cycle start — they are still owed
 * pay up to their date of leaving. Shared by the payroll run and the
 * attendance-by-cycle matrix so the two always list the same people.
 */
function cycleRosterStatusWhere(periodStart: Date): Prisma.employee_profilesWhereInput[] {
  return [
    { employment_status: 'ACTIVE' },
    { employment_status: { in: ['LEFT', 'TERMINATED'] }, date_of_leaving: { gte: periodStart } },
  ];
}

/** TAFSD-458: a picked employee generateRun left out, and why. */
export type SkippedEmployee = {
  employee_id: number;
  full_name: string | null;
  employee_code: string | null;
  reason: string;
};

/** TAFSD-372: first payroll cycle paid day by day at the pay in effect on each day. */
export const PAY_BY_EFFECTIVE_DATE_FROM = new Date(Date.UTC(2026, 9, 26));

@Injectable()
export class PayrollService {
  private readonly logger = new Logger(PayrollService.name);

  /**
   * TAFSD-514: the staff app's payroll notice (finalized / settled), with its
   * text from the Notification Templates page. Nothing is sent when switched off.
   */
  private async payrollNotice(
    kind: 'finalized' | 'settled',
    employeeId: number,
    userId: string,
    period: string,
    runId: number,
  ) {
    const text = await renderNotification(
      this.prisma,
      `notif_staff_payroll_${kind}`,
      kind === 'finalized'
        ? { title: 'Payroll finalized', body: 'Your payroll for {period} has been finalized.' }
        : { title: 'Salary settled', body: 'Your salary for {period} has been settled. Please check your bank account.' },
      { period },
    );
    if (!text) return;
    await this.employeeNoticeBoard.createPayrollNotice(employeeId, userId, text.title, text.body, runId);
  }

  // Shared by every roster/single-employee lookup that feeds
  // computeEmployeeLinesForRange (generateRun's two roster branches,
  // regenerateLine's single-employee lookup).
  private readonly employeeLineSelect = {
    id: true,
    monthly_pay: true,
    reporting_time: true,
    leaving_time: true,
    late_relaxation_minutes: true,
    department_id: true,
    staff_category_id: true,
    staff_categories: { select: { code: true } },
    days_per_week: true,
    employee_work_schedules: { select: { day_of_week: true, is_working: true } },
    check_in_source: true,
    join_date: true,
    date_of_leaving: true,
    eobi_exempt: true,
    sessi_exempt: true,
    always_full_pay: true,
  } as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendarResolver: CalendarDayResolverService,
    private readonly expectedTimes: EmployeeExpectedTimesService,
    private readonly auditLogs: AuditLogsService,
    private readonly storage: StorageService,
    private readonly payslipPdf: PayslipPdfService,
    private readonly employeeNoticeBoard: EmployeeNoticeBoardService,
    private readonly payrollRules: PayrollRulesService,
    private readonly securityDeposits: SecurityDepositsService,
    private readonly employeeLoans: EmployeeLoansService,
    private readonly scope: ScopeService,
    private readonly adjustments: PayrollAdjustmentsService,
  ) {}

  /**
   * Sequences the two discretionary-deduction plans in the agreed priority
   * order — loan first, then caution money — since the deposit pass reads
   * `loan_deduction` back off the line to know how much room it has left.
   */
  private async applyDiscretionaryDeductionsToLine(
    runId: number,
    employeeId: number,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await this.applyStatutoryCapToLine(runId, employeeId, tx);
    await this.employeeLoans.applySnapshotToLine(runId, employeeId, tx);
    await this.securityDeposits.applySnapshotToLine(runId, employeeId, tx);
    // TAFSD-726: adjustments carried to this cycle land on the line now.
    await this.adjustments.bindPendingToLine(runId, employeeId, tx);
  }

  /**
   * TAFSD-500: re-caps EOBI and income tax once the sandwich / consecutive-late
   * cuts are known (they're applied after the line is computed), so they never
   * take net pay below 0; the rest carries to the next cycle. Lines computed
   * before statutory_due existed are left as they were.
   */
  private async applyStatutoryCapToLine(runId: number, employeeId: number, tx: Prisma.TransactionClient): Promise<void> {
    const line = await tx.payroll_run_lines.findFirst({ where: { payroll_run_id: runId, employee_id: employeeId } });
    if (!line?.statutory_due || line.finalized_at) return;
    const cuts = new Prisma.Decimal(line.absence_deduction)
      .plus(line.half_day_deduction)
      .plus(line.late_deduction)
      .plus(line.early_leave_deduction)
      .plus(line.break_deduction)
      .plus(line.after_leaving_deduction)
      .plus(line.sandwich_deduction)
      .plus(line.consecutive_late_deduction);
    const capped = capStatutory(line.monthly_pay, cuts, line.statutory_due as unknown as StatutoryDue, {
      eobi: line.eobi_carried_in,
      income_tax: line.income_tax_carried_in,
    });
    await tx.payroll_run_lines.update({ where: { id: line.id }, data: capped });
  }

  private async commitDiscretionaryDeductions(lineId: number, createdBy: string, tx: Prisma.TransactionClient): Promise<void> {
    await this.employeeLoans.commitLineDeduction(lineId, createdBy, tx);
    await this.securityDeposits.commitLineDeduction(lineId, createdBy, tx);
  }

  // Fixed school payroll cycle — see payroll-period.util.ts
  private computePayrollWindow(year: number, month: number) {
    return computePayrollWindow(year, month);
  }

  /**
   * TAFSD-271: lines on other real (non-test) runs whose dates overlap
   * [periodStart, periodEnd] for any of these employees. An employee is paid
   * for any given day by at most one run, so these block a new line. An
   * excluded employee has no line, so excluding them frees the dates.
   */
  private findOverlappingLines(employeeIds: number[], periodStart: Date, periodEnd: Date, ignoreRunIds: number[] = []) {
    if (employeeIds.length === 0) return Promise.resolve([]);
    return this.prisma.payroll_run_lines.findMany({
      where: {
        employee_id: { in: employeeIds },
        ...(ignoreRunIds.length ? { payroll_run_id: { notIn: ignoreRunIds } } : {}),
        payroll_runs: { is_test: false, period_start: { lte: periodEnd }, period_end: { gte: periodStart } },
      },
      select: {
        employee_id: true,
        employee_profiles: { select: { full_name: true, employee_code: true } },
        payroll_runs: {
          select: { id: true, period_start: true, period_end: true, kind: true, group_name: true, campuses: { select: { campus_name: true } } },
        },
      },
    });
  }

  private overlapMessage(conflicts: Awaited<ReturnType<PayrollService['findOverlappingLines']>>): string {
    const shown = conflicts.slice(0, 10).map((c) => {
      const who = c.employee_profiles.full_name ?? `Employee #${c.employee_id}`;
      const code = c.employee_profiles.employee_code ? ` (${c.employee_profiles.employee_code})` : '';
      const r = c.payroll_runs;
      return `${who}${code}: ${runKindLabel(r)} #${r.id}, ${r.period_start.toISOString().slice(0, 10)} to ${r.period_end.toISOString().slice(0, 10)}, ${r.campuses.campus_name}`;
    });
    const more = conflicts.length > 10 ? `; and ${conflicts.length - 10} more` : '';
    return (
      `These employees are already on a payroll run with overlapping dates: ${shown.join('; ')}${more}. ` +
      'Exclude them from that run first, or pick dates that do not overlap.'
    );
  }

  private async assertNoOverlap(employeeIds: number[], periodStart: Date, periodEnd: Date, ignoreRunIds: number[]) {
    const conflicts = await this.findOverlappingLines(employeeIds, periodStart, periodEnd, ignoreRunIds);
    if (conflicts.length > 0) throw new BadRequestException(this.overlapMessage(conflicts));
  }

  // Payroll runs are campus-level entities with no segment/department/
  // staff-category attribute of their own, so campus is the only dimension
  // that applies here.
  private assertCampusAccess(user: IJwtStaffPayload, campusId: number) {
    this.scope.assertCampus(user, campusId);
  }

  /** Non-throwing counterpart of assertCampusAccess, for turning a 403 into a
   * 404 on :id lookups — a 403 would confirm the run exists at another campus
   * and turn the route into an enumerator. */
  private canSeeRun(user: IJwtStaffPayload, campusId: number): boolean {
    try {
      this.assertCampusAccess(user, campusId);
      return true;
    } catch {
      return false;
    }
  }

  private scheduledMinutesPerDay(reportingTime: Date | null, leavingTime: Date | null): number {
    if (!reportingTime || !leavingTime) return 0;
    const start = reportingTime.getUTCHours() * 60 + reportingTime.getUTCMinutes();
    const end = leavingTime.getUTCHours() * 60 + leavingTime.getUTCMinutes();
    return Math.max(0, end - start);
  }

  private buildDaySegments(
    scans: zk_attendance_scans[],
    leavingTime: Date | null,
    record: AttendanceStaffDailyRow | null,
    reportingTime: Date | null = null,
  ) {
    const segments: {
      type: 'WORK' | 'BREAK' | 'OVERTIME' | 'DAY_OFF';
      start: string;
      end: string;
      isMissingOut?: boolean;
      reason?: string | null;
    }[] = [];

    if (record?.source === AttendanceSource.MANUAL && record.check_in_at) {
      segments.push(...manualDaySegments(record.check_in_at, record.check_out_at, parseManualBreaks(record.manual_breaks)));
      return segments;
    }

    if (
      record?.status === StaffAttendanceStatus.EXCUSED ||
      record?.status === StaffAttendanceStatus.SICK_LEAVE ||
      record?.status === StaffAttendanceStatus.CASUAL_LEAVE ||
      record?.status === StaffAttendanceStatus.ANNUAL_LEAVE
    ) {
      segments.push({ type: 'DAY_OFF', start: '00:00', end: '24:00' });
      return segments;
    }

    if (record?.status === StaffAttendanceStatus.UNPAID_LEAVE) {
      return segments;
    }

    if (record && !record.check_in_at && record.status !== StaffAttendanceStatus.ABSENT) {
      segments.push({ type: 'DAY_OFF', start: '00:00', end: '24:00' });
      return segments;
    }

    for (let i = 0; i + 1 < scans.length; i += 2) {
      const inTime = scans[i].scan_time;
      const outTime = scans[i + 1].scan_time;
      const isLastPair = i + 2 >= scans.length;

      if (isLastPair && leavingTime) {
        const leavingMinutes = leavingTime.getUTCHours() * 60 + leavingTime.getUTCMinutes();
        const outMinutes = outTime.getUTCHours() * 60 + outTime.getUTCMinutes();
        const inMinutes = inTime.getUTCHours() * 60 + inTime.getUTCMinutes();

        if (outMinutes > leavingMinutes && leavingMinutes > inMinutes) {
          const overtimeStart = new Date(outTime);
          overtimeStart.setUTCHours(leavingTime.getUTCHours(), leavingTime.getUTCMinutes(), 0, 0);
          segments.push({ type: 'WORK', start: inTime.toISOString(), end: overtimeStart.toISOString() });
          segments.push({ type: 'OVERTIME', start: overtimeStart.toISOString(), end: outTime.toISOString() });
          continue;
        }

        if (outMinutes > leavingMinutes) {
          segments.push({ type: 'OVERTIME', start: inTime.toISOString(), end: outTime.toISOString() });
          continue;
        }
      }

      segments.push({ type: 'WORK', start: inTime.toISOString(), end: outTime.toISOString() });

      // TAFSD-699: only the part of the gap inside the shift is a break.
      const gap = i + 2 < scans.length ? clipGapToShift(outTime, scans[i + 2].scan_time, reportingTime, leavingTime) : null;
      if (gap) {
        segments.push({ type: 'BREAK', start: gap.start.toISOString(), end: gap.end.toISOString() });
      }
    }

    if (scans.length > 0 && scans.length % 2 !== 0) {
      const lastInTime = scans[scans.length - 1].scan_time;
      const end = new Date(lastInTime.getTime() + 10 * 60 * 1000);
      segments.push({ type: 'WORK', start: lastInTime.toISOString(), end: end.toISOString(), isMissingOut: true });
    }

    return segments;
  }

  private groupScansByDate(scans: zk_attendance_scans[]): Map<string, zk_attendance_scans[]> {
    const byDate = new Map<string, zk_attendance_scans[]>();
    for (const scan of scans) {
      const key = scan.attendance_date.toISOString().slice(0, 10);
      const bucket = byDate.get(key);
      if (bucket) bucket.push(scan);
      else byDate.set(key, [scan]);
    }
    return byDate;
  }

  private async computeEmployeeLine(
    employee: EmployeeLineInput,
    campusId: number,
    periodStart: Date,
    periodEnd: Date,
    calendarRows: StaffCalendarRows,
    attendanceRecords: AttendanceStaffDailyRow[],
    scans: zk_attendance_scans[],
    isMapped: boolean,
    mandatorySaturdayDates?: Set<string>,
    shiftOverridesForEmployee?: Map<string, { start: Date | null; end: Date | null }>,
    fullPayOverride = false,
    progressionPeriods?: {
      employment_status: string;
      valid_from: Date;
      valid_to: Date | null;
      timings?: Prisma.JsonValue | null;
      monthly_pay?: Prisma.Decimal | null;
    }[],
    waivers: StatutoryWaivers = NO_WAIVERS,
    carriedIn: StatutoryCarry = NO_CARRY,
  ): Promise<ComputedLine> {
    const recordByDate = new Map(attendanceRecords.map((r) => [r.date.toISOString().slice(0, 10), r]));
    const scansByDate = this.groupScansByDate(scans);

    // TAFSD-277: a mid-cycle change to timings, working days or check-in
    // source only applies from its date. Each day is judged by the timings
    // period covering it (progression periods carry them, TAFSD-363).
    const timingPeriods: PeriodTimingsRow[] = (progressionPeriods ?? []).map((p) => ({
      valid_from: p.valid_from,
      timings: p.timings ?? null,
    }));
    const timingsFor = (d: Date) => timingsOnDate(timingPeriods, d);

    // Expected times are a weekly template within one timings period, so cache
    // per (period, weekday) rather than resolving every day.
    const expectedCache = new Map<
      string,
      { expectedCheckIn: Date | null; expectedCheckOut: Date | null; graceMinutes: number }
    >();
    const expectedFor = async (d: Date) => {
      const key = `${coveringPeriodIndex(timingPeriods, d)}:${d.getUTCDay()}`;
      let hit = expectedCache.get(key);
      if (!hit) {
        const r = await this.expectedTimes.resolveExpectedTimes(employee.id, campusId, new Date(d));
        hit = { expectedCheckIn: r.expectedCheckIn, expectedCheckOut: r.expectedCheckOut, graceMinutes: r.graceMinutes };
        expectedCache.set(key, hit);
      }
      return hit;
    };
    const everTimetable =
      employee.check_in_source === CheckInSource.TIMETABLE ||
      timingPeriods.some((p) => (p.timings as { check_in_source?: string } | null)?.check_in_source === CheckInSource.TIMETABLE);

    const [timetableActiveDays, makeupRescheduleDates, shiftOverrideDates] =
      everTimetable
        ? await Promise.all([
            this.calendarResolver.loadStaffTimetableActiveDays(employee.id),
            this.calendarResolver.loadStaffMakeupRescheduleDates(employee.id, addUtcDays(periodStart, -EDGE_LOOKUP_DAYS), addUtcDays(periodEnd, EDGE_LOOKUP_DAYS)),
            this.calendarResolver.loadStaffShiftOverrideDates(employee.id, addUtcDays(periodStart, -EDGE_LOOKUP_DAYS), addUtcDays(periodEnd, EDGE_LOOKUP_DAYS)),
          ])
        : [undefined, undefined, undefined];

    // The working-day pattern and check-in source in effect on a date, and so
    // whether it is a working day at all.
    const resolveDay = (d: Date) => {
      const daySnapshot = timingsFor(d);
      const daySchedule = daySnapshot
        ? scheduleFromSnapshot(daySnapshot)
        : {
            days_per_week: employee.days_per_week,
            employee_work_schedules: employee.employee_work_schedules,
            check_in_source: employee.check_in_source,
          };
      return this.calendarResolver.resolveStaffDayFromRows(
        calendarRows,
        new Date(d),
        employee.id,
        employee.department_id,
        employee.staff_category_id,
        employee.staff_categories?.code ?? null,
        daySchedule.days_per_week,
        daySchedule.employee_work_schedules,
        mandatorySaturdayDates,
        daySchedule.check_in_source,
        timetableActiveDays,
        makeupRescheduleDates,
        shiftOverrideDates,
      );
    };

    // Walk every calendar day in the period once and classify it — this array
    // is the single source of truth; every aggregate below is derived from it
    // so the per-day detail shown in the UI can never drift from the totals.
    //
    // Every working day always gets exactly one clock-in/clock-out pair. A
    // manual override (HR explicitly marking EXCUSED/ABSENT/etc.) always
    // wins. Otherwise: zero scans that day -> no clock-in -> absent. An odd
    // scan count -> a clock-in with no matching clock-out -> unresolved, not
    // guessed at. Only a clean, paired day falls back to the biometric status.
    const dailyBreakdown: DayBreakdownEntry[] = [];
    // Tenure windows are the single source of truth for which days this
    // employee was *expected to show up at all*. A day outside every window
    // (before a mid-cycle join, after a mid-cycle leave, or in the gap of a
    // rejoin) is never classified: it can't become an absence, has no
    // "next working day" to be sandwiched against, and simply isn't paid —
    // see afterLeavingDeduction below, which now covers all three cases.
    const fullPeriodDays = Math.floor((periodEnd.getTime() - periodStart.getTime()) / 86_400_000) + 1;
    const tenureWindows: TenureWindow[] = computeTenureWindows({
      periodStart,
      periodEnd,
      joinDate: employee.join_date ?? null,
      dateOfLeaving: employee.date_of_leaving ?? null,
      progression: progressionPeriods,
    });
    for (
      let d = new Date(periodStart);
      d <= periodEnd;
      d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1))
    ) {
      if (!isDateInAnyWindow(d, tenureWindows)) continue;
      const key = d.toISOString().slice(0, 10);
      const resolved = resolveDay(d);
      const record = recordByDate.get(key);
      const dayScans = scansByDate.get(key) ?? [];
      const dowDefault = (await expectedFor(d)) ?? {
        expectedCheckIn: employee.reporting_time,
        expectedCheckOut: employee.leaving_time,
        graceMinutes: employee.late_relaxation_minutes ?? 0,
      };
      // Date-specific shift override wins over the weekly-template cache above
      // (which only knows about day-of-week, not this exact date) — merged
      // per-field since a start-only or end-only override still falls
      // through to the normal schedule for the other side of the day.
      const dateOverride = shiftOverridesForEmployee?.get(key);
      const expected = dateOverride
        ? {
            expectedCheckIn: dateOverride.start ?? dowDefault.expectedCheckIn,
            expectedCheckOut: dateOverride.end ?? dowDefault.expectedCheckOut,
            graceMinutes: dowDefault.graceMinutes,
          }
        : dowDefault;

      // TAFSD-484/696: a day set by hand is charged only the breaks typed on
      // it, never ones read off the raw punches. With none typed (including
      // every override saved before breaks could be entered) it has none: a
      // stray punch after check-out must not become an unseen break, since
      // the timeline draws the override and would show no break at all.
      // TAFSD-699: on a punch day only the part of each gap inside the shift
      // is a break; time after the shift ends is not deducted.
      const breakMinutes =
        record?.source === AttendanceSource.MANUAL
          ? manualBreakMinutes(parseManualBreaks(record.manual_breaks) ?? [])
          : Math.round(shiftBreakMinutes(dayScans, expected.expectedCheckIn, expected.expectedCheckOut));

      let classification: DayClassification;
      if (
        record?.source === AttendanceSource.MANUAL ||
        record?.source === AttendanceSource.LEAVE
      ) {
        // A recorded override always wins, even on a holiday/off day — this is
        // what lets HR flip a day off with punches on it to PRESENT/etc.
        // A manual LATE whose entered check-in is on time reads as PRESENT
        // (see effectiveManualStatus) — covers overrides saved before
        // bulkMark started correcting this itself.
        classification =
          record.source === AttendanceSource.MANUAL
            ? effectiveManualStatus(
                record.status as DayClassification,
                record.check_in_at,
                expected.expectedCheckIn,
                expected.graceMinutes,
              )
            : (record.status as DayClassification);
      } else if (!resolved.isWorkingDay) {
        classification = 'DAY_OFF';
      } else if (dayScans.length === 0) {
        classification = 'ABSENT';
      } else if (dayScans.length % 2 !== 0) {
        classification = 'UNRESOLVED';
      } else if (
        record?.status === StaffAttendanceStatus.LATE ||
        // TAFSD-485: judge lateness from the first punch, the way early leave
        // is judged from the last one. The stored status can be a stale
        // PRESENT (a back-dated day, or a timing changed after the row was
        // written), which hid the late arrival while the early leave was cut.
        (expected.expectedCheckIn &&
          isLateCheckIn(dayScans[0].scan_time, expected.expectedCheckIn, expected.graceMinutes))
      ) {
        classification = 'LATE';
      } else {
        classification = 'PRESENT';
      }

      let segments = this.buildDaySegments(dayScans, expected.expectedCheckOut, record ?? null, expected.expectedCheckIn);
      if (!resolved.isWorkingDay && segments.length === 0) {
        segments = [{ type: 'DAY_OFF', start: '00:00', end: '24:00' }];
      }

      const manualClearsPunches =
        record?.source === AttendanceSource.MANUAL ||
        record?.source === AttendanceSource.LEAVE
          ? record.status === StaffAttendanceStatus.ABSENT ||
            record.status === StaffAttendanceStatus.EXCUSED ||
            record.status === StaffAttendanceStatus.SICK_LEAVE ||
            record.status === StaffAttendanceStatus.CASUAL_LEAVE ||
            record.status === StaffAttendanceStatus.ANNUAL_LEAVE ||
            record.status === StaffAttendanceStatus.UNPAID_LEAVE
          : false;

      const checkInAt =
        manualClearsPunches
          ? null
          : record?.source === AttendanceSource.MANUAL
            ? record.check_in_at
            : dayScans[0]?.scan_time ?? record?.check_in_at ?? null;
      const checkOutAt =
        manualClearsPunches
          ? null
          : record?.source === AttendanceSource.MANUAL
            ? record.check_out_at
            : dayScans.length > 0 && dayScans.length % 2 === 0
              ? dayScans[dayScans.length - 1].scan_time
              : record?.check_out_at ?? null;

      if (manualClearsPunches) {
        segments = [];
      }

      // Grace window is a gate, not a subsidy: if the employee arrives within
      // late_relaxation_minutes they pay nothing; if they exceed it they pay
      // for ALL late minutes (e.g. 6 min late with 5 min grace → 6 min deducted).
      let lateMinutes = 0;
      if (classification === 'LATE' && checkInAt && expected.expectedCheckIn) {
        const reportingMinutes =
          expected.expectedCheckIn.getUTCHours() * 60 + expected.expectedCheckIn.getUTCMinutes();
        const checkInMinutes = checkInAt.getUTCHours() * 60 + checkInAt.getUTCMinutes();
        const rawLate = checkInMinutes - reportingMinutes;
        const relaxation = expected.graceMinutes;
        lateMinutes = rawLate > relaxation ? rawLate : 0;
      }

      // TAFSD-434: checking out before the expected leaving time is deducted
      // per minute, like arriving late but with no grace window. A shift
      // override that moves check-out earlier is approved early leave: it
      // has already moved expectedCheckOut, so it costs nothing.
      let earlyLeaveMinutes = 0;
      if (
        resolved.isWorkingDay &&
        (classification === 'PRESENT' || classification === 'LATE') &&
        checkOutAt &&
        expected.expectedCheckOut
      ) {
        const leavingMinutes =
          expected.expectedCheckOut.getUTCHours() * 60 + expected.expectedCheckOut.getUTCMinutes();
        const checkOutMinutes = checkOutAt.getUTCHours() * 60 + checkOutAt.getUTCMinutes();
        earlyLeaveMinutes = Math.max(0, leavingMinutes - checkOutMinutes);
      }

      dailyBreakdown.push({
        date: key,
        is_working_day: resolved.isWorkingDay,
        day_type: resolved.dayType,
        day_description: resolved.description,
        classification,
        check_in_at: checkInAt?.toISOString() ?? null,
        check_out_at: checkOutAt?.toISOString() ?? null,
        break_minutes: manualClearsPunches ? 0 : breakMinutes,
        late_minutes: lateMinutes,
        early_leave_minutes: earlyLeaveMinutes,
        source: record?.source ?? (dayScans.length ? AttendanceSource.BIOMETRIC : null),
        segments,
        punches: dayScans.map((s) => ({
          at: s.scan_time.toISOString(),
          device_sn: s.device_sn,
          device_name: ZK_DEVICES[s.device_sn]?.name ?? s.device_sn,
          campus_code: ZK_DEVICES[s.device_sn]?.campusCode ?? null,
        })),
        overridden_by: record?.source === AttendanceSource.MANUAL ? record.marked_by : null,
        overridden_at: record?.source === AttendanceSource.MANUAL ? record.updated_at.toISOString() : null,
      });
    }

    // TAFSD-500: an off-block at either end of the cycle is sandwiched by the
    // nearest working day outside it, so look there too. Only when the cycle
    // really starts/ends on that day (not a mid-cycle join or leave), and only
    // for days that have already happened.
    const outsideWorkingDay = (from: Date, step: 1 | -1): OutsideWorkingDay | null => {
      const today = todayPkt();
      for (let n = 1; n <= EDGE_LOOKUP_DAYS; n++) {
        const d = addUtcDays(from, step * n);
        const key = d.toISOString().slice(0, 10);
        if (step < 0 && employee.join_date && d < employee.join_date) return null;
        if (step > 0 && employee.date_of_leaving && d > employee.date_of_leaving) return null;
        if (key >= today) return null;
        if (!resolveDay(d).isWorkingDay) continue;
        const record = recordByDate.get(key);
        const dayScans = scansByDate.get(key) ?? [];
        const manual = record?.source === AttendanceSource.MANUAL || record?.source === AttendanceSource.LEAVE;
        const classification: DayClassification = manual
          ? (record.status as DayClassification)
          : dayScans.length === 0
            ? 'ABSENT'
            : dayScans.length % 2 !== 0
              ? 'UNRESOLVED'
              : 'PRESENT';
        return {
          date: key,
          classification,
          is_working_day: true,
          check_in_at: (manual ? record.check_in_at : dayScans[0]?.scan_time)?.toISOString() ?? null,
          check_out_at:
            (manual ? record.check_out_at : dayScans.length > 1 ? dayScans[dayScans.length - 1].scan_time : null)?.toISOString() ?? null,
          punches: dayScans.map((s) => ({
            at: s.scan_time.toISOString(),
            device_sn: s.device_sn,
            device_name: ZK_DEVICES[s.device_sn]?.name ?? s.device_sn,
            campus_code: ZK_DEVICES[s.device_sn]?.campusCode ?? null,
          })),
        };
      }
      return null;
    };
    const firstDay = dailyBreakdown[0];
    const lastDay = dailyBreakdown[dailyBreakdown.length - 1];
    if (firstDay && !firstDay.is_working_day && firstDay.date === periodStart.toISOString().slice(0, 10)) {
      firstDay.prev_working_day = outsideWorkingDay(periodStart, -1);
    }
    if (lastDay && !lastDay.is_working_day && lastDay.date === periodEnd.toISOString().slice(0, 10)) {
      lastDay.next_working_day = outsideWorkingDay(periodEnd, 1);
    }

    const scheduledWorkingDays = dailyBreakdown.filter((d) => d.is_working_day).length;
    // Divisor for the daily rate stays the full cycle length even when the
    // breakdown was cut short at the date of leaving.
    const totalCalendarDays = fullPeriodDays;
    const presentDays = dailyBreakdown.filter((d) => d.classification === 'PRESENT' || d.classification === 'LATE').length;
    const lateDays = dailyBreakdown.filter((d) => d.classification === 'LATE').length;
    const halfDays = dailyBreakdown.filter((d) => d.classification === 'HALF_DAY').length;
    const absentDays = dailyBreakdown.filter((d) => d.classification === 'ABSENT').length;
    const excusedDays = dailyBreakdown.filter((d) =>
      d.classification === 'EXCUSED' ||
      d.classification === 'SICK_LEAVE' ||
      d.classification === 'CASUAL_LEAVE' ||
      d.classification === 'ANNUAL_LEAVE',
    ).length;
    const unpaidLeaveDays = dailyBreakdown.filter((d) => d.classification === 'UNPAID_LEAVE').length;
    const unresolvedDays = dailyBreakdown.filter((d) => d.classification === 'UNRESOLVED').length;
    const totalBreakMinutes = dailyBreakdown.reduce((sum, d) => sum + d.break_minutes, 0);
    const totalLateMinutes = dailyBreakdown.reduce((sum, d) => sum + d.late_minutes, 0);
    const totalEarlyLeaveMinutes = dailyBreakdown.reduce((sum, d) => sum + (d.early_leave_minutes ?? 0), 0);
    // Overtime is read back out of the segments already built above rather
    // than recomputed separately — one classification pass stays the single
    // source of truth for every aggregate, overtime included.
    const totalOvertimeMinutes = dailyBreakdown.reduce((sum, d) => {
      const segs = d.segments ?? [];
      return (
        sum +
        segs
          .filter((s) => s.type === 'OVERTIME')
          .reduce((m, s) => m + Math.max(0, (new Date(s.end).getTime() - new Date(s.start).getTime()) / 60000), 0)
      );
    }, 0);
    // Distinct days on which any overtime was worked — the basis for a
    // per-day overtime reward, as opposed to prorating total minutes into a
    // fractional day count.
    const overtimeDays = dailyBreakdown.filter((d) =>
      (d.segments ?? []).some(
        (s) => s.type === 'OVERTIME' && new Date(s.end).getTime() - new Date(s.start).getTime() > 0,
      ),
    ).length;

    // TAFSD-372: the pay in effect on each day of the cycle. A pay change or
    // salary increment effective mid-cycle pays the old rate before it and the
    // new rate from it; without one, this is the profile's pay as before.
    const payPeriods = (progressionPeriods ?? []).map((p) => ({ valid_from: p.valid_from, timings: null, pay: p.monthly_pay ?? null }));
    const profilePay = new Prisma.Decimal(employee.monthly_pay ?? 0);
    const payOn = (d: Date) => {
      const i = coveringPeriodIndex(payPeriods, d);
      return i < 0 || payPeriods[i].pay == null ? profilePay : new Prisma.Decimal(payPeriods[i].pay!);
    };
    const cycleDays: Date[] = [];
    for (let cd = new Date(periodStart); cd <= periodEnd; cd = new Date(Date.UTC(cd.getUTCFullYear(), cd.getUTCMonth(), cd.getUTCDate() + 1))) {
      cycleDays.push(cd);
    }
    const dayPay = new Map(cycleDays.map((cd) => [cd.toISOString().slice(0, 10), payOn(cd)]));
    // Decided 17 Oct 2026: pay by effective date starts with the cycle from
    // 26 Oct 2026. Earlier cycles keep paying the profile pay for the whole
    // cycle, as edits before then had no effective date.
    const payVaries =
      periodStart.getTime() >= PAY_BY_EFFECTIVE_DATE_FROM.getTime() &&
      [...dayPay.values()].some((v) => !v.equals([...dayPay.values()][0]));

    const payDaySum = [...dayPay.values()].reduce((sum, v) => sum.plus(v), new Prisma.Decimal(0));
    /** One month's salary, averaged across the cycle when pay changes mid-cycle. */
    const fullMonthPay = payVaries && totalCalendarDays > 0 ? payDaySum.dividedBy(totalCalendarDays) : profilePay;
    // TAFSD-434: a range that isn't a whole pay month (e.g. an 8-day custom
    // run) earns only its share of the salary, not the full salary with an
    // inflated daily rate. TAFSD-438: each day earns pay / days in its own
    // month, with no one-month cap, so a 1 Oct – 30 Nov run earns two months.
    const partialDivisor = partialMonthDivisor(periodStart, periodEnd);
    const rateDivisor = partialDivisor ?? totalCalendarDays;
    const monthlyPay =
      partialDivisor == null
        ? fullMonthPay
        : cycleDays.reduce(
            (sum, cd) =>
              sum.plus((payVaries ? dayPay.get(cd.toISOString().slice(0, 10)) ?? profilePay : profilePay).times(monthShareOfDay(cd))),
            new Prisma.Decimal(0),
          );
    const dailyRate = rateDivisor > 0 ? fullMonthPay.dividedBy(rateDivisor) : new Prisma.Decimal(0);
    /** The daily rate on one date: that day's pay over the rate divisor. */
    const rateOn = (key: string) =>
      payVaries && rateDivisor > 0 ? (dayPay.get(key) ?? profilePay).dividedBy(rateDivisor) : dailyRate;

    // Prefer the average Mon–Fri window across the cycle, each weekday judged
    // by the timings in effect on it (TAFSD-277); fall back to profile FIXED times.
    // Without a mid-cycle change this equals the weekly-template average.
    let scheduledMinutes = 0;
    let scheduledDayCount = 0;
    for (
      let wd = new Date(periodStart);
      wd <= periodEnd;
      wd = new Date(Date.UTC(wd.getUTCFullYear(), wd.getUTCMonth(), wd.getUTCDate() + 1))
    ) {
      const dow = wd.getUTCDay();
      if (dow < 1 || dow > 5) continue;
      const e = await expectedFor(wd);
      if (e?.expectedCheckIn && e?.expectedCheckOut) {
        scheduledMinutes += this.scheduledMinutesPerDay(e.expectedCheckIn, e.expectedCheckOut);
        scheduledDayCount++;
      }
    }
    if (scheduledDayCount > 0) {
      scheduledMinutes = Math.round(scheduledMinutes / scheduledDayCount);
    } else {
      scheduledMinutes = this.scheduledMinutesPerDay(employee.reporting_time, employee.leaving_time);
    }
    const perMinuteRate = scheduledMinutes > 0 ? dailyRate.dividedBy(scheduledMinutes) : new Prisma.Decimal(0);

    // "Pay full salary" waives every attendance-based deduction (and the
    // out-of-tenure proration). Statutory EOBI/income tax and loan/deposit
    // installments are not attendance-based and still apply.
    const zero = new Prisma.Decimal(0);
    // With pay varying across the cycle, each day is deducted at its own rate.
    const sumDays = (pick: (d: DayBreakdownEntry) => number) =>
      dailyBreakdown.reduce((sum, d) => {
        const units = pick(d);
        return units ? sum.plus(rateOn(d.date).times(units)) : sum;
      }, new Prisma.Decimal(0));
    const minuteRateDivisor = scheduledMinutes > 0 ? scheduledMinutes : 0;
    // TAFSD-437: "always full pay" on the profile waives the same attendance
    // deductions as this line's "pay full salary", every cycle. Unlike the
    // line switch it keeps the off-roster proration below: someone who joins
    // or leaves mid-cycle is still paid only for the days they were employed.
    const alwaysFullPay = employee.always_full_pay === true;
    const noAttendanceCuts = fullPayOverride || alwaysFullPay;
    // TAFSD-471/472: deductions switched off on this run, by type or by day.
    // With any switched off, every deduction is summed day by day (the same
    // arithmetic as the varying-pay path), skipping what is waived.
    const deductionWaivers = normalizeDeductionWaivers(waivers.deductions);
    const byDay = payVaries || hasDeductionWaivers(deductionWaivers);
    const unlessWaived = (kind: DeductionKind, pick: (d: DayBreakdownEntry) => number) => (d: DayBreakdownEntry) =>
      isDeductionWaived(deductionWaivers, kind, d.date) ? 0 : pick(d);
    const absenceDeduction = noAttendanceCuts
      ? zero
      : byDay
        ? sumDays(unlessWaived('ABSENCE', (d) => (d.classification === 'ABSENT' || d.classification === 'UNPAID_LEAVE' ? 1 : 0)))
        : dailyRate.times(absentDays + unpaidLeaveDays);
    const halfDayDeduction = noAttendanceCuts
      ? zero
      : byDay
        ? sumDays(unlessWaived('HALF_DAY', (d) => (d.classification === 'HALF_DAY' ? 0.5 : 0)))
        : dailyRate.dividedBy(2).times(halfDays);
    const lateDeduction = noAttendanceCuts
      ? zero
      : byDay
        ? minuteRateDivisor
          ? sumDays(unlessWaived('LATE', (d) => d.late_minutes)).dividedBy(minuteRateDivisor)
          : zero
        : perMinuteRate.times(totalLateMinutes);
    const earlyLeaveDeduction = noAttendanceCuts
      ? zero
      : byDay
        ? minuteRateDivisor
          ? sumDays(unlessWaived('EARLY_LEAVE', (d) => d.early_leave_minutes ?? 0)).dividedBy(minuteRateDivisor)
          : zero
        : perMinuteRate.times(totalEarlyLeaveMinutes);
    const breakDeduction = noAttendanceCuts
      ? zero
      : byDay
        ? minuteRateDivisor
          ? sumDays(unlessWaived('BREAK', (d) => d.break_minutes)).dividedBy(minuteRateDivisor)
          : zero
        : perMinuteRate.times(totalBreakMinutes);
    // Mark the days so the breakdown shows what was let off.
    for (const d of dailyBreakdown) {
      const off = DEDUCTION_KINDS.filter((k) => deductionWaivers.days[d.date]?.includes(k));
      if (off.length > 0) {
        d.waived_deductions = off;
        if (deductionWaivers.reasons[d.date]) d.waiver_reason = deductionWaivers.reasons[d.date];
      }
    }
    // Prorates the salary for every day the employee was off the roster — the
    // superset of three cases:
    //   * joined mid-cycle   — days before the join date
    //   * left mid-cycle     — days after the leaving date
    //   * rejoined mid-cycle — days in the gap between leaving and rejoining
    // Carried on the historical `after_leaving_deduction` column because the
    // old leaver-only semantics are a strict subset of this one; the column is
    // renamed only in docs, not on disk, to avoid an inflight schema change.
    const inTenureDays = totalWindowDays(tenureWindows);
    const afterLeavingDeduction = fullPayOverride
      ? zero
      : payVaries
        ? cycleDays
            .filter((cd) => !isDateInAnyWindow(cd, tenureWindows))
            .reduce((sum, cd) => sum.plus(rateOn(cd.toISOString().slice(0, 10))), new Prisma.Decimal(0))
        : dailyRate.times(Math.max(0, fullPeriodDays - inTenureDays));

    const [eobiRule, sessiRule, incomeTaxRule] = await Promise.all([
      this.payrollRules.findEffective('EOBI', periodEnd),
      this.payrollRules.findEffective('SESSI', periodEnd),
      this.payrollRules.findEffective('INCOME_TAX', periodEnd),
    ]);
    const incomeTaxValue = (incomeTaxRule?.value_json ?? {}) as { slabs?: { min: number; max: number | null; fixed_amount: number; rate_percent: number }[] };

    const eobiExempt = employee.eobi_exempt === true;
    const sessiExempt = employee.sessi_exempt === true;
    const { eobiDeduction, eobiEmployerCost, sessiEmployerCost } = calculateStatutoryContributions(
      {
        eobi: eobiRule ? ((eobiRule.value_json ?? {}) as { employer_percent?: number; employee_percent?: number; wage_base_amount?: number }) : null,
        sessi: sessiRule ? ((sessiRule.value_json ?? {}) as { employer_percent?: number; wage_base_amount?: number }) : null,
      },
      { eobi: eobiExempt || waivers.eobi, sessi: sessiExempt || waivers.sessi },
    );
    // Tax is assessed on the annualised full salary; a range owes the same
    // share of it as it earns of the month: a partial-month range (TAFSD-434)
    // and, from TAFSD-438, days off the roster too — a mid-cycle joiner or
    // leaver is taxed only on the days they are paid for.
    const earnedPay = Prisma.Decimal.max(0, monthlyPay.minus(afterLeavingDeduction));
    const incomeTaxDeduction = !waivers.income_tax && incomeTaxValue.slabs
      ? calculateMonthlyIncomeTax(fullMonthPay.times(12).toNumber(), incomeTaxValue.slabs)
          .times(fullMonthPay.isZero() ? 1 : earnedPay.dividedBy(fullMonthPay))
          .toDecimalPlaces(2)
      : new Prisma.Decimal(0);

    // TAFSD-500: EOBI and tax are capped at the pay left after the attendance
    // cuts, with anything owed from last cycle taken first in line. The
    // sandwich cuts aren't known yet here; applyStatutoryCapToLine re-caps
    // once they are.
    const statutoryDue: StatutoryDue = {
      eobi: eobiDeduction.toNumber(),
      income_tax: incomeTaxDeduction.toNumber(),
      eobi_employer: eobiEmployerCost.toNumber(),
      sessi_employer: sessiEmployerCost.toNumber(),
    };
    const attendanceCuts = absenceDeduction
      .plus(halfDayDeduction)
      .plus(lateDeduction)
      .plus(earlyLeaveDeduction)
      .plus(breakDeduction)
      .plus(afterLeavingDeduction);
    const capped = capStatutory(monthlyPay, attendanceCuts, statutoryDue, carriedIn);
    const totalDeductions = attendanceCuts.plus(capped.eobi_deduction).plus(capped.income_tax_deduction);
    const netPay = monthlyPay.minus(totalDeductions);

    return {
      has_salary: employee.monthly_pay != null && !employee.monthly_pay.isZero(),
      is_mapped: isMapped,
      has_punches: scans.some((s) => s.attendance_date >= periodStart && s.attendance_date <= periodEnd),
      scheduled_working_days: scheduledWorkingDays,
      total_calendar_days: totalCalendarDays,
      present_days: presentDays,
      late_days: lateDays,
      half_days: halfDays,
      absent_days: absentDays,
      excused_days: excusedDays,
      unpaid_leave_days: unpaidLeaveDays,
      unresolved_days: unresolvedDays,
      total_break_minutes: totalBreakMinutes,
      total_late_minutes: totalLateMinutes,
      total_early_leave_minutes: totalEarlyLeaveMinutes,
      total_overtime_minutes: Math.round(totalOvertimeMinutes),
      overtime_days: overtimeDays,
      // Standard 8h workday only when this employee's schedule can't be
      // resolved at all — used solely as the "1 day" divisor for a
      // per-day overtime reward rate at settlement time.
      scheduled_minutes_per_day: Math.round(scheduledMinutes) || 480,
      monthly_pay: monthlyPay.toDecimalPlaces(2),
      daily_rate: dailyRate.toDecimalPlaces(2),
      per_minute_rate: perMinuteRate.toDecimalPlaces(4),
      absence_deduction: absenceDeduction.toDecimalPlaces(2),
      half_day_deduction: halfDayDeduction.toDecimalPlaces(2),
      late_deduction: lateDeduction.toDecimalPlaces(2),
      early_leave_deduction: earlyLeaveDeduction.toDecimalPlaces(2),
      break_deduction: breakDeduction.toDecimalPlaces(2),
      eobi_deduction: capped.eobi_deduction,
      income_tax_deduction: capped.income_tax_deduction,
      eobi_employer_cost: capped.eobi_employer_cost,
      sessi_employer_cost: capped.sessi_employer_cost,
      statutory_due: statutoryDue,
      eobi_carried_in: carriedIn.eobi.toDecimalPlaces(2),
      income_tax_carried_in: carriedIn.income_tax.toDecimalPlaces(2),
      eobi_carried_out: capped.eobi_carried_out,
      income_tax_carried_out: capped.income_tax_carried_out,
      eobi_exempt: eobiExempt,
      sessi_exempt: sessiExempt,
      total_deductions: totalDeductions.toDecimalPlaces(2),
      net_pay: netPay.toDecimalPlaces(2),
      after_leaving_deduction: afterLeavingDeduction.toDecimalPlaces(2),
      full_pay_override: fullPayOverride,
      always_full_pay: alwaysFullPay,
      eobi_waived: waivers.eobi,
      deduction_waivers: deductionWaivers,
      sessi_waived: waivers.sessi,
      income_tax_waived: waivers.income_tax,
      daily_breakdown: dailyBreakdown,
    };
  }

  /**
   * Neither rule is ever auto-applied — this only detects candidate
   * instances from the ordered dailyBreakdown so they can be surfaced to an
   * admin for an explicit Apply/Exempt decision. See finalizeRun, which
   * blocks while any detected flag is still PENDING.
   *
   * Sandwich: any run of one or more consecutive non-working days — a
   * declared HOLIDAY, an ordinary WEEKEND, or a mix of both back to back —
   * becomes a candidate whenever the nearest working day on BOTH sides
   * (skipping other non-working days) was not worked (absent, unpaid
   * leave, or any approved leave). There's no minimum or maximum block
   * length: a single bracketed Sunday qualifies exactly like a 4-day
   * holiday-plus-weekend stretch — the whole off-block becomes unpaid.
   *
   * Consecutive-late: walks working days in order, skipping non-working
   * days (they don't break a streak); any late streak flushes into one flag
   * per streak with deduction_days = floor(streakLength / 3) — the mod-3
   * remainder (1-2 stray lates) never counts.
   */
  // Temporarily disabled — do not detect new 3-consecutive-late flags at all.
  // Flip back to true to re-enable; sandwich detection is untouched either way.
  private readonly CONSECUTIVE_LATE_RULE_ENABLED = false;

  /** A "pay full salary" or "always full pay" line never raises sandwich/late flags — nothing is deducted for them. */
  private detectFlagsForLine(line: { full_pay_override: boolean; always_full_pay?: boolean; daily_breakdown: DayBreakdownEntry[] }): DetectedFlag[] {
    return line.full_pay_override || line.always_full_pay ? [] : this.detectPayrollFlags(line.daily_breakdown);
  }

  private detectPayrollFlags(dailyBreakdown: DayBreakdownEntry[]): DetectedFlag[] {
    const flags: DetectedFlag[] = [];

    let i = 0;
    while (i < dailyBreakdown.length) {
      if (!dailyBreakdown[i].is_working_day) {
        let j = i;
        while (j < dailyBreakdown.length && !dailyBreakdown[j].is_working_day) j++;
        const runLength = j - i;
        let beforeIdx = i - 1;
        while (beforeIdx >= 0 && !dailyBreakdown[beforeIdx].is_working_day) beforeIdx--;
        let afterIdx = j;
        while (afterIdx < dailyBreakdown.length && !dailyBreakdown[afterIdx].is_working_day) afterIdx++;
        // TAFSD-500: a block touching the cycle's start or end is judged
        // against the working day just outside it, when known.
        const before =
          beforeIdx >= 0 ? dailyBreakdown[beforeIdx] : i === 0 ? (dailyBreakdown[0].prev_working_day ?? null) : null;
        const after =
          afterIdx < dailyBreakdown.length
            ? dailyBreakdown[afterIdx]
            : j === dailyBreakdown.length
              ? (dailyBreakdown[dailyBreakdown.length - 1].next_working_day ?? null)
              : null;
        if (
          before &&
          after &&
          NON_WORKED_CLASSIFICATIONS.has(before.classification) &&
          NON_WORKED_CLASSIFICATIONS.has(after.classification)
        ) {
          const dates = dailyBreakdown.slice(i, j).map((d) => d.date);
          flags.push({ flag_type: PayrollFlagType.SANDWICH, anchor_date: dates[0], dates, deduction_days: runLength });
        }
        i = j;
      } else {
        i++;
      }
    }

    if (this.CONSECUTIVE_LATE_RULE_ENABLED) {
      let streakDates: string[] = [];
      const flushLateStreak = () => {
        const groups = Math.floor(streakDates.length / 3);
        if (groups >= 1) {
          const dates = streakDates.slice(0, groups * 3);
          flags.push({ flag_type: PayrollFlagType.CONSECUTIVE_LATE, anchor_date: dates[0], dates, deduction_days: groups });
        }
        streakDates = [];
      };
      for (const day of dailyBreakdown) {
        if (!day.is_working_day) continue;
        if (day.classification === 'LATE') {
          streakDates.push(day.date);
        } else {
          flushLateStreak();
        }
      }
      flushLateStreak();
    }

    return flags;
  }

  /**
   * Upserts detected flags for one employee on a run, keyed by
   * (run, employee, type, anchor_date) so an admin's Apply/Exempt decision
   * survives a DRAFT regenerate even though the underlying line gets a new
   * id. Stale flags (no longer detected) are deleted, then the line's flag
   * deduction columns are recomputed from whatever APPLIED flags remain.
   */
  private async syncPayrollFlagsForEmployee(
    runId: number,
    employeeId: number,
    detected: DetectedFlag[],
    dailyRate: Prisma.Decimal,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const existingFlags = await tx.payroll_flags.findMany({
      where: { payroll_run_id: runId, employee_id: employeeId },
    });
    const existingByKey = new Map(
      existingFlags.map((f) => [`${f.flag_type}:${f.anchor_date.toISOString().slice(0, 10)}`, f]),
    );
    const seenKeys = new Set<string>();

    for (const flag of detected) {
      const key = `${flag.flag_type}:${flag.anchor_date}`;
      seenKeys.add(key);
      const deductionAmount = dailyRate.times(flag.deduction_days).toDecimalPlaces(2);
      const existing = existingByKey.get(key);
      if (existing) {
        await tx.payroll_flags.update({
          where: { id: existing.id },
          data: { dates: flag.dates, deduction_days: flag.deduction_days, deduction_amount: deductionAmount },
        });
      } else {
        await tx.payroll_flags.create({
          data: {
            payroll_run_id: runId,
            employee_id: employeeId,
            flag_type: flag.flag_type,
            anchor_date: new Date(`${flag.anchor_date}T00:00:00.000Z`),
            dates: flag.dates,
            deduction_days: flag.deduction_days,
            deduction_amount: deductionAmount,
          },
        });
      }
    }

    const staleIds = existingFlags
      .filter((f) => !seenKeys.has(`${f.flag_type}:${f.anchor_date.toISOString().slice(0, 10)}`))
      .map((f) => f.id);
    if (staleIds.length > 0) {
      await tx.payroll_flags.deleteMany({ where: { id: { in: staleIds } } });
    }

    await this.recomputeLineFlagDeductions(runId, employeeId, tx);
  }

  /**
   * The four base deductions (absence/half-day/late/break) stay exactly as
   * computeEmployeeLine produced them — flag deductions are an additive
   * layer folded in only from flags currently APPLIED, so a PENDING or
   * EXEMPTED flag never changes pay. Discretionary installments (security
   * deposit today; employee loans later, applied first) are then capped so
   * they never push net below zero; any shortfall carries to the next cycle.
   */
  private async recomputeLineFlagDeductions(
    runId: number,
    employeeId: number,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const line = await tx.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
    });
    if (!line) return;

    const [sandwichSum, lateSum] = await Promise.all([
      tx.payroll_flags.aggregate({
        where: { payroll_run_id: runId, employee_id: employeeId, flag_type: PayrollFlagType.SANDWICH, status: PayrollFlagStatus.APPLIED },
        _sum: { deduction_amount: true },
      }),
      tx.payroll_flags.aggregate({
        where: { payroll_run_id: runId, employee_id: employeeId, flag_type: PayrollFlagType.CONSECUTIVE_LATE, status: PayrollFlagStatus.APPLIED },
        _sum: { deduction_amount: true },
      }),
    ]);

    const sandwichDeduction = new Prisma.Decimal(sandwichSum._sum.deduction_amount ?? 0).toDecimalPlaces(2);
    const consecutiveLateDeduction = new Prisma.Decimal(lateSum._sum.deduction_amount ?? 0).toDecimalPlaces(2);

    await tx.payroll_run_lines.update({
      where: { id: line.id },
      data: {
        sandwich_deduction: sandwichDeduction,
        consecutive_late_deduction: consecutiveLateDeduction,
      },
    });
    await this.applyDiscretionaryDeductionsToLine(runId, employeeId, tx);
  }

  /**
   * Validates the run is still a DRAFT, applies the admin's Apply/Exempt
   * decision to one flag, and folds it into the line's pay. Endpoint for
   * the Flag Review panel — see PayrollController.
   */
  async decidePayrollFlag(
    runId: number,
    employeeId: number,
    flagId: number,
    status: 'APPLIED' | 'EXEMPTED',
    user: IJwtStaffPayload,
  ) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }

    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: { finalized_at: true },
    });
    if (line?.finalized_at) {
      throw new BadRequestException("Flags can only be decided before this employee's payroll line is finalized.");
    }

    const flag = await this.prisma.payroll_flags.findUnique({ where: { id: flagId } });
    if (!flag || flag.payroll_run_id !== runId || flag.employee_id !== employeeId) {
      throw new NotFoundException('Payroll flag not found on this run for this employee.');
    }

    await this.prisma.payroll_flags.update({
      where: { id: flagId },
      data: { status: status as PayrollFlagStatus, decided_by: user.sub, decided_at: new Date() },
    });
    await this.recomputeLineFlagDeductions(runId, employeeId);

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'FLAG_DECIDED',
      field: 'flag_id',
      new_value: String(flagId),
      changed_by: auditActorLabel(user),
      note: `${flag.flag_type} flag (${(flag.dates as string[]).join(', ')}) for employee ${employeeId} marked ${status}.`,
    });

    return this.getRun(runId, user);
  }

  // Shared by generateRun (persists a snapshot) and getAttendanceMatrix (reads
  // live, nothing persisted) — everything is loaded once for the whole batch
  // (not once per employee, let alone once per employee per day) and matched
  // in memory; a single employee-by-employee query loop here took minutes
  // over the network round-trip cost to the remote DB.
  private async computeEmployeeLinesForRange(
    employees: EmployeeLineInput[],
    campusId: number,
    periodStart: Date,
    periodEnd: Date,
    fullPayEmployeeIds: ReadonlySet<number> = new Set(),
    waiversByEmployee: ReadonlyMap<number, StatutoryWaivers> = new Map(),
  ): Promise<(ComputedLine & { employee_id: number })[]> {
    const employeeIds = employees.map((e) => e.id);
    // TAFSD-500: attendance and the calendar are loaded a little past both
    // ends so the sandwich rule can see the working day just outside the
    // cycle. Only the cycle's own days are classified and paid.
    const loadStart = addUtcDays(periodStart, -EDGE_LOOKUP_DAYS);
    const loadEnd = addUtcDays(periodEnd, EDGE_LOOKUP_DAYS);
    const [calendarRows, mandatoryByEmployee, shiftOverridesByEmployee, allAttendanceRecords, allScans, mappedRows, allProgressionRows] = await Promise.all([
      this.calendarResolver.loadStaffCalendarRows(campusId, loadStart, loadEnd),
      this.calendarResolver.loadMandatorySaturdayDatesForEmployees(employeeIds, loadStart, loadEnd),
      this.expectedTimes.loadShiftOverridesForEmployees(employeeIds, loadStart, loadEnd),
      this.prisma.attendance_staff_daily.findMany({
        where: { employee_id: { in: employeeIds }, date: { gte: loadStart, lte: loadEnd } },
      }),
      this.prisma.zk_attendance_scans.findMany({
        where: {
          employee_id: { in: employeeIds },
          person_type: 'STAFF',
          is_duplicate: false,
          attendance_date: { gte: loadStart, lte: loadEnd },
        },
        orderBy: { scan_time: 'asc' },
      }),
      // Mapping isn't date-scoped (a device_user_mappings row either exists or
      // doesn't) — used for the "Not Mapped" / "No Punches" tags.
      this.prisma.device_user_mappings.findMany({
        where: { employee_id: { in: employeeIds }, person_type: 'STAFF', is_active: true },
        select: { employee_id: true },
      }),
      // Progression periods that overlap the payroll cycle — the source of
      // truth for mid-cycle join/leave/rejoin windows (see tenure-window.util).
      // Overlap: valid_from before the day after periodEnd AND (valid_to IS NULL OR valid_to > periodStart).
      this.prisma.employee_progression_periods.findMany({
        where: {
          employee_id: { in: employeeIds },
          ...progressionOverlapWhere(periodStart, periodEnd),
        },
        select: {
          employee_id: true,
          employment_status: true,
          valid_from: true,
          valid_to: true,
          timings: true,
          monthly_pay: true,
        },
      }),
    ]);
    const mappedEmployeeIds = new Set(mappedRows.map((m) => m.employee_id));

    const attendanceByEmployee = new Map<number, AttendanceStaffDailyRow[]>();
    for (const r of allAttendanceRecords) {
      const bucket = attendanceByEmployee.get(r.employee_id);
      if (bucket) bucket.push(r);
      else attendanceByEmployee.set(r.employee_id, [r]);
    }
    const scansByEmployee = new Map<number, zk_attendance_scans[]>();
    for (const s of allScans) {
      if (s.employee_id == null) continue;
      const bucket = scansByEmployee.get(s.employee_id);
      if (bucket) bucket.push(s);
      else scansByEmployee.set(s.employee_id, [s]);
    }

    const progressionByEmployee = new Map<
      number,
      {
        employment_status: string;
        valid_from: Date;
        valid_to: Date | null;
        timings: Prisma.JsonValue | null;
        monthly_pay: Prisma.Decimal | null;
      }[]
    >();
    for (const row of allProgressionRows) {
      const bucket = progressionByEmployee.get(row.employee_id);
      const entry = {
        employment_status: row.employment_status,
        valid_from: row.valid_from,
        valid_to: row.valid_to,
        // TAFSD-277: each day is judged by the timings period covering it.
        timings: row.timings,
        // TAFSD-372: and paid at the pay in effect on it.
        monthly_pay: row.monthly_pay,
      };
      if (bucket) bucket.push(entry);
      else progressionByEmployee.set(row.employee_id, [entry]);
    }

    // TAFSD-500: EOBI / income tax the previous finalized cycle couldn't take.
    const previousLines = await this.prisma.payroll_run_lines.findMany({
      where: {
        employee_id: { in: employeeIds },
        finalized_at: { not: null },
        payroll_runs: { is_test: false, period_end: { lt: periodStart } },
      },
      select: {
        employee_id: true,
        eobi_carried_out: true,
        income_tax_carried_out: true,
        payroll_runs: { select: { period_end: true } },
      },
      orderBy: { payroll_runs: { period_end: 'desc' } },
    });
    const carryByEmployee = new Map<number, StatutoryCarry>();
    for (const prev of previousLines) {
      if (carryByEmployee.has(prev.employee_id)) continue; // newest first
      carryByEmployee.set(prev.employee_id, { eobi: prev.eobi_carried_out, income_tax: prev.income_tax_carried_out });
    }

    const lines = await Promise.all(
      employees.map(async (employee) => ({
        employee_id: employee.id,
        ...(await this.computeEmployeeLine(
          employee,
          campusId,
          periodStart,
          periodEnd,
          calendarRows,
          attendanceByEmployee.get(employee.id) ?? [],
          scansByEmployee.get(employee.id) ?? [],
          mappedEmployeeIds.has(employee.id),
          mandatoryByEmployee.get(employee.id) ?? new Set<string>(),
          shiftOverridesByEmployee.get(employee.id),
          fullPayEmployeeIds.has(employee.id),
          progressionByEmployee.get(employee.id),
          waiversByEmployee.get(employee.id),
          carryByEmployee.get(employee.id),
        )),
      })),
    );

    // marked_by holds users.id — swap it for a name so the UI can say who
    // overrode the day. One lookup for the whole batch.
    const markerIds = [
      ...new Set(
        lines.flatMap((l) => l.daily_breakdown.map((d) => d.overridden_by).filter((v): v is string => !!v)),
      ),
    ];
    if (markerIds.length > 0) {
      const users = await this.prisma.users.findMany({
        where: { id: { in: markerIds } },
        select: { id: true, full_name: true, username: true },
      });
      const nameById = new Map(users.map((u) => [u.id, u.full_name?.trim() || u.username]));
      for (const line of lines) {
        for (const day of line.daily_breakdown) {
          if (day.overridden_by) day.overridden_by = nameById.get(day.overridden_by) ?? day.overridden_by;
        }
      }
    }
    return lines;
  }

  /**
   * Regenerates exactly one employee's line on an existing run — the
   * employee-scoped counterpart to generateRun's "Regen All". Reuses the same
   * computeEmployeeLinesForRange/syncPayrollFlagsForEmployee machinery,
   * called with a single-employee roster, and upserts (never delete+recreate)
   * so the line keeps its id.
   */
  async regenerateLine(
    runId: number,
    employeeId: number,
    user: IJwtStaffPayload,
    fullPay?: boolean,
    waivers?: Partial<StatutoryWaivers>,
  ) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    if (run.is_test) {
      throw new BadRequestException('Test runs do not support per-employee regenerate — use "Generate Test Run" instead.');
    }

    const existingLine = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: { finalized_at: true, full_pay_override: true, eobi_waived: true, sessi_waived: true, income_tax_waived: true, deduction_waivers: true },
    });
    if (existingLine?.finalized_at) {
      throw new BadRequestException("This employee's payroll line is already finalized and cannot be regenerated.");
    }
    const fullPayFlag = fullPay ?? existingLine?.full_pay_override ?? false;
    const lineWaivers: StatutoryWaivers = { ...(existingLine ? waiversOf(existingLine) : NO_WAIVERS), ...waivers };

    const excluded = await this.prisma.payroll_run_exclusions.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: { id: true },
    });
    if (excluded) {
      throw new BadRequestException('This employee is excluded from this payroll run — use "Include" to bring them back first.');
    }

    const employee = await this.prisma.employee_profiles.findFirst({
      where: { id: employeeId, campus_id: run.campus_id, monthly_pay: { not: null } },
      select: this.employeeLineSelect,
    });
    if (!employee) {
      throw new BadRequestException("This employee is not on this run's campus, or has no monthly_pay set.");
    }
    if (!run.is_test) await this.assertNoOverlap([employeeId], run.period_start, run.period_end, [runId]);

    const [{ employee_id, ...lineData }] = await this.computeEmployeeLinesForRange(
      [employee],
      run.campus_id,
      run.period_start,
      run.period_end,
      fullPayFlag ? new Set([employeeId]) : undefined,
      new Map([[employeeId, lineWaivers]]),
    );
    const detected = this.detectFlagsForLine(lineData);

    await this.prisma.$transaction(async (tx) => {
      await tx.payroll_run_lines.upsert({
        where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id } },
        create: { payroll_run_id: runId, employee_id, ...lineData } as unknown as Prisma.payroll_run_linesCreateInput,
        update: lineData as unknown as Prisma.payroll_run_linesUpdateInput,
      });
      await this.syncPayrollFlagsForEmployee(runId, employee_id, detected, lineData.daily_rate, tx);
      await this.recomputeRunStatus(runId, tx);
    });

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_REGENERATED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: `Regenerated payroll line for employee ${employeeId}.`,
    });

    return this.getRun(runId, user);
  }

  /**
   * Turns "pay full salary" on or off for one employee's still-open line and
   * recomputes it. On: every attendance-based deduction (absence, half-day,
   * late, break, sandwich, consecutive-late) and any leaving-date proration is
   * waived; statutory deductions and loan/deposit installments still apply.
   */
  async setFullPayOverride(runId: number, employeeId: number, enabled: boolean, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const result = await this.regenerateLine(runId, employeeId, user, enabled);
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_FULL_PAY_OVERRIDE',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: `${enabled ? 'Enabled' : 'Disabled'} "pay full salary" for employee ${employeeId} on this payroll run.`,
    });
    return result;
  }
  /**
   * TAFSD-383: switch EOBI, SESSI and/or income tax off (or back on) for one
   * employee in this cycle only. The employee's profile exemptions are not
   * touched. Recomputes the line; a finalized line is locked.
   */
  async setStatutoryWaivers(runId: number, employeeId: number, waivers: Partial<StatutoryWaivers>, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const before = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: { eobi_waived: true, sessi_waived: true, income_tax_waived: true, deduction_waivers: true },
    });
    if (!before) throw new NotFoundException('This employee has no line on this payroll run.');
    const result = await this.regenerateLine(runId, employeeId, user, undefined, waivers);

    const labels: Record<StatutoryKey, string> = { eobi: 'EOBI', sessi: 'SESSI', income_tax: 'Income tax' };
    const prev = waiversOf(before);
    const changes = (Object.keys(labels) as StatutoryKey[])
      .filter((k) => waivers[k] !== undefined && waivers[k] !== prev[k])
      .map((k) => `${labels[k]} ${waivers[k] ? 'waived' : 'applied again'}`);
    if (changes.length > 0) {
      void this.auditLogs.log({
        entity_type: 'PAYROLL_RUN',
        entity_id: String(runId),
        action: 'LINE_STATUTORY_WAIVERS',
        field: 'employee_id',
        new_value: String(employeeId),
        changed_by: auditActorLabel(user),
        note: `${changes.join(', ')} for employee ${employeeId} on this payroll run only.`,
      });
    }
    return result;
  }

  /**
   * TAFSD-471/472: switch attendance deductions off (or back on) for one
   * employee on this run only — by type for the whole cycle, or on single
   * days (e.g. let off a late arrival on 14 Oct). The attendance itself is
   * untouched. Recomputes the line; a finalized line is locked.
   */
  async setDeductionWaivers(
    runId: number,
    employeeId: number,
    change: { types?: DeductionKind[]; date?: string; day_kinds?: DeductionKind[]; reason?: string },
    user: IJwtStaffPayload,
  ) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const [before, run] = await Promise.all([
      this.prisma.payroll_run_lines.findUnique({
        where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
        select: { deduction_waivers: true },
      }),
      this.prisma.payroll_runs.findUnique({ where: { id: runId }, select: { period_start: true, period_end: true } }),
    ]);
    if (!before || !run) throw new NotFoundException('This employee has no line on this payroll run.');
    if (change.types === undefined && change.date === undefined) {
      throw new BadRequestException('Say which deductions to switch off: types for the whole cycle, or a date.');
    }
    if (change.date) {
      const start = run.period_start.toISOString().slice(0, 10);
      const end = run.period_end.toISOString().slice(0, 10);
      if (change.date < start || change.date > end) {
        throw new BadRequestException(`${change.date} is not in this payroll cycle (${start} to ${end}).`);
      }
    }
    const prev = normalizeDeductionWaivers(before.deduction_waivers);
    const next = applyDeductionWaiverChange(prev, change);
    const result = await this.regenerateLine(runId, employeeId, user, undefined, { deductions: next });

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_DEDUCTION_WAIVERS',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: `Employee ${employeeId}, this payroll run only: ${describeDeductionWaivers(next)} (was: ${describeDeductionWaivers(prev)}).`,
    });
    return result;
  }

  /**
   * TAFSD-436: switch EOBI, SESSI and/or income tax off (or back on) for many
   * employees in this cycle at once. No employee_ids = every open line on the
   * run. Finalized and excluded lines are left alone, and so is anyone this
   * user may not change (counted as skipped rather than failing the batch).
   */
  async setStatutoryWaiversBulk(
    runId: number,
    dto: Partial<StatutoryWaivers> & { employee_ids?: number[] },
    user: IJwtStaffPayload,
  ) {
    const patch: Partial<StatutoryWaivers> = {};
    for (const key of ['eobi', 'sessi', 'income_tax'] as const) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('Choose EOBI, SESSI or income tax to switch on or off.');
    }
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    if (run.is_test) {
      throw new BadRequestException('Test runs do not support per-employee changes — use "Generate Test Run" instead.');
    }

    const openLines = await this.prisma.payroll_run_lines.findMany({
      where: {
        payroll_run_id: runId,
        finalized_at: null,
        ...(dto.employee_ids ? { employee_id: { in: dto.employee_ids } } : {}),
      },
      select: { employee_id: true },
    });
    const allowed: number[] = [];
    for (const { employee_id } of openLines) {
      try {
        await assertMayChangeEmployee(this.prisma, user, employee_id, 'payroll line');
        allowed.push(employee_id);
      } catch {
        // Counted as skipped below.
      }
    }
    const employees = allowed.length
      ? await this.prisma.employee_profiles.findMany({
          where: { id: { in: allowed }, campus_id: run.campus_id, monthly_pay: { not: null } },
          select: this.employeeLineSelect,
        })
      : [];
    if (employees.length > 0) {
      await this.assertNoOverlap(employees.map((e) => e.id), run.period_start, run.period_end, [runId]);
    }
    const { touched } = employees.length
      ? await this.upsertOpenLines(runId, run.campus_id, employees, run.period_start, run.period_end, patch)
      : { touched: 0 };
    const requested = dto.employee_ids ? dto.employee_ids.length : openLines.length;

    const labels: Record<StatutoryKey, string> = { eobi: 'EOBI', sessi: 'SESSI', income_tax: 'Income tax' };
    const changes = (Object.keys(patch) as StatutoryKey[]).map(
      (k) => `${labels[k]} ${patch[k] ? 'waived' : 'applied again'}`,
    );
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINES_STATUTORY_WAIVERS',
      changed_by: auditActorLabel(user),
      note: `${changes.join(', ')} for ${touched} employee(s) on this payroll run only (${requested - touched} skipped: finalized, excluded or not yours to change).`,
    });

    return { ...(await this.getRun(runId, user)), bulk_result: { updated: touched, skipped: requested - touched } };
  }


  /**
   * Finalizes (locks) exactly one employee's line, independent of the rest
   * of the run — the employee-scoped counterpart to finalizeRun's "Finalize
   * All". A cycle only rolls up to FINALIZED (see recomputeRunStatus) once
   * every employee has gone through here.
   */
  async finalizeLine(runId: number, employeeId: number, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    if (run.is_test) {
      throw new BadRequestException('Test runs do not support per-employee finalize — use "Finalize All" instead.');
    }

    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      include: { employee_profiles: { select: { user_id: true } } },
    });
    if (!line) throw new NotFoundException(`Payroll line for employee ${employeeId} not found on run ${runId}`);
    if (line.finalized_at) {
      throw new BadRequestException("This employee's payroll line is already finalized.");
    }
    if (line.unresolved_days > 0) {
      throw new BadRequestException(
        `Cannot finalize: ${line.unresolved_days} unresolved attendance day(s) for this employee ` +
          `(working days with no attendance record at all). Resolve them in the staff attendance register, ` +
          `then regenerate this line.`,
      );
    }
    const pendingFlags = await this.prisma.payroll_flags.count({
      where: { payroll_run_id: runId, employee_id: employeeId, status: PayrollFlagStatus.PENDING },
    });
    if (pendingFlags > 0) {
      throw new BadRequestException(
        `Cannot finalize: ${pendingFlags} flagged instance(s) of the sandwich or consecutive-late rules ` +
          `still need a decision (Apply or Exempt) for this employee.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await this.applyDiscretionaryDeductionsToLine(runId, employeeId, tx);
      await tx.payroll_run_lines.update({
        where: { id: line.id },
        data: { finalized_at: new Date(), finalized_by: user.sub },
      });
      await this.commitDiscretionaryDeductions(line.id, user.sub, tx);
      await this.recomputeRunStatus(runId, tx);
    });

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_FINALIZED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: `Finalized payroll line for employee ${employeeId}.`,
    });

    // Test runs are throwaway/repeatable — no reason to page a test employee
    // every time one gets finalized during testing. (run.is_test is already
    // rejected above, kept for parity with finalizeRun's notification guard.)
    // TAFSD-478: staff only hear about a run once it's released to them.
    if (!run.is_test && run.released_to_staff_at && line.employee_profiles.user_id) {
      const periodLabel = `${run.period_start.toISOString().slice(0, 10)} to ${run.period_end.toISOString().slice(0, 10)}`;
      void this.payrollNotice('finalized', employeeId, line.employee_profiles.user_id, periodLabel, runId)
        .catch((err) => this.logger.error(`Failed to send payroll-finalized notice for employee ${employeeId}`, err));
    }

    return this.getRun(runId, user);
  }

  /**
   * TAFSD-394: un-finalize — the reverse of finalizeLine. Takes back the
   * line's loan and security deposit postings and returns it to pending, so
   * it can be regenerated, excluded, or the whole run deleted. A disbursed /
   * settled line has been paid and stays locked.
   */
  async unfinalizeLine(runId: number, employeeId: number, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: { id: true, employee_id: true, finalized_at: true, disbursed_at: true },
    });
    if (!line) throw new NotFoundException(`Payroll line for employee ${employeeId} not found on run ${runId}`);
    if (!line.finalized_at) {
      throw new BadRequestException("This employee's payroll line is not finalized.");
    }
    if (line.disbursed_at) {
      throw new BadRequestException(
        `This employee's salary was already paid out on ${line.disbursed_at.toISOString().slice(0, 10)}, so the line cannot be un-finalized.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await this.unfinalizeLineTx(runId, line, tx);
      await this.recomputeRunStatus(runId, tx);
    });

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_UNFINALIZED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: `Un-finalized payroll line for employee ${employeeId}; loan and security deposit postings reversed.`,
    });

    return this.getRun(runId, user);
  }

  private async unfinalizeLineTx(runId: number, line: { id: number; employee_id: number }, tx: Prisma.TransactionClient) {
    // TAFSD-745: corrections were measured against this finalized line. Regenerating it
    // would count them twice, so they go first (unfinalizeRun skips the line with this reason).
    if ((await this.adjustments.countCorrections(runId, line.employee_id, tx)) > 0) {
      throw new BadRequestException(
        'This line has corrections recorded as adjustments, worked out from it as finalized. Cancel them first (latest first), or keep correcting it from Adjustments.',
      );
    }
    await this.securityDeposits.reverseLineDeduction(line.id, tx);
    await this.employeeLoans.reverseLineDeduction(line.id, tx);
    await tx.payroll_run_lines.update({
      where: { id: line.id },
      data: { finalized_at: null, finalized_by: null },
    });
    // Re-snapshot this line and the employee's other open lines against the
    // restored plans, as commitLineDeduction's recap does going forward.
    const open = await tx.payroll_run_lines.findMany({
      where: { employee_id: line.employee_id, finalized_at: null },
      select: { payroll_run_id: true },
    });
    for (const o of open) {
      await this.applyDiscretionaryDeductionsToLine(o.payroll_run_id, line.employee_id, tx);
    }
  }

  /**
   * Removes one employee from a still-pending payroll cycle — e.g. their
   * attendance wasn't reliably tracked this period, so their numbers
   * shouldn't be computed (or paid) yet. Deletes their line (and any flags,
   * which aren't cascade-linked to the line — see syncPayrollFlagsForEmployee)
   * and records the exclusion so "Regen All" and per-employee regenerate
   * leave them out until an explicit "Include" reverses it.
   */
  async excludeLine(runId: number, employeeId: number, dto: ExcludePayrollLineDto, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    if (run.is_test) {
      throw new BadRequestException('Test runs do not support excluding employees.');
    }

    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: { id: true, finalized_at: true },
    });
    if (line?.finalized_at) {
      throw new BadRequestException("This employee's payroll line is already finalized and cannot be excluded.");
    }
    // TAFSD-742: money already paid against this line (e.g. sent outside payroll) keeps it here.
    if ((await this.adjustments.countPaid(runId, employeeId)) > 0) {
      throw new BadRequestException(
        'This employee has adjustments already paid in this payroll, so the line cannot be excluded. A super admin can undo those payments first.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      if (line) {
        await tx.payroll_run_lines.delete({ where: { id: line.id } });
      }
      await tx.payroll_flags.deleteMany({ where: { payroll_run_id: runId, employee_id: employeeId } });
      // TAFSD-726: their adjustments wait; re-including the employee brings them back.
      await this.adjustments.unbindFromRun(runId, employeeId, tx);
      await tx.payroll_run_exclusions.upsert({
        where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
        create: { payroll_run_id: runId, employee_id: employeeId, reason: dto.reason ?? null, excluded_by: user.sub },
        update: { reason: dto.reason ?? null, excluded_by: user.sub, excluded_at: new Date() },
      });
      await this.recomputeRunStatus(runId, tx);
    });

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_EXCLUDED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: [`Excluded employee ${employeeId} from this payroll run.`, dto.reason].filter(Boolean).join(' '),
    });

    return this.getRun(runId, user);
  }

  /** Reverses excludeLine — re-computes the employee's line and removes the exclusion record. */
  async includeLine(runId: number, employeeId: number, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }

    const exclusion = await this.prisma.payroll_run_exclusions.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
    });
    if (!exclusion) {
      throw new NotFoundException('This employee is not excluded from this payroll run.');
    }

    const employee = await this.prisma.employee_profiles.findFirst({
      where: { id: employeeId, campus_id: run.campus_id, monthly_pay: { not: null } },
      select: this.employeeLineSelect,
    });

    if (!employee) {
      // No longer payroll-eligible (e.g. left, or monthly_pay cleared) — just
      // lift the exclusion, there's nothing to compute a line from.
      await this.prisma.payroll_run_exclusions.delete({ where: { id: exclusion.id } });
      await this.recomputeRunStatus(runId);
    } else {
      if (!run.is_test) await this.assertNoOverlap([employeeId], run.period_start, run.period_end, [runId]);
      const [{ employee_id, ...lineData }] = await this.computeEmployeeLinesForRange(
        [employee],
        run.campus_id,
        run.period_start,
        run.period_end,
      );
      const detected = this.detectFlagsForLine(lineData);

      await this.prisma.$transaction(async (tx) => {
        await tx.payroll_run_lines.upsert({
          where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id } },
          create: { payroll_run_id: runId, employee_id, ...lineData } as unknown as Prisma.payroll_run_linesCreateInput,
          update: lineData as unknown as Prisma.payroll_run_linesUpdateInput,
        });
        await this.syncPayrollFlagsForEmployee(runId, employee_id, detected, lineData.daily_rate, tx);
        await tx.payroll_run_exclusions.delete({ where: { id: exclusion.id } });
        await this.recomputeRunStatus(runId, tx);
      });
    }

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_INCLUDED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: `Re-included employee ${employeeId} on this payroll run.`,
    });

    return this.getRun(runId, user);
  }

  async generateRun(dto: GeneratePayrollRunDto, user: IJwtStaffPayload) {
    this.assertCampusAccess(user, dto.campus_id);

    const { periodStart, periodEnd } = this.computePayrollWindow(dto.year, dto.month);

    // Presence of employee_ids is what makes this a TEST run — scoped to
    // just those employees instead of every paid employee on the campus.
    const isTest = !!dto.employee_ids?.length;
    const onlyIds = !isTest && dto.only_employee_ids?.length ? [...new Set(dto.only_employee_ids)] : null;
    // TAFSD-641: a named, separate run for the picked employees. '' is the
    // campus run, which is what every generate without a name still targets.
    const groupName = dto.group_name?.trim() ?? '';
    if (groupName && isTest) {
      throw new BadRequestException('A test run cannot also be a separate named run.');
    }
    if (groupName && !onlyIds) {
      throw new BadRequestException('Pick the employees for a separate run; it only ever covers the employees picked for it.');
    }

    const roster = isTest
      ? await this.prisma.employee_profiles.findMany({
          where: { id: { in: dto.employee_ids }, campus_id: dto.campus_id, monthly_pay: { not: null } },
          select: this.employeeLineSelect,
        })
      : await this.prisma.employee_profiles.findMany({
          where: {
            campus_id: dto.campus_id,
            monthly_pay: { not: null },
            payroll_enabled: true,
            OR: cycleRosterStatusWhere(periodStart),
          },
          select: this.employeeLineSelect,
        });
    // TAFSD-458: a real run limited to employees picked in the generate modal.
    // A pick that can't be paid on this run is skipped with a reason rather
    // than failing everyone else's.
    const candidates = onlyIds ? roster.filter((e) => onlyIds.includes(e.id)) : roster;
    const skipped: SkippedEmployee[] = [];
    if (onlyIds && candidates.length !== onlyIds.length) {
      const onRoster = new Set(candidates.map((e) => e.id));
      skipped.push(...(await this.rosterSkipReasons(onlyIds.filter((id) => !onRoster.has(id)), dto.campus_id, periodStart)));
    }
    if (onlyIds && candidates.length === 0) {
      throw new BadRequestException(`None of the selected employees can be paid on this run. ${this.skippedSummary(skipped)}`);
    }
    if (candidates.length === 0) {
      throw new BadRequestException(
        isTest
          ? 'None of the selected employees belong to this campus with a monthly_pay set — nothing to calculate.'
          : 'No employees on this campus have a monthly_pay set yet — nothing to calculate.',
      );
    }
    if (isTest && candidates.length !== dto.employee_ids!.length) {
      throw new BadRequestException(
        'One or more selected employees are not on this campus or have no monthly_pay set — a test run can only include valid, payable employees.',
      );
    }

    const existing = await this.prisma.payroll_runs.findUnique({
      where: {
        run_slot: {
          campus_id: dto.campus_id,
          period_start: periodStart,
          period_end: periodEnd,
          is_test: isTest,
          kind: PayrollRunKind.REGULAR,
          group_name: groupName,
        },
      },
    });

    // TAFSD-271: a real run leaves out anyone already paid for these dates by
    // another run (usually a custom run), so no day is ever paid twice.
    let employees = candidates;
    if (!isTest) {
      const overlapping = await this.findOverlappingLines(
        candidates.map((e) => e.id),
        periodStart,
        periodEnd,
        existing ? [existing.id] : [],
      );
      const covered = new Set(overlapping.map((c) => c.employee_id));
      employees = candidates.filter((e) => !covered.has(e.id));
      if (onlyIds) {
        const seen = new Set<number>();
        for (const c of overlapping) {
          if (seen.has(c.employee_id)) continue;
          seen.add(c.employee_id);
          const r = c.payroll_runs;
          skipped.push({
            employee_id: c.employee_id,
            full_name: c.employee_profiles.full_name,
            employee_code: c.employee_profiles.employee_code,
            reason: `Already on ${runKindLabel(r)} #${r.id} (${r.period_start.toISOString().slice(0, 10)} to ${r.period_end.toISOString().slice(0, 10)}, ${r.campuses.campus_name}) for overlapping dates`,
          });
        }
      }
      if (employees.length === 0) {
        throw new BadRequestException(
          onlyIds
            ? `None of the selected employees can be paid on this run. ${this.skippedSummary(skipped)}`
            : 'Every payable employee on this campus is already on another payroll run with overlapping dates — nothing to calculate.',
        );
      }
    }
    // Picks whose line on this run is already finalized or excluded are left
    // alone by upsertOpenLines; say so instead of counting them as done.
    if (onlyIds && existing) {
      const ids = employees.map((e) => e.id);
      const [locked, excluded] = await Promise.all([
        this.prisma.payroll_run_lines.findMany({
          where: { payroll_run_id: existing.id, employee_id: { in: ids }, finalized_at: { not: null } },
          select: { employee_id: true },
        }),
        this.prisma.payroll_run_exclusions.findMany({
          where: { payroll_run_id: existing.id, employee_id: { in: ids } },
          select: { employee_id: true },
        }),
      ]);
      const leftAlone = [...locked, ...excluded].map((r) => r.employee_id);
      const profiles = leftAlone.length
        ? await this.prisma.employee_profiles.findMany({
            where: { id: { in: leftAlone } },
            select: { id: true, full_name: true, employee_code: true },
          })
        : [];
      const names = new Map(profiles.map((p) => [p.id, p]));
      for (const [rows, reason] of [
        [locked, 'Already finalized on this run (un-finalize the line to recompute it)'],
        [excluded, 'Excluded from this run (re-include them on the run page first)'],
      ] as const) {
        for (const { employee_id } of rows) {
          const e = names.get(employee_id);
          skipped.push({ employee_id, full_name: e?.full_name ?? null, employee_code: e?.employee_code ?? null, reason });
        }
      }
    }
    // Re-generating for the same period replaces it in place (recomputed from
    // current attendance data) rather than piling up duplicate drafts —
    // expected while real attendance data is still being backfilled. For a
    // test run this also applies even if it was previously finalized. A real
    // run that's fully complete (every line finalized) is no longer a hard
    // block either — see the "Regen All" branch below, which simply has
    // nothing left to touch in that case.
    const run = existing
      ? await this.prisma.payroll_runs.update({
          where: { id: existing.id },
          data: {
            notes: dto.notes,
            generated_by: user.sub,
            generated_at: new Date(),
            ...(existing.is_test && existing.status === PayrollRunStatus.FINALIZED
              ? { status: PayrollRunStatus.DRAFT, finalized_at: null }
              : {}),
          },
        })
      : await this.prisma.payroll_runs.create({
          data: {
            campus_id: dto.campus_id,
            period_start: periodStart,
            period_end: periodEnd,
            notes: dto.notes,
            generated_by: user.sub,
            is_test: isTest,
            kind: PayrollRunKind.REGULAR,
            group_name: groupName,
          },
        });

    let touchedCount = employees.length;

    if (!existing || isTest) {
      // New run, or a test-run regenerate: test runs stay fully disposable —
      // the whole point of test mode is being able to repeat generate ->
      // finalize -> settle as many times as needed — so both cases wipe (if
      // anything exists) and recompute the entire given roster from scratch.
      // A test-run regenerate still keeps each line's statutory waivers.
      const keptWaivers = new Map<number, StatutoryWaivers>();
      if (existing) {
        const old = await this.prisma.payroll_run_lines.findMany({
          where: { payroll_run_id: run.id },
          select: { employee_id: true, eobi_waived: true, sessi_waived: true, income_tax_waived: true, deduction_waivers: true },
        });
        old.forEach((l) => keptWaivers.set(l.employee_id, waiversOf(l)));
        await this.prisma.payroll_run_lines.deleteMany({ where: { payroll_run_id: run.id } });
      }
      const computedLines = await this.computeEmployeeLinesForRange(
        employees,
        dto.campus_id,
        periodStart,
        periodEnd,
        undefined,
        keptWaivers,
      );
      await this.prisma.payroll_run_lines.createMany({
        data: computedLines.map((line) => ({ payroll_run_id: run.id, ...line })) as unknown as Prisma.payroll_run_linesCreateManyInput[],
      });
      for (const line of computedLines) {
        const detected = this.detectFlagsForLine(line);
        await this.syncPayrollFlagsForEmployee(run.id, line.employee_id, detected, line.daily_rate);
      }
    } else {
      // "Regen All" on a real run: never touch an employee whose line is
      // already finalized/settled, or who's been deliberately excluded.
      touchedCount = (await this.upsertOpenLines(run.id, dto.campus_id, employees, periodStart, periodEnd)).touched;
    }

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(run.id),
      action: existing ? 'UPDATED' : 'CREATED',
      field: 'status',
      new_value: isTest ? 'DRAFT_TEST' : 'DRAFT',
      changed_by: auditActorLabel(user),
      note: `${existing ? 'Regenerated' : 'Generated'} payroll run${groupName ? ` "${groupName}"` : ''} for campus ${dto.campus_id}, ${dto.year}-${String(dto.month).padStart(2, '0')} (${touchedCount} of ${employees.length} employee(s) touched${isTest ? ', test' : ''}${onlyIds ? `, selected employees only, ${skipped.length} skipped` : ''}).`,
    });

    const result = await this.getRun(run.id, user);
    return onlyIds ? { ...result, touched_count: touchedCount, skipped_employees: skipped } : result;
  }

  /** TAFSD-458: why each picked employee isn't on this campus's roster for the cycle. */
  private async rosterSkipReasons(ids: number[], campusId: number, periodStart: Date): Promise<SkippedEmployee[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.employee_profiles.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        full_name: true,
        employee_code: true,
        campus_id: true,
        monthly_pay: true,
        payroll_enabled: true,
        employment_status: true,
        date_of_leaving: true,
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => {
      const e = byId.get(id);
      if (!e) return { employee_id: id, full_name: null, employee_code: null, reason: 'Employee not found' };
      const status = e.employment_status ?? 'ACTIVE';
      const reason =
        e.campus_id !== campusId
          ? 'Not on this campus'
          : e.monthly_pay == null
            ? 'No monthly pay set'
            : !e.payroll_enabled
              ? 'Payroll is switched off for them (Schedule & Pay tab)'
              : status === 'LEFT' || status === 'TERMINATED'
                ? 'Left before this payroll cycle'
                : `Status is ${status}; only ACTIVE employees (or those who left during the cycle) are paid`;
      return { employee_id: id, full_name: e.full_name, employee_code: e.employee_code, reason };
    });
  }

  private skippedSummary(skipped: SkippedEmployee[]): string {
    const shown = skipped
      .slice(0, 10)
      .map((s) => `${s.full_name ?? `Employee #${s.employee_id}`}${s.employee_code ? ` (${s.employee_code})` : ''}: ${s.reason}`);
    return shown.join('; ') + (skipped.length > 10 ? `; and ${skipped.length - 10} more` : '');
  }

  /**
   * Recomputes lines in place on a real run: never touches an employee whose
   * line is already finalized/settled, or who's been deliberately excluded
   * (see excludeLine). Everyone else, including someone with no line here
   * yet (e.g. a new hire), is upserted. Upsert keeps an existing line's id,
   * so it never orphans a payroll_settlements row or reshuffles
   * payroll_flags identity the way delete+recreate did.
   */
  private async upsertOpenLines(
    runId: number,
    campusId: number,
    employees: EmployeeLineInput[],
    periodStart: Date,
    periodEnd: Date,
    waiverPatch?: Partial<StatutoryWaivers>,
  ): Promise<{ touched: number; finalized: number; excluded: number }> {
    const [existingLines, exclusions] = await Promise.all([
      this.prisma.payroll_run_lines.findMany({
        where: { payroll_run_id: runId },
        select: { employee_id: true, finalized_at: true, full_pay_override: true, eobi_waived: true, sessi_waived: true, income_tax_waived: true, deduction_waivers: true },
      }),
      this.prisma.payroll_run_exclusions.findMany({
        where: { payroll_run_id: runId },
        select: { employee_id: true },
      }),
    ]);
    const lockedIds = new Set(existingLines.filter((l) => l.finalized_at).map((l) => l.employee_id));
    const excludedIds = new Set(exclusions.map((e) => e.employee_id));
    // Regen keeps each open line's "pay full salary" choice.
    const fullPayIds = new Set(existingLines.filter((l) => l.full_pay_override).map((l) => l.employee_id));
    // ...and its per-cycle EOBI / SESSI / income tax waivers (TAFSD-383).
    const waiversById = new Map(existingLines.map((l) => [l.employee_id, waiversOf(l)]));
    if (waiverPatch) {
      for (const e of employees) waiversById.set(e.id, { ...(waiversById.get(e.id) ?? NO_WAIVERS), ...waiverPatch });
    }
    const toCompute = employees.filter((e) => !lockedIds.has(e.id) && !excludedIds.has(e.id));

    if (toCompute.length > 0) {
      const computedLines = await this.computeEmployeeLinesForRange(
        toCompute,
        campusId,
        periodStart,
        periodEnd,
        fullPayIds,
        waiversById,
      );
      for (const { employee_id, ...lineData } of computedLines) {
        await this.prisma.payroll_run_lines.upsert({
          where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id } },
          create: { payroll_run_id: runId, employee_id, ...lineData } as unknown as Prisma.payroll_run_linesCreateInput,
          update: lineData as unknown as Prisma.payroll_run_linesUpdateInput,
        });
        const detected = this.detectFlagsForLine(lineData);
        await this.syncPayrollFlagsForEmployee(runId, employee_id, detected, lineData.daily_rate);
      }
    }
    await this.recomputeRunStatus(runId);
    return {
      touched: toCompute.length,
      finalized: employees.filter((e) => lockedIds.has(e.id)).length,
      excluded: employees.filter((e) => excludedIds.has(e.id)).length,
    };
  }

  /**
   * TAFSD-271: a custom run pays hand-picked employees over any date range,
   * treated as one salary month (see GenerateCustomPayrollRunDto). Employees
   * on several campuses get one run per campus, since a run's calendar
   * (holidays, Saturdays) is per campus. Re-generating the same campus and
   * dates adds to or recomputes that run in place, like "Regen All".
   */
  async generateCustomRun(dto: GenerateCustomPayrollRunDto, user: IJwtStaffPayload) {
    const periodStart = new Date(`${dto.period_start.slice(0, 10)}T00:00:00.000Z`);
    const periodEnd = new Date(`${dto.period_end.slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(periodStart.getTime()) || Number.isNaN(periodEnd.getTime()) || periodStart > periodEnd) {
      throw new BadRequestException('Pick a valid date range: the start date must be on or before the end date.');
    }
    const days = Math.floor((periodEnd.getTime() - periodStart.getTime()) / 86_400_000) + 1;
    if (days > MAX_MATRIX_DAYS) {
      throw new BadRequestException(`A custom payroll run can cover at most ${MAX_MATRIX_DAYS} days.`);
    }

    const ids = [...new Set(dto.employee_ids)];
    const employees = await this.prisma.employee_profiles.findMany({
      where: {
        AND: [this.scope.whereForEmployees(user)],
        id: { in: ids },
        monthly_pay: { not: null },
        campus_id: { not: null },
        OR: cycleRosterStatusWhere(periodStart),
      },
      select: { ...this.employeeLineSelect, campus_id: true },
    });
    if (employees.length !== ids.length) {
      const found = new Set(employees.map((e) => e.id));
      const missing = await this.prisma.employee_profiles.findMany({
        where: { id: { in: ids.filter((id) => !found.has(id)) } },
        select: { id: true, full_name: true, employee_code: true },
        take: 10,
      });
      const names = missing.map((m) => `${m.full_name ?? `Employee #${m.id}`}${m.employee_code ? ` (${m.employee_code})` : ''}`);
      throw new BadRequestException(
        `These employees can't be paid for these dates: ${names.join(', ')}${ids.length - employees.length > 10 ? ', and more' : ''}. ` +
          'They may be outside your access, have no campus or monthly pay set, or have left before the start date.',
      );
    }
    for (const e of employees) await assertMayChangeEmployee(this.prisma, user, e.id, 'payroll line');

    const byCampus = new Map<number, typeof employees>();
    for (const e of employees) {
      const campusId = e.campus_id!;
      this.assertCampusAccess(user, campusId);
      byCampus.set(campusId, [...(byCampus.get(campusId) ?? []), e]);
    }

    const sameWindowRuns = await this.prisma.payroll_runs.findMany({
      where: {
        campus_id: { in: [...byCampus.keys()] },
        period_start: periodStart,
        period_end: periodEnd,
        is_test: false,
        kind: PayrollRunKind.CUSTOM,
      },
    });
    await this.assertNoOverlap(ids, periodStart, periodEnd, sameWindowRuns.map((r) => r.id));

    const results: { run_id: number; campus_id: number; touched: number; finalized: number; excluded: number }[] = [];
    for (const [campusId, group] of byCampus) {
      const existing = sameWindowRuns.find((r) => r.campus_id === campusId);
      const run = existing
        ? await this.prisma.payroll_runs.update({
            where: { id: existing.id },
            data: { ...(dto.notes ? { notes: dto.notes } : {}), generated_by: user.sub, generated_at: new Date() },
          })
        : await this.prisma.payroll_runs.create({
            data: {
              campus_id: campusId,
              period_start: periodStart,
              period_end: periodEnd,
              notes: dto.notes,
              generated_by: user.sub,
              kind: PayrollRunKind.CUSTOM,
            },
          });
      const counts = await this.upsertOpenLines(run.id, campusId, group, periodStart, periodEnd);
      results.push({ run_id: run.id, campus_id: campusId, ...counts });

      void this.auditLogs.log({
        entity_type: 'PAYROLL_RUN',
        entity_id: String(run.id),
        action: existing ? 'UPDATED' : 'CREATED',
        field: 'status',
        new_value: 'DRAFT_CUSTOM',
        changed_by: auditActorLabel(user),
        note: `${existing ? 'Regenerated' : 'Generated'} custom payroll run for campus ${campusId}, ${dto.period_start.slice(0, 10)} to ${dto.period_end.slice(0, 10)} (${counts.touched} of ${group.length} employee(s) touched).`,
      });
    }

    return { period_start: dto.period_start.slice(0, 10), period_end: dto.period_end.slice(0, 10), runs: results };
  }

  /**
   * Same per-day classification as a payroll run's punch-card matrix, but
   * live and read-only — no payroll_runs/payroll_run_lines row is written.
   * Lets HR see attendance for an arbitrary date range (e.g. the HR
   * dashboard) without first generating a payroll run for that period.
   */
  private parseMatrixPeriod(periodStartStr: string, periodEndStr: string): { periodStart: Date; periodEnd: Date } {
    const periodStart = new Date(`${periodStartStr}T00:00:00.000Z`);
    const periodEnd = new Date(`${periodEndStr}T00:00:00.000Z`);
    if (Number.isNaN(periodStart.getTime()) || Number.isNaN(periodEnd.getTime()) || periodStart > periodEnd) {
      throw new BadRequestException('Invalid period_start/period_end');
    }
    // The matrix renders one column per day, and daily_breakdown carries one
    // object per employee per day — an unbounded range is a payload and
    // render bomb. Two pay cycles is well past any real use of this view.
    const days = Math.floor((periodEnd.getTime() - periodStart.getTime()) / 86_400_000) + 1;
    if (days > MAX_MATRIX_DAYS) {
      throw new BadRequestException(`Date range too large — pick ${MAX_MATRIX_DAYS} days or fewer.`);
    }
    return { periodStart, periodEnd };
  }

  // campus_id omitted -> "all employees" view over every campus the caller's
  // scope covers, or every active campus when campus is unrestricted.
  private async resolveMatrixCampusIds(user: IJwtStaffPayload, requestedCampusIds?: number[]): Promise<number[]> {
    if (requestedCampusIds?.length) {
      requestedCampusIds.forEach((id) => this.assertCampusAccess(user, id));
      return [...new Set(requestedCampusIds)];
    }
    const universalCampuses = this.scope.scopeOf(user).campuses;
    if (universalCampuses.length > 0) return universalCampuses;
    const campuses = await this.prisma.campuses.findMany({ where: { is_active: true }, select: { id: true } });
    return campuses.map((c) => c.id);
  }

  /** Returns sorted employee IDs matching the given filters for a campus — used by getAttendanceMatrix to paginate before computing lines. */
  private async getMatchingEmployeeIds(
    campusId: number,
    filters: Pick<AttendanceMatrixQueryDto, 'department_id' | 'segment_id' | 'staff_category_id' | 'search'>,
    user: IJwtStaffPayload,
    periodStart: Date,
  ): Promise<number[]> {
    const { department_id: departmentIds, segment_id: segmentIds, staff_category_id: staffCategoryIds, search } = filters;
    const keywords = search?.split(/\s+/).filter(Boolean) ?? [];
    const rows = await this.prisma.employee_profiles.findMany({
      where: {
        // The caller's scope (campus, segment, department, staff category) is
        // ANDed with the page filters rather than intersected id-by-id: a
        // filter that names only out-of-scope segments used to intersect to
        // [] and drop the segment condition entirely, showing every segment.
        AND: [
          this.scope.whereForEmployees(user),
          // Keyword search: every word must hit at least one field, in any order.
          ...keywords.map((word) => ({
            OR: [
              { full_name: { contains: word, mode: 'insensitive' as const } },
              { employee_code: { contains: word, mode: 'insensitive' as const } },
              { cnic: { contains: word, mode: 'insensitive' as const } },
              { job_title: { contains: word, mode: 'insensitive' as const } },
            ],
          })),
        ],
        campus_id: campusId,
        OR: cycleRosterStatusWhere(periodStart),
        ...(departmentIds?.length ? { department_id: { in: departmentIds } } : {}),
        ...(segmentIds?.length ? { segment_id: { in: segmentIds } } : {}),
        ...(staffCategoryIds?.length ? { staff_category_id: { in: staffCategoryIds } } : {}),
      },
      select: { id: true },
      orderBy: { full_name: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  private async computeMatrixLinesForCampus(
    campusId: number,
    periodStart: Date,
    periodEnd: Date,
    filters: Pick<AttendanceMatrixQueryDto, 'department_id' | 'segment_id' | 'staff_category_id' | 'search'> = {},
    employeeIdOverride?: number[],
  ) {
    const { department_id: departmentIds, segment_id: segmentIds, staff_category_id: staffCategoryIds, search } = filters;
    const keywords = search?.split(/\s+/).filter(Boolean) ?? [];
    const [campus, employees] = await Promise.all([
      this.prisma.campuses.findUnique({ where: { id: campusId }, select: { campus_name: true } }),
      this.prisma.employee_profiles.findMany({
        where: employeeIdOverride
          ? { id: { in: employeeIdOverride } }
          : {
          campus_id: campusId,
          // Same roster as generateRun: mid-cycle leavers are still paid for
          // part of the cycle, so they stay visible here too.
          OR: cycleRosterStatusWhere(periodStart),
          ...(departmentIds?.length ? { department_id: { in: departmentIds } } : {}),
          ...(segmentIds?.length ? { segment_id: { in: segmentIds } } : {}),
          ...(staffCategoryIds?.length ? { staff_category_id: { in: staffCategoryIds } } : {}),
          // Keyword search: every word must hit at least one field, in any order.
          ...(keywords.length
            ? {
                AND: keywords.map((word) => ({
                  OR: [
                    { full_name: { contains: word, mode: 'insensitive' as const } },
                    { employee_code: { contains: word, mode: 'insensitive' as const } },
                    { cnic: { contains: word, mode: 'insensitive' as const } },
                    { job_title: { contains: word, mode: 'insensitive' as const } },
                  ],
                })),
              }
            : {}),
        },
        select: {
          id: true,
          full_name: true,
          employee_code: true,
          job_title: true,
          photo_url: true,
          monthly_pay: true,
          reporting_time: true,
          leaving_time: true,
          late_relaxation_minutes: true,
          department_id: true,
          staff_category_id: true,
          staff_categories: { select: { code: true } },
          days_per_week: true,
          employee_work_schedules: { select: { day_of_week: true, is_working: true } },
          check_in_source: true,
          join_date: true,
          date_of_leaving: true,
          employment_status: true,
          eobi_exempt: true,
          sessi_exempt: true,
          always_full_pay: true,
        },
      }),
    ]);

    const [computedLines, progressionRows] = await Promise.all([
      this.computeEmployeeLinesForRange(employees, campusId, periodStart, periodEnd),
      // Same overlap query computeEmployeeLinesForRange uses for proration, so
      // the tenure shown matches the days payroll actually counts.
      this.prisma.employee_progression_periods.findMany({
        where: {
          employee_id: { in: employees.map((e) => e.id) },
          ...progressionOverlapWhere(periodStart, periodEnd),
        },
        select: { employee_id: true, employment_status: true, valid_from: true, valid_to: true },
      }),
    ]);
    const employeeById = new Map(employees.map((e) => [e.id, e]));
    const progressionByEmployee = new Map<number, typeof progressionRows>();
    for (const row of progressionRows) {
      progressionByEmployee.set(row.employee_id, [...(progressionByEmployee.get(row.employee_id) ?? []), row]);
    }

    return computedLines.map((line) => {
      const employee = employeeById.get(line.employee_id)!;
      return {
        employee_id: line.employee_id,
        campus_id: campusId,
        campus_name: campus?.campus_name ?? `Campus #${campusId}`,
        employee_profiles: {
          id: employee.id,
          full_name: employee.full_name,
          employee_code: employee.employee_code,
          job_title: employee.job_title,
          photo_url: employee.photo_url,
        },
        has_salary: line.has_salary,
        is_mapped: line.is_mapped,
        has_punches: line.has_punches,
        present_days: line.present_days,
        late_days: line.late_days,
        half_days: line.half_days,
        absent_days: line.absent_days,
        excused_days: line.excused_days,
        unpaid_leave_days: line.unpaid_leave_days,
        unresolved_days: line.unresolved_days,
        total_break_minutes: line.total_break_minutes,
        total_late_minutes: line.total_late_minutes,
        daily_breakdown: line.daily_breakdown,
        employment_status: employee.employment_status,
        tenure: describeCycleTenure({
          periodStart,
          periodEnd,
          joinDate: employee.join_date,
          dateOfLeaving: employee.date_of_leaving,
          progression: progressionByEmployee.get(employee.id),
        }),
      };
    });
  }

  // `all` skips pagination: the Excel export must contain every matching
  // employee, not just the page the screen happens to be showing.
  async getAttendanceMatrix(
    query: AttendanceMatrixQueryDto,
    user: IJwtStaffPayload,
    opts: { all?: boolean } = {},
  ) {
    const { periodStart, periodEnd } = this.parseMatrixPeriod(query.period_start, query.period_end);
    const campusIds = await this.resolveMatrixCampusIds(user, query.campus_id);

    // First pass: fetch only IDs (cheap) so we can paginate before the expensive line computation.
    const campusEmployeeIds = await Promise.all(
      campusIds.map(async (campusId) => {
        const ids = await this.getMatchingEmployeeIds(campusId, query, user, periodStart);
        return { campusId, ids };
      }),
    );

    const allEntries = campusEmployeeIds.flatMap(({ campusId, ids }) =>
      ids.map((id) => ({ campusId, employeeId: id })),
    );
    const total = allEntries.length;
    const page = opts.all ? 1 : (query.page ?? 1);
    const limit = opts.all ? Math.max(total, 1) : (query.limit ?? 50);
    const pageEntries = allEntries.slice((page - 1) * limit, page * limit);

    // Group this page's employees by campus for the second pass.
    const byCampus = new Map<number, number[]>();
    for (const { campusId, employeeId } of pageEntries) {
      if (!byCampus.has(campusId)) byCampus.set(campusId, []);
      byCampus.get(campusId)!.push(employeeId);
    }

    // Second pass: compute attendance lines only for this page's employees.
    const perCampusLines = await Promise.all(
      [...byCampus.entries()].map(([campusId, employeeIds]) =>
        this.computeMatrixLinesForCampus(campusId, periodStart, periodEnd, query, employeeIds),
      ),
    );

    return {
      campus_id: campusIds.length === 1 ? campusIds[0] : null,
      period_start: query.period_start,
      period_end: query.period_end,
      lines: perCampusLines.flat(),
      total,
      page,
      limit,
    };
  }

  // Mirrors the webpage exactly: sheet 1 is the same columns as the
  // Employee Lines table, sheet 2 is the same day-by-day punch card matrix,
  // color-coded to match. Includes a Campus column only when the request
  // spans more than one campus.
  async exportAttendanceMatrix(query: AttendanceMatrixQueryDto, user: IJwtStaffPayload): Promise<Buffer> {
    const matrix = await this.getAttendanceMatrix(query, user, { all: true });
    const includeCampusColumn = matrix.campus_id == null;
    type Line = (typeof matrix.lines)[number];

    const columns: EmployeeLineColumn<Line>[] = [
      { header: 'Employee', width: 26, getValue: (l) => l.employee_profiles?.full_name ?? `Employee #${l.employee_id}` },
      { header: 'Code', width: 14, getValue: (l) => l.employee_profiles?.employee_code ?? '' },
    ];
    if (includeCampusColumn) {
      columns.push({ header: 'Campus', width: 20, getValue: (l) => l.campus_name ?? '' });
    }
    columns.push(
      { header: 'Joined / Left in cycle', width: 34, getValue: (l) => tenureLabel(l.tenure) },
      { header: 'Present', width: 10, getValue: (l) => l.present_days },
      { header: 'Absent / Unpaid', width: 16, getValue: (l) => l.absent_days + (l.unpaid_leave_days ?? 0) },
      { header: 'Unresolved', width: 12, getValue: (l) => l.unresolved_days },
      { header: 'Late (min)', width: 12, getValue: (l) => l.total_late_minutes },
      { header: 'Break (min)', width: 12, getValue: (l) => l.total_break_minutes },
      { header: 'Tags', width: 24, getValue: (l) => tagLabels(l) },
    );

    const workbook = new ExcelJS.Workbook();
    addEmployeeLinesSheet(workbook, matrix.lines, columns);
    addMatrixSheet(workbook, matrix.lines, matrix.period_start, matrix.period_end, includeCampusColumn);

    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  // Same sheet layout as exportAttendanceMatrix, but with the full financial
  // columns a persisted payroll run's Employee Lines table shows — single
  // campus by construction (a run is always generated per-campus).
  async exportRun(id: number, user: IJwtStaffPayload): Promise<Buffer> {
    const run = await this.getRun(id, user);
    // daily_breakdown is stored as Json — it's always a DayBreakdownEntry[]
    // (written by computeEmployeeLine), just not typed that way by Prisma.
    type Line = Omit<(typeof run.payroll_run_lines)[number], 'daily_breakdown'> & { daily_breakdown: DayBreakdownEntry[] };
    const lines = run.payroll_run_lines as unknown as Line[];

    const columns: EmployeeLineColumn<Line>[] = [
      { header: 'Employee', width: 26, getValue: (l) => l.employee_profiles?.full_name ?? `Employee #${l.employee_id}` },
      { header: 'Code', width: 14, getValue: (l) => l.employee_profiles?.employee_code ?? '' },
      { header: 'Present', width: 10, getValue: (l) => l.present_days },
      { header: 'Absent / Unpaid', width: 16, getValue: (l) => l.absent_days + (l.unpaid_leave_days ?? 0) },
      { header: 'Unresolved', width: 12, getValue: (l) => l.unresolved_days },
      { header: 'Late (min)', width: 12, getValue: (l) => l.total_late_minutes },
      { header: 'Left early (min)', width: 16, getValue: (l) => l.total_early_leave_minutes },
      { header: 'Break (min)', width: 12, getValue: (l) => l.total_break_minutes },
      { header: 'Daily Rate', width: 14, getValue: (l) => Number(l.daily_rate) },
      { header: 'Total Pay', width: 14, getValue: (l) => Number(l.monthly_pay) },
      { header: 'Loan', width: 16, getValue: (l) => Number(l.loan_deduction) },
      { header: 'Security Deposit', width: 16, getValue: (l) => Number(l.security_deposit_deduction) },
      { header: 'Deductions', width: 14, getValue: (l) => Number(l.total_deductions) },
      { header: 'Net Pay', width: 14, getValue: (l) => Number(l.net_pay) },
      { header: 'Tags', width: 24, getValue: (l) => tagLabels(l) },
    ];
    // TAFSD-726: adjustments on top of net pay, and how much of that is paid.
    if (lines.some((l) => l.adjustments.length > 0)) {
      const sum = (l: Line, paidOnly: boolean) =>
        l.adjustments.filter((a) => !paidOnly || a.status === 'PAID').reduce((t, a) => t + a.amount, 0);
      columns.push(
        { header: 'Adjustments', width: 14, getValue: (l) => sum(l, false) },
        { header: 'Adjustments Paid', width: 16, getValue: (l) => sum(l, true) },
        {
          header: 'Adjustment Details',
          width: 36,
          getValue: (l) =>
            l.adjustments
              .map((a) => `${a.kind_label} ${a.amount >= 0 ? '+' : ''}${a.amount}: ${a.reason}${a.paid_outside_text ? ` (paid ${a.paid_outside_text})` : ''}`)
              .join('; '),
        },
      );
    }
    if (lines.some((l) => l.disbursed_at)) {
      columns.push({
        header: 'Disbursed',
        width: 16,
        getValue: (l) => (l.disbursed_at ? l.disbursed_at.toISOString().slice(0, 10) : ''),
      });
    }
    if (lines.some((l) => l.finalized_at)) {
      columns.push({
        header: 'Finalized',
        width: 16,
        getValue: (l) => (l.finalized_at ? l.finalized_at.toISOString().slice(0, 10) : ''),
      });
    }

    const workbook = new ExcelJS.Workbook();
    addEmployeeLinesSheet(workbook, lines, columns);
    addMatrixSheet(
      workbook,
      lines,
      run.period_start.toISOString().slice(0, 10),
      run.period_end.toISOString().slice(0, 10),
      false,
    );

    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /**
   * Campus part of a run query: the requested campuses (each asserted), else
   * the caller's campus scope, else every campus.
   */
  private runCampusWhere(user: IJwtStaffPayload, requested?: number[]): Prisma.payroll_runsWhereInput {
    if (requested?.length) {
      for (const id of requested) this.assertCampusAccess(user, id);
      return { campus_id: { in: requested } };
    }
    const scoped = this.scope.scopeOf(user).campuses;
    return scoped.length > 0 ? { campus_id: { in: [...scoped] } } : {};
  }

  /**
   * TAFSD-641: runs with at least one employee who fits every staff filter
   * picked (segment, department, category, subtype). A run has none of these
   * of its own (a campus run spans them all), so this goes by where each
   * employee on the run is now. Null when no staff filter is set.
   */
  private runStaffWhere(f: PayrollRunStaffFilters): Prisma.payroll_runsWhereInput | null {
    const employee: Prisma.employee_profilesWhereInput[] = [];
    if (f.segment_id?.length) employee.push({ segment_id: { in: f.segment_id } });
    if (f.department_id?.length) employee.push({ department_id: { in: f.department_id } });
    if (f.staff_category_id?.length) employee.push({ staff_category_id: { in: f.staff_category_id } });
    if (f.subtype?.length) {
      const named = f.subtype.filter((t): t is Exclude<PayrollSubtypeFilter, 'UNCLASSIFIED'> => t !== 'UNCLASSIFIED');
      const or: Prisma.employee_profilesWhereInput[] = [];
      if (named.length) or.push({ employment_subtype: { in: named } });
      // As on the Employee Directory: unclassified is an ACTIVE employee with
      // no subtype yet (anyone who has left has none either).
      if (f.subtype.includes('UNCLASSIFIED')) or.push({ employment_subtype: null, employment_status: 'ACTIVE' });
      employee.push({ OR: or });
    }
    if (employee.length === 0) return null;
    return { payroll_run_lines: { some: { employee_profiles: { AND: employee } } } };
  }

  /** TAFSD-641: every filter is multi-select, and an empty one means all. */
  async listRuns(query: ListPayrollRunsQueryDto, user: IJwtStaffPayload) {
    const and: Prisma.payroll_runsWhereInput[] = [this.runCampusWhere(user, query.campus_id)];
    if (query.status?.length) and.push({ status: { in: query.status as PayrollRunStatus[] } });
    if (query.type?.length) {
      const byType: Record<PayrollRunType, Prisma.payroll_runsWhereInput> = {
        CAMPUS: { is_test: false, kind: PayrollRunKind.REGULAR, group_name: '' },
        SEPARATE: { is_test: false, kind: PayrollRunKind.REGULAR, NOT: { group_name: '' } },
        CUSTOM: { is_test: false, kind: PayrollRunKind.CUSTOM },
        TEST: { is_test: true },
      };
      and.push({ OR: query.type.map((t) => byType[t]) });
    }
    if (query.cycle?.length) {
      and.push({
        OR: query.cycle.map((c) => {
          const [y, m] = c.split('-').map(Number);
          return { period_end: { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) } };
        }),
      });
    }

    const staff = this.runStaffWhere(query);
    if (staff) and.push(staff);

    const runs = await this.prisma.payroll_runs.findMany({
      where: { AND: and },
      include: {
        campuses: { select: { id: true, campus_name: true } },
        _count: { select: { payroll_run_lines: true } },
      },
      // Newest cycle first; a campus's run and its separate runs sit together.
      orderBy: [{ period_start: 'desc' }, { campus_id: 'asc' }, { group_name: 'asc' }, { id: 'desc' }],
    });
    if (runs.length === 0) return [];

    const sums = await this.prisma.payroll_run_lines.groupBy({
      by: ['payroll_run_id'],
      where: { payroll_run_id: { in: runs.map((r) => r.id) } },
      _sum: { net_pay: true, total_deductions: true, unresolved_days: true },
      // TAFSD-720: a run reads FINALIZED once every line is finalized, which
      // says nothing about who's been paid. Counting a field counts its
      // non-null values: finalized lines, and disbursed (paid) lines.
      _count: { _all: true, finalized_at: true, disbursed_at: true },
    });
    const sumByRunId = new Map(sums.map((s) => [s.payroll_run_id, s]));

    // TAFSD-726: a paid line with an adjustment still to pay isn't done.
    const outstanding = await this.prisma.payroll_adjustments.findMany({
      where: { payroll_run_id: { in: runs.map((r) => r.id) }, status: PayrollAdjustmentStatus.APPLIED },
      select: { payroll_run_id: true, employee_id: true },
      distinct: ['payroll_run_id', 'employee_id'],
    });
    const paidWithOutstanding = new Map<number, number>();
    if (outstanding.length > 0) {
      const paidLines = await this.prisma.payroll_run_lines.findMany({
        where: {
          disbursed_at: { not: null },
          OR: outstanding.map((o) => ({ payroll_run_id: o.payroll_run_id!, employee_id: o.employee_id })),
        },
        select: { payroll_run_id: true },
      });
      for (const l of paidLines) paidWithOutstanding.set(l.payroll_run_id, (paidWithOutstanding.get(l.payroll_run_id) ?? 0) + 1);
    }

    return runs.map((run) => {
      const s = sumByRunId.get(run.id);
      const adjustmentsDue = paidWithOutstanding.get(run.id) ?? 0;
      return {
        ...run,
        totals: s?._sum ?? { net_pay: null, total_deductions: null, unresolved_days: null },
        progress: {
          lines: s?._count._all ?? 0,
          finalized: s?._count.finalized_at ?? 0,
          // Fully paid: salary paid and no adjustment left to pay.
          paid: (s?._count.disbursed_at ?? 0) - adjustmentsDue,
          adjustments_due: adjustmentsDue,
        },
      };
    });
  }

  /**
   * TAFSD-641: GET hr/payroll/runs/search-simple. Finds runs by number, name,
   * campus, or an employee's name or code on the run. An empty q returns [].
   * Returns only what identifies a run; the list endpoint returns full rows.
   * Scoped like listRuns, so it can never find a run the list would hide.
   */
  async searchSimple(query: SearchPayrollRunsQueryDto, user: IJwtStaffPayload) {
    const q = query.q?.trim() ?? '';
    if (!q) return [];
    const runNumber = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : null;
    const contains = { contains: q, mode: Prisma.QueryMode.insensitive };
    const match: Prisma.payroll_runsWhereInput[] = [
      { group_name: contains },
      { campuses: { campus_name: contains } },
      {
        payroll_run_lines: {
          some: { employee_profiles: { OR: [{ full_name: contains }, { employee_code: contains }] } },
        },
      },
    ];
    if (runNumber !== null && Number.isSafeInteger(runNumber)) match.unshift({ id: runNumber });

    const runs = await this.prisma.payroll_runs.findMany({
      where: {
        AND: [
          this.runCampusWhere(user, query.campus_id),
          ...[this.runStaffWhere(query)].filter((w): w is Prisma.payroll_runsWhereInput => w !== null),
          { OR: match },
        ],
      },
      select: {
        id: true,
        period_start: true,
        period_end: true,
        status: true,
        kind: true,
        is_test: true,
        group_name: true,
        campuses: { select: { id: true, campus_name: true } },
      },
      orderBy: [{ period_start: 'desc' }, { id: 'desc' }],
      take: 20,
    });
    return runs;
  }

  /**
   * TAFSD-738: find employees on ONE run, for the run page's search box.
   * Matches what people type: name, employee code, CNIC (with or without
   * dashes) and raw device PIN digits (rebuilt into code patterns, the same
   * way as the employee search). Only that run's lines are searched, and the
   * run must be one the caller may open, so it shows nothing the run page
   * doesn't. An empty q returns []. Returns a small projection, not lines.
   */
  async searchRunLines(runId: number, q: string | undefined, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({
      where: { id: runId },
      select: { id: true, campus_id: true },
    });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    const term = (q ?? '').trim();
    if (!term) return [];

    const contains = (value: string) => ({ contains: value, mode: Prisma.QueryMode.insensitive });
    const digits = term.replace(/[\s-]/g, '');
    const match: Prisma.employee_profilesWhereInput[] = [
      { full_name: contains(term) },
      { employee_code: contains(term) },
      { cnic: contains(term) },
    ];
    if (/^\d+$/.test(digits)) {
      for (const pattern of employeeCodePatternsFromDigits(digits)) {
        match.push({ employee_code: contains(pattern) });
      }
      // CNICs are stored as 12345-1234567-1; people often type the 13 digits.
      if (digits.length === 13) {
        match.push({ cnic: contains(`${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`) });
      }
    }

    const lines = await this.prisma.payroll_run_lines.findMany({
      where: { payroll_run_id: run.id, employee_profiles: { OR: match } },
      select: {
        employee_id: true,
        employee_profiles: { select: { full_name: true, employee_code: true } },
      },
      orderBy: { employee_profiles: { full_name: 'asc' } },
    });
    return lines.map((l) => ({
      employee_id: l.employee_id,
      full_name: l.employee_profiles?.full_name ?? null,
      employee_code: l.employee_profiles?.employee_code ?? null,
    }));
  }

  /** TAFSD-726: an adjustment as the API returns it. */
  private adjustmentView(a: {
    id: number;
    employee_id: number;
    payroll_run_id: number | null;
    created_on_run_id: number | null;
    apply_period_start: Date;
    amount: Prisma.Decimal;
    kind: PayrollAdjustmentKind;
    reason: string;
    status: PayrollAdjustmentStatus;
    paid_at: Date | null;
    paid_with_line: boolean;
    paid_via: PayrollAdjustmentPaidVia | null;
    paid_reference: string | null;
    carried_from_id: number | null;
    deposit_transaction_id: number | null;
    correction?: Prisma.JsonValue | null;
    created_at: Date;
  }) {
    return {
      id: a.id,
      employee_id: a.employee_id,
      payroll_run_id: a.payroll_run_id,
      created_on_run_id: a.created_on_run_id,
      apply_period_start: a.apply_period_start.toISOString().slice(0, 10),
      apply_month: cycleMonthLabel(a.apply_period_start),
      amount: Number(a.amount),
      kind: a.kind,
      kind_label: ADJUSTMENT_KIND_LABEL[a.kind],
      reason: a.reason,
      status: a.status,
      paid_at: a.paid_at?.toISOString() ?? null,
      paid_with_line: a.paid_with_line,
      // TAFSD-742: paid outside payroll (IBFT, cash, cheque).
      paid_via: a.paid_via,
      paid_reference: a.paid_reference,
      paid_outside_text: paidOutsideText(a) || null,
      carried_from_id: a.carried_from_id,
      linked_to_npd: a.deposit_transaction_id !== null,
      // TAFSD-745: worked out from attendance by Recalculate; amount and type can't be edited.
      is_correction: a.correction != null,
      created_at: a.created_at.toISOString(),
    };
  }

  async getRun(id: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id }, include: runInclude });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${id} not found`);
    }
    const withFields = this.attachDerivedFieldsToLines(run);
    const [tenure, adjustments, carried] = await Promise.all([
      this.cycleTenureByEmployee(
        run.payroll_run_lines.map((l) => l.employee_id),
        run.period_start,
        run.period_end,
      ),
      this.adjustments.forRun(run.id),
      this.adjustments.carriedFromRun(run.id),
    ]);
    const adjustmentsByEmployee = new Map<number, ReturnType<typeof this.adjustmentView>[]>();
    for (const a of adjustments) {
      const bucket = adjustmentsByEmployee.get(a.employee_id) ?? [];
      bucket.push(this.adjustmentView(a));
      adjustmentsByEmployee.set(a.employee_id, bucket);
    }
    return {
      ...withFields,
      payroll_run_lines: withFields.payroll_run_lines.map((line) => ({
        ...line,
        tenure: tenure.get(line.employee_id),
        adjustments: adjustmentsByEmployee.get(line.employee_id) ?? [],
      })),
      // TAFSD-726: entered here, paid in a later payroll.
      carried_adjustments: carried.map((a) => this.adjustmentView(a)),
    };
  }

  /**
   * TAFSD-476: each employee's tenure inside a cycle (joined on, left on,
   * rejoined), from the same rows payroll prorates with, so the run can say
   * "Joined 5 Oct" instead of a blanket "Left mid-cycle".
   */
  private async cycleTenureByEmployee(employeeIds: number[], periodStart: Date, periodEnd: Date) {
    if (employeeIds.length === 0) return new Map<number, ReturnType<typeof describeCycleTenure>>();
    const [employees, progressionRows] = await Promise.all([
      this.prisma.employee_profiles.findMany({
        where: { id: { in: employeeIds } },
        select: { id: true, join_date: true, date_of_leaving: true },
      }),
      this.prisma.employee_progression_periods.findMany({
        where: { employee_id: { in: employeeIds }, ...progressionOverlapWhere(periodStart, periodEnd) },
        select: { employee_id: true, employment_status: true, valid_from: true, valid_to: true },
      }),
    ]);
    const rowsByEmployee = new Map<number, typeof progressionRows>();
    for (const row of progressionRows) {
      const bucket = rowsByEmployee.get(row.employee_id);
      if (bucket) bucket.push(row);
      else rowsByEmployee.set(row.employee_id, [row]);
    }
    return new Map(
      employees.map((e) => [
        e.id,
        describeCycleTenure({
          periodStart,
          periodEnd,
          joinDate: e.join_date,
          dateOfLeaving: e.date_of_leaving,
          progression: rowsByEmployee.get(e.id),
        }),
      ]),
    );
  }

  /**
   * Per-line status is derived, never stored: a line moves
   * PENDING -> FINALIZED (finalized_at set, locked against regenerate) ->
   * SETTLED (disbursed_at set, via settleLine or the legacy disburseLine/
   * disburseAll paths). A run-level "complete" rollup is a separate concern,
   * see recomputeRunStatus.
   */
  private deriveLineStatus(line: { finalized_at: Date | null; disbursed_at: Date | null }): 'PENDING' | 'FINALIZED' | 'SETTLED' {
    if (line.disbursed_at) return 'SETTLED';
    if (line.finalized_at) return 'FINALIZED';
    return 'PENDING';
  }

  /**
   * A pay cycle is "complete" (payroll_runs.status = FINALIZED) once every
   * employee line on it has finalized_at set — no one left pending — and
   * "incomplete" (DRAFT) otherwise. Called as a side effect of every mutation
   * that can change a line's finalized_at, so the run-level badge always
   * reflects the current rollup rather than being a manually-flipped switch.
   * lines.length > 0 is load-bearing: an empty run must never read complete.
   */
  private async recomputeRunStatus(runId: number, tx: Prisma.TransactionClient = this.prisma): Promise<void> {
    const [lines, run] = await Promise.all([
      tx.payroll_run_lines.findMany({ where: { payroll_run_id: runId }, select: { finalized_at: true } }),
      tx.payroll_runs.findUnique({ where: { id: runId }, select: { status: true, finalized_at: true } }),
    ]);
    if (!run) return;
    const allDone = lines.length > 0 && lines.every((l) => l.finalized_at !== null);
    const nextStatus = allDone ? PayrollRunStatus.FINALIZED : PayrollRunStatus.DRAFT;
    if (nextStatus === run.status && (nextStatus === PayrollRunStatus.DRAFT ? true : !!run.finalized_at)) return;
    await tx.payroll_runs.update({
      where: { id: runId },
      data: { status: nextStatus, finalized_at: allDone ? (run.finalized_at ?? new Date()) : null },
    });
  }

  // Flags are stored on the run, not the line (their identity must survive a
  // DRAFT regenerate, which replaces every line's id) — attach them onto
  // their line by employee_id for the API response. Also stamps the derived
  // per-line status so the frontend doesn't re-derive this tri-state itself.
  private attachDerivedFieldsToLines<
    T extends {
      payroll_run_lines: { employee_id: number; finalized_at: Date | null; disbursed_at: Date | null }[];
      payroll_flags: unknown[];
    },
  >(run: T) {
    const flagsByEmployee = new Map<number, unknown[]>();
    for (const flag of run.payroll_flags as { employee_id: number }[]) {
      const bucket = flagsByEmployee.get(flag.employee_id);
      if (bucket) bucket.push(flag);
      else flagsByEmployee.set(flag.employee_id, [flag]);
    }
    return {
      ...run,
      payroll_run_lines: run.payroll_run_lines.map((line) => ({
        ...line,
        line_status: this.deriveLineStatus(line),
        payroll_flags: flagsByEmployee.get(line.employee_id) ?? [],
      })),
    };
  }

  /**
   * "Finalize All": finalizes every still-pending, eligible employee line on
   * the run in one call — the bulk counterpart to finalizeLine. Unlike the
   * old whole-run finalize, ineligibility is per-employee: a line with
   * unresolved days or a pending flag is skipped (with a reason) rather than
   * blocking every other employee. Only throws if there's nothing pending at
   * all left to finalize.
   */
  async finalizeRun(id: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({
      where: { id },
      include: {
        payroll_run_lines: {
          include: { employee_profiles: { select: { user_id: true } } },
        },
      },
    });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${id} not found`);
    }

    const pendingLines = run.payroll_run_lines.filter((l) => !l.finalized_at);
    if (pendingLines.length === 0) {
      throw new BadRequestException('This payroll run is already fully finalized.');
    }

    const pendingFlags = await this.prisma.payroll_flags.findMany({
      where: { payroll_run_id: id, status: PayrollFlagStatus.PENDING },
      select: { employee_id: true },
    });
    const pendingFlagCounts = new Map<number, number>();
    for (const flag of pendingFlags) {
      pendingFlagCounts.set(flag.employee_id, (pendingFlagCounts.get(flag.employee_id) ?? 0) + 1);
    }

    const finalizedNow: typeof pendingLines = [];
    const skipped: { employee_id: number; reason: string }[] = [];
    const finalizedAt = new Date();

    for (const line of pendingLines) {
      if (line.unresolved_days > 0) {
        skipped.push({ employee_id: line.employee_id, reason: `${line.unresolved_days} unresolved attendance day(s)` });
        continue;
      }
      const flagCount = pendingFlagCounts.get(line.employee_id) ?? 0;
      if (flagCount > 0) {
        skipped.push({ employee_id: line.employee_id, reason: `${flagCount} pending flag(s) need a decision` });
        continue;
      }
      await this.prisma.$transaction(async (tx) => {
        await this.applyDiscretionaryDeductionsToLine(id, line.employee_id, tx);
        await tx.payroll_run_lines.update({
          where: { id: line.id },
          data: { finalized_at: finalizedAt, finalized_by: user.sub },
        });
        await this.commitDiscretionaryDeductions(line.id, user.sub, tx);
      });
      finalizedNow.push(line);
    }

    await this.recomputeRunStatus(id);

    const campus = await this.prisma.campuses.findUnique({ where: { id: run.campus_id }, select: { campus_name: true } });
    const periodLabel = `${run.period_start.toISOString().slice(0, 10)} to ${run.period_end.toISOString().slice(0, 10)}`;

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(id),
      action: 'FINALIZE_ALL',
      changed_by: auditActorLabel(user),
      note: `${campus?.campus_name ?? `Campus #${run.campus_id}`}, period ${periodLabel}: ${finalizedNow.length} employee line(s) finalized, ${skipped.length} skipped.`,
    });

    // Test runs are throwaway/repeatable — no reason to page a test employee
    // every time one gets finalized during testing. TAFSD-478: nor before the
    // run is released to staff; releaseRun sends the notices then.
    if (!run.is_test && run.released_to_staff_at) {
      for (const line of finalizedNow) {
        const userId = line.employee_profiles.user_id;
        if (!userId) continue;
        void this.payrollNotice('finalized', line.employee_id, userId, periodLabel, id)
          .catch((err) => this.logger.error(`Failed to send payroll-finalized notice for employee ${line.employee_id}`, err));
      }
    }

    const updatedRun = await this.getRun(id, user);
    return { ...updatedRun, finalize_summary: { finalized: finalizedNow.length, skipped } };
  }

  /**
   * TAFSD-478: show a run in the staff app. Separate from finalizing, so a
   * cycle can be finalized and checked (e.g. against the manual payroll)
   * before employees see it. Employees with a finalized line hear about it now.
   */
  async releaseRun(id: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({
      where: { id },
      include: { payroll_run_lines: { include: { employee_profiles: { select: { user_id: true } } } } },
    });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${id} not found`);
    }
    if (run.is_test) throw new BadRequestException('Test runs are never shown in the staff app.');
    if (run.released_to_staff_at) throw new BadRequestException('This payroll run is already released to the staff app.');
    const finalized = run.payroll_run_lines.filter((l) => l.finalized_at);
    if (finalized.length === 0) {
      throw new BadRequestException('Finalize at least one employee before releasing this run to the staff app.');
    }

    await this.prisma.payroll_runs.update({
      where: { id },
      data: { released_to_staff_at: new Date(), released_by: auditActorLabel(user) },
    });
    const periodLabel = `${run.period_start.toISOString().slice(0, 10)} to ${run.period_end.toISOString().slice(0, 10)}`;
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(id),
      action: 'RELEASED_TO_STAFF',
      changed_by: auditActorLabel(user),
      note: `Released to the staff app (period ${periodLabel}, ${finalized.length} finalized line(s)).`,
    });
    for (const line of finalized) {
      const userId = line.employee_profiles.user_id;
      if (!userId) continue;
      void this.payrollNotice('finalized', line.employee_id, userId, periodLabel, id)
        .catch((err) => this.logger.error(`Failed to send payroll-released notice for employee ${line.employee_id}`, err));
    }
    return this.getRun(id, user);
  }

  /** TAFSD-478: hide a released run from the staff app again. Notices already sent stay. */
  async unreleaseRun(id: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${id} not found`);
    }
    if (!run.released_to_staff_at) throw new BadRequestException('This payroll run is not released to the staff app.');
    await this.prisma.payroll_runs.update({ where: { id }, data: { released_to_staff_at: null, released_by: null } });
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(id),
      action: 'UNRELEASED_FROM_STAFF',
      changed_by: auditActorLabel(user),
      note: 'Hidden from the staff app again.',
    });
    return this.getRun(id, user);
  }

  /**
   * TAFSD-719: give a run a name, change it, or clear it. The name is part of
   * the run's slot (campus, cycle, name), so naming the campus's unnamed run
   * turns it into a separate run and a later whole-campus generate starts a
   * fresh unnamed run instead of adding to it. Lines are not touched, so this
   * is allowed whatever the run's status.
   */
  async renameRun(id: number, groupName: string, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${id} not found`);
    }
    if (run.is_test) throw new BadRequestException('Test runs can\'t be named.');
    if (run.kind !== PayrollRunKind.REGULAR) throw new BadRequestException('Custom payroll runs can\'t be renamed.');
    const name = groupName.trim().replace(/\s+/g, ' ');
    if (name === run.group_name) return this.getRun(id, user);

    const taken = (otherId: number) =>
      new BadRequestException(
        name
          ? `Run #${otherId} on this campus is already called "${name}" for this cycle. Pick another name.`
          : `This campus already has an unnamed run for this cycle (#${otherId}). Name that one first.`,
      );
    const slotWhere = {
      where: {
        run_slot: {
          campus_id: run.campus_id,
          period_start: run.period_start,
          period_end: run.period_end,
          is_test: run.is_test,
          kind: run.kind,
          group_name: name,
        },
      },
      select: { id: true },
    };
    const other = await this.prisma.payroll_runs.findUnique(slotWhere);
    if (other) throw taken(other.id);

    try {
      await this.prisma.payroll_runs.update({ where: { id }, data: { group_name: name } });
    } catch (err) {
      // Someone took the slot between the check and the write.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const now = await this.prisma.payroll_runs.findUnique(slotWhere);
        throw taken(now?.id ?? 0);
      }
      throw err;
    }
    const label = (n: string) => (n ? `"${n}"` : 'no name (the campus run)');
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(id),
      action: 'RENAMED',
      changed_by: auditActorLabel(user),
      note: `Renamed from ${label(run.group_name)} to ${label(name)}.`,
    });
    return this.getRun(id, user);
  }

  /**
   * TAFSD-394: "Un-finalize All" — the reverse of finalizeRun. Returns every
   * finalized, not-yet-paid line to pending (see unfinalizeLine), so the run
   * reads DRAFT again and can be edited or deleted. A paid line, or one whose
   * postings can't be taken back, is skipped with a reason.
   */
  async unfinalizeRun(id: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${id} not found`);
    }
    const lines = await this.prisma.payroll_run_lines.findMany({
      where: { payroll_run_id: id, finalized_at: { not: null } },
      select: { id: true, employee_id: true, disbursed_at: true },
    });
    if (lines.length === 0) {
      throw new BadRequestException('No line on this payroll run is finalized.');
    }

    const undone: number[] = [];
    const skipped: { employee_id: number; reason: string }[] = [];
    for (const line of lines) {
      if (line.disbursed_at) {
        skipped.push({ employee_id: line.employee_id, reason: `already paid out on ${line.disbursed_at.toISOString().slice(0, 10)}` });
        continue;
      }
      try {
        await this.prisma.$transaction((tx) => this.unfinalizeLineTx(id, line, tx));
        undone.push(line.employee_id);
      } catch (err) {
        if (!(err instanceof BadRequestException)) throw err;
        skipped.push({ employee_id: line.employee_id, reason: err.message });
      }
    }

    await this.recomputeRunStatus(id);

    const campus = await this.prisma.campuses.findUnique({ where: { id: run.campus_id }, select: { campus_name: true } });
    const periodLabel = `${run.period_start.toISOString().slice(0, 10)} to ${run.period_end.toISOString().slice(0, 10)}`;
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(id),
      action: 'UNFINALIZE_ALL',
      changed_by: auditActorLabel(user),
      note: `${campus?.campus_name ?? `Campus #${run.campus_id}`}, period ${periodLabel}: ${undone.length} employee line(s) un-finalized, ${skipped.length} skipped.`,
    });

    const updatedRun = await this.getRun(id, user);
    return { ...updatedRun, unfinalize_summary: { unfinalized: undone.length, skipped } };
  }

  async deleteRun(id: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${id} not found`);
    }
    if (!run.is_test) {
      // payroll_runs.status can no longer be trusted alone here — it only
      // reads FINALIZED once every line is done, but a single finalized/
      // settled line (with colleagues still pending) would otherwise leave
      // this check silently bypassed and cascade-delete real payroll history.
      const finalizedLineCount = await this.prisma.payroll_run_lines.count({
        where: { payroll_run_id: id, finalized_at: { not: null } },
      });
      if (finalizedLineCount > 0) {
        throw new BadRequestException(
          `This payroll run has ${finalizedLineCount} finalized employee line(s) and cannot be deleted.`,
        );
      }
    }
    // TAFSD-742: paid adjustments are money that already went out; the run that records them stays.
    const paidAdjustments = run.is_test ? 0 : await this.adjustments.countPaid(id, undefined);
    if (paidAdjustments > 0) {
      throw new BadRequestException(
        `This payroll run has ${paidAdjustments} adjustment(s) already paid and cannot be deleted. A super admin can undo those payments first.`,
      );
    }
    // TAFSD-726: adjustments due in this run wait for the cycle's next run.
    await this.prisma.$transaction([
      this.adjustments.unbindFromRun(id, undefined),
      this.prisma.payroll_runs.delete({ where: { id } }),
    ]);

    const campus = await this.prisma.campuses.findUnique({ where: { id: run.campus_id }, select: { campus_name: true } });
    const periodLabel = `${run.period_start.toISOString().slice(0, 10)} to ${run.period_end.toISOString().slice(0, 10)}`;
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(id),
      action: 'DELETED',
      changed_by: auditActorLabel(user),
      note: `Deleted payroll run for ${campus?.campus_name ?? `Campus #${run.campus_id}`}, period ${periodLabel}, status was ${run.status}.`,
    });

    return { id };
  }

  async listMyPayrollLines(userId: string) {
    const profile = await this.prisma.employee_profiles.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    if (!profile) {
      throw new ForbiddenException('No employee profile is linked to this account');
    }

    const lines = await this.prisma.payroll_run_lines.findMany({
      where: { employee_id: profile.id, ...STAFF_VISIBLE_LINE },
      include: {
        payroll_runs: {
          select: {
            id: true,
            period_start: true,
            period_end: true,
            status: true,
          },
        },
        // cash_bonus_amount is deliberately never selected here — it must
        // never reach an employee, only ever the admin panel. See
        // SettlePayrollLineDto#cash_bonus_amount.
        payroll_settlements: {
          select: {
            overtime_rate_type: true,
            overtime_rate_amount: true,
            overtime_minutes: true,
            overtime_reward_amount: true,
            net_paid: true,
            payslip_pdf_url: true,
            settled_at: true,
          },
        },
      },
      orderBy: { payroll_runs: { period_start: 'desc' } },
    });
    const adjustmentsByRun = await this.staffAdjustments(
      lines.map((l) => l.payroll_run_id),
      profile.id,
    );

    return lines.map((line) => ({
      payroll_run_id: line.payroll_run_id,
      period_start: line.payroll_runs.period_start.toISOString().slice(0, 10),
      period_end: line.payroll_runs.period_end.toISOString().slice(0, 10),
      run_status: line.payroll_runs.status,
      line_status: this.deriveLineStatus(line),
      disbursed_at: line.disbursed_at?.toISOString() ?? null,
      disbursement_notes: line.disbursement_notes,
      monthly_pay: Number(line.monthly_pay),
      total_deductions: Number(line.total_deductions),
      eobi_deduction: Number(line.eobi_deduction),
      income_tax_deduction: Number(line.income_tax_deduction),
      security_deposit_deduction: Number(line.security_deposit_deduction),
      loan_deduction: Number(line.loan_deduction),
      net_pay: Number(line.net_pay),
      overtime_days: line.overtime_days,
      settlement: line.payroll_settlements
        ? {
            overtime_rate_type: line.payroll_settlements.overtime_rate_type,
            overtime_rate_amount: line.payroll_settlements.overtime_rate_amount != null ? Number(line.payroll_settlements.overtime_rate_amount) : null,
            overtime_minutes: line.payroll_settlements.overtime_minutes,
            overtime_reward_amount: Number(line.payroll_settlements.overtime_reward_amount),
            net_paid: Number(line.payroll_settlements.net_paid),
            payslip_pdf_url: line.payroll_settlements.payslip_pdf_url,
            settled_at: line.payroll_settlements.settled_at.toISOString(),
          }
        : null,
      adjustments: adjustmentsByRun.get(line.payroll_run_id) ?? [],
    }));
  }

  /**
   * TAFSD-726: what an employee sees of their adjustments: type, amount and
   * whether it's paid. The reason is an internal note and is left out.
   */
  private async staffAdjustments(runIds: number[], employeeId: number) {
    const byRun = new Map<
      number,
      { kind: PayrollAdjustmentKind; label: string; amount: number; paid: boolean; paid_at: string | null; paid_via: PayrollAdjustmentPaidVia | null }[]
    >();
    if (runIds.length === 0) return byRun;
    const rows = await this.prisma.payroll_adjustments.findMany({
      where: {
        employee_id: employeeId,
        payroll_run_id: { in: runIds },
        status: { in: [PayrollAdjustmentStatus.APPLIED, PayrollAdjustmentStatus.PAID] },
      },
      orderBy: { id: 'asc' },
    });
    for (const a of rows) {
      const bucket = byRun.get(a.payroll_run_id!) ?? [];
      bucket.push({
        kind: a.kind,
        label: ADJUSTMENT_KIND_LABEL[a.kind],
        amount: Number(a.amount),
        paid: a.status === PayrollAdjustmentStatus.PAID,
        paid_at: a.paid_at?.toISOString() ?? null,
        paid_via: a.paid_via,
      });
      byRun.set(a.payroll_run_id!, bucket);
    }
    return byRun;
  }

  async getMyPayrollDetail(userId: string, payrollRunId: number) {
    const profile = await this.prisma.employee_profiles.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    if (!profile) {
      throw new ForbiddenException('No employee profile is linked to this account');
    }

    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: payrollRunId, employee_id: profile.id } },
      include: {
        payroll_runs: {
          select: {
            id: true,
            period_start: true,
            period_end: true,
            status: true,
            is_test: true,
            released_to_staff_at: true,
            campuses: { select: { id: true, campus_name: true } },
          },
        },
        // cash_bonus_amount is deliberately never selected here — internal-only, see listMyPayrollLines above.
        payroll_settlements: {
          select: {
            overtime_rate_type: true,
            overtime_rate_amount: true,
            overtime_minutes: true,
            overtime_reward_amount: true,
            net_paid: true,
            payslip_pdf_url: true,
            settled_at: true,
          },
        },
      },
    });
    if (!line || !isStaffVisibleLine(line)) throw new NotFoundException('Payroll line not found for this period');

    // eobi_employer_cost/sessi_employer_cost are deliberately excluded from
    // the spread below — internal-only, must never reach an employee. See
    // cash_bonus_amount handling above for the same pattern.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { payroll_settlements, eobi_employer_cost, sessi_employer_cost, ...lineFields } = line;
    const adjustments = (await this.staffAdjustments([payrollRunId], profile.id)).get(payrollRunId) ?? [];

    return {
      ...lineFields,
      monthly_pay: Number(line.monthly_pay),
      daily_rate: Number(line.daily_rate),
      per_minute_rate: Number(line.per_minute_rate),
      absence_deduction: Number(line.absence_deduction),
      half_day_deduction: Number(line.half_day_deduction),
      late_deduction: Number(line.late_deduction),
      early_leave_deduction: Number(line.early_leave_deduction),
      break_deduction: Number(line.break_deduction),
      sandwich_deduction: Number(line.sandwich_deduction),
      after_leaving_deduction: Number(line.after_leaving_deduction),
      consecutive_late_deduction: Number(line.consecutive_late_deduction),
      eobi_deduction: Number(line.eobi_deduction),
      income_tax_deduction: Number(line.income_tax_deduction),
      security_deposit_deduction: Number(line.security_deposit_deduction),
      loan_deduction: Number(line.loan_deduction),
      total_deductions: Number(line.total_deductions),
      net_pay: Number(line.net_pay),
      overtime_days: line.overtime_days,
      disbursed_at: line.disbursed_at?.toISOString() ?? null,
      line_status: this.deriveLineStatus(line),
      run: line.payroll_runs,
      settlement: payroll_settlements
        ? {
            overtime_rate_type: payroll_settlements.overtime_rate_type,
            overtime_rate_amount: payroll_settlements.overtime_rate_amount != null ? Number(payroll_settlements.overtime_rate_amount) : null,
            overtime_minutes: payroll_settlements.overtime_minutes,
            overtime_reward_amount: Number(payroll_settlements.overtime_reward_amount),
            net_paid: Number(payroll_settlements.net_paid),
            payslip_pdf_url: payroll_settlements.payslip_pdf_url,
            settled_at: payroll_settlements.settled_at.toISOString(),
          }
        : null,
      adjustments,
    };
  }

  async disburseLine(runId: number, employeeId: number, dto: DisbursePayrollLineDto, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }

    const existingLine = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: { finalized_at: true, disbursed_at: true },
    });
    if (!existingLine) throw new NotFoundException(`Payroll line for employee ${employeeId} not found on run ${runId}`);
    if (!existingLine.finalized_at) {
      throw new BadRequestException("Disbursement is only allowed once this employee's payroll line has been finalized");
    }

    const disbursedAt = dto.disbursed_at ? new Date(dto.disbursed_at) : new Date();
    if (Number.isNaN(disbursedAt.getTime())) {
      throw new BadRequestException('Invalid disbursed_at');
    }

    if (existingLine.disbursed_at) {
      throw new BadRequestException(`This employee was already paid on ${existingLine.disbursed_at.toISOString().slice(0, 10)}.`);
    }
    const [line] = await this.prisma.$transaction([
      this.prisma.payroll_run_lines.update({
        where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
        data: {
          disbursed_at: disbursedAt,
          disbursed_by: user.sub,
          disbursement_notes: dto.notes ?? null,
        },
        include: { employee_profiles: { select: { full_name: true, employee_code: true } } },
      }),
      // TAFSD-726: the line's adjustments are paid with the salary.
      this.adjustments.payWithLine(runId, [employeeId], disbursedAt, user.sub),
    ]);

    const employeeLabel = line.employee_profiles.full_name
      ? `${line.employee_profiles.full_name}${line.employee_profiles.employee_code ? ` (${line.employee_profiles.employee_code})` : ''}`
      : line.employee_profiles.employee_code ?? `Employee #${employeeId}`;

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'DISBURSED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: [`Disbursement for ${employeeLabel}.`, dto.notes].filter(Boolean).join(' '),
    });

    return { ...line, line_status: this.deriveLineStatus(line) };
  }

  async disburseAll(runId: number, dto: DisbursePayrollLineDto, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }

    const disbursedAt = dto.disbursed_at ? new Date(dto.disbursed_at) : new Date();
    if (Number.isNaN(disbursedAt.getTime())) {
      throw new BadRequestException('Invalid disbursed_at');
    }

    // TAFSD-726: unpaid lines are paid with their adjustments; lines already
    // paid with an adjustment still to pay get that adjustment paid too.
    const { count, adjustmentsPaid } = await this.prisma.$transaction(async (tx) => {
      const [toPay, alreadyPaid] = await Promise.all([
        tx.payroll_run_lines.findMany({
          where: { payroll_run_id: runId, disbursed_at: null, finalized_at: { not: null } },
          select: { employee_id: true },
        }),
        tx.payroll_run_lines.findMany({
          where: { payroll_run_id: runId, disbursed_at: { not: null } },
          select: { employee_id: true },
        }),
      ]);
      const toPayIds = toPay.map((l) => l.employee_id);
      const { count } = await tx.payroll_run_lines.updateMany({
        where: { payroll_run_id: runId, employee_id: { in: toPayIds }, disbursed_at: null },
        data: {
          disbursed_at: disbursedAt,
          disbursed_by: user.sub,
          disbursement_notes: dto.notes ?? null,
        },
      });
      const withLine = await this.adjustments.payWithLine(runId, toPayIds, disbursedAt, user.sub, tx);
      const separately = await this.adjustments.payOutstandingOnPaidLines(
        runId,
        alreadyPaid.map((l) => l.employee_id),
        disbursedAt,
        user.sub,
        tx,
      );
      return { count, adjustmentsPaid: withLine.count + separately.count };
    });

    const periodLabel = `${run.period_start.toISOString().slice(0, 10)} to ${run.period_end.toISOString().slice(0, 10)}`;
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'DISBURSED_ALL',
      changed_by: auditActorLabel(user),
      note: `Disbursed ${count} line(s) for period ${periodLabel}.${adjustmentsPaid > 0 ? ` ${adjustmentsPaid} adjustment(s) paid with them.` : ''}${dto.notes ? ` Notes: ${dto.notes}` : ''}`,
    });

    return this.getRun(runId, user);
  }

  /** overtime_minutes/overtime_days are always the line's own persisted snapshot — never recomputed live. */
  private computeOvertimeReward(
    overtime: SettlePayrollLineDto['overtime'],
    overtimeMinutes: number,
    overtimeDays: number,
  ): Prisma.Decimal {
    if (!overtime) return new Prisma.Decimal(0);
    const rate = new Prisma.Decimal(overtime.rate_amount);
    if (overtime.rate_type === OvertimeRateType.PER_MINUTE) {
      return rate.times(overtimeMinutes).toDecimalPlaces(2);
    }
    if (overtime.rate_type === OvertimeRateType.PER_HOUR) {
      return rate.times(overtimeMinutes).dividedBy(60).toDecimalPlaces(2);
    }
    // PER_DAY rewards the number of distinct days overtime was worked, not a
    // fractional proration of total overtime minutes into a "day".
    return rate.times(overtimeDays).toDecimalPlaces(2);
  }

  /**
   * Replaces the plain "mark disbursed" button with a full settlement:
   * optionally rewards overtime (computed off the line's own persisted
   * snapshot, never recomputed live), optionally records an off-the-books
   * cash bonus (kept in payroll_settlements, never returned to
   * self-service), and always produces a payslip PDF. Still stamps
   * disbursed_at/disbursed_by on the line — that marker is unchanged, this
   * is additive.
   *
   * TAFSD-722: on a line that's already paid (settled before, or marked paid
   * by Disburse All with no settlement), this edits the settlement instead:
   * overtime, bonus and notes change and the payslip is regenerated, but the
   * paid date and who paid stay as they were, and no second notice is sent.
   * Changing a settlement that was already recorded is a correction: it needs
   * edit_reason, the audit log keeps the old and new amounts, and the payslip
   * is stamped Revised. Filling in a line paid by Disburse All for the first
   * time is not a correction and needs no reason.
   */
  async settleLine(runId: number, employeeId: number, dto: SettlePayrollLineDto, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({
      where: { id: runId },
      include: { campuses: { select: { campus_name: true } } },
    });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }

    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      include: {
        employee_profiles: { select: { full_name: true, employee_code: true, job_title: true, user_id: true } },
        payroll_settlements: {
          select: { settled_at: true, overtime_reward_amount: true, cash_bonus_amount: true, net_paid: true, settlement_notes: true },
        },
      },
    });
    if (!line) throw new NotFoundException(`Payroll line for employee ${employeeId} not found on run ${runId}`);
    if (!line.finalized_at) {
      throw new BadRequestException("Settlement is only allowed once this employee's payroll line has been finalized");
    }

    const previous = line.disbursed_at !== null ? line.payroll_settlements : null;
    const isCorrection = previous !== null;
    const editReason = dto.edit_reason?.trim() || null;
    if (isCorrection && !editReason) {
      throw new BadRequestException('This payment is already settled. Give a reason for the correction.');
    }

    // TAFSD-722: once paid, the paid date is fixed; editing the settlement keeps it.
    const alreadyPaid = line.disbursed_at !== null;
    const settledAt = alreadyPaid
      ? (line.payroll_settlements?.settled_at ?? line.disbursed_at!)
      : dto.disbursed_at
        ? new Date(dto.disbursed_at)
        : new Date();
    if (Number.isNaN(settledAt.getTime())) {
      throw new BadRequestException('Invalid disbursed_at');
    }

    const overtimeRewardAmount = this.computeOvertimeReward(dto.overtime, line.total_overtime_minutes, line.overtime_days);
    const cashBonusAmount = new Prisma.Decimal(dto.cash_bonus_amount ?? 0).toDecimalPlaces(2);
    const netPaid = new Prisma.Decimal(line.net_pay).plus(overtimeRewardAmount).toDecimalPlaces(2);

    // What an edit may change; who settled it and when are set once.
    const editableSettlement = {
      overtime_rate_type: dto.overtime?.rate_type ?? null,
      overtime_rate_amount: dto.overtime ? new Prisma.Decimal(dto.overtime.rate_amount) : null,
      overtime_minutes: line.total_overtime_minutes,
      overtime_reward_amount: overtimeRewardAmount,
      cash_bonus_amount: cashBonusAmount,
      net_paid: netPaid,
      settlement_notes: dto.notes ?? null,
    };
    const settlementData = { ...editableSettlement, settled_at: settledAt, settled_by: user.sub };

    const [updatedLine] = await this.prisma.$transaction([
      this.prisma.payroll_run_lines.update({
        where: { id: line.id },
        data: alreadyPaid
          ? { disbursement_notes: dto.notes ?? line.disbursement_notes }
          : {
              disbursed_at: settledAt,
              disbursed_by: user.sub,
              disbursement_notes: dto.notes ?? null,
            },
        include: { employee_profiles: { select: { full_name: true, employee_code: true } } },
      }),
      this.prisma.payroll_settlements.upsert({
        where: { payroll_run_line_id: line.id },
        create: { payroll_run_line_id: line.id, ...settlementData },
        update: alreadyPaid ? editableSettlement : settlementData,
      }),
      // TAFSD-726: a first payment pays the line's adjustments with it.
      ...(alreadyPaid ? [] : [this.adjustments.payWithLine(runId, [employeeId], settledAt, user.sub)]),
    ]);

    const employeeLabel = line.employee_profiles.full_name
      ? `${line.employee_profiles.full_name}${line.employee_profiles.employee_code ? ` (${line.employee_profiles.employee_code})` : ''}`
      : line.employee_profiles.employee_code ?? `Employee #${employeeId}`;

    // Payslip generation/upload happens after the settlement numbers are
    // committed — a failure here shouldn't be able to roll back a
    // successful settlement, it just leaves payslip_pdf_url null and can be
    // retried by settling again.
    const finalSettlement = await this.regeneratePayslip(runId, employeeId, user, isCorrection);

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: isCorrection ? 'SETTLEMENT_EDITED' : alreadyPaid ? 'SETTLEMENT_ADDED' : 'SETTLED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: isCorrection
        ? this.settlementCorrectionNote(employeeLabel, settledAt, previous, {
            overtimeReward: overtimeRewardAmount,
            cashBonus: cashBonusAmount,
            netPaid,
            notes: dto.notes ?? null,
            reason: editReason!,
          })
        : [
            alreadyPaid
              ? `Settlement details added for ${employeeLabel} (paid ${settledAt.toISOString().slice(0, 10)} with Disburse All, date unchanged).`
              : `Settlement for ${employeeLabel}.`,
            overtimeRewardAmount.greaterThan(0) ? `Overtime reward of ${overtimeRewardAmount.toString()} added.` : null,
            cashBonusAmount.greaterThan(0) ? 'Cash bonus recorded (internal only).' : null,
            dto.notes,
          ]
            .filter(Boolean)
            .join(' '),
    });

    // Same rationale as finalizeRun: test runs are repeated constantly
    // during testing and shouldn't page the shared test employees each time.
    // TAFSD-478: and nothing reaches staff before the run is released.
    // TAFSD-722: an edit to a paid line doesn't tell the employee they were paid again.
    if (!alreadyPaid && !run.is_test && run.released_to_staff_at && line.employee_profiles.user_id) {
      const periodLabel = `${run.period_start.toISOString().slice(0, 10)} to ${run.period_end.toISOString().slice(0, 10)}`;
      void this.payrollNotice('settled', employeeId, line.employee_profiles.user_id, periodLabel, runId)
        .catch((err) => this.logger.error(`Failed to send payroll-settled notice for employee ${employeeId}`, err));
    }

    return { ...updatedLine, line_status: this.deriveLineStatus(updatedLine), payroll_settlements: finalSettlement };
  }

  /**
   * TAFSD-722: the audit note for a correction, old → new for each amount
   * that changed. The cash bonus is off the payslip by design, so only the
   * fact that it changed is written here, not the amounts.
   */
  private settlementCorrectionNote(
    employeeLabel: string,
    paidOn: Date,
    before: { overtime_reward_amount: Prisma.Decimal; cash_bonus_amount: Prisma.Decimal; net_paid: Prisma.Decimal; settlement_notes: string | null },
    after: { overtimeReward: Prisma.Decimal; cashBonus: Prisma.Decimal; netPaid: Prisma.Decimal; notes: string | null; reason: string },
  ): string {
    const changes: string[] = [];
    if (!before.overtime_reward_amount.equals(after.overtimeReward)) {
      changes.push(`Overtime reward ${before.overtime_reward_amount.toFixed(2)} → ${after.overtimeReward.toFixed(2)}.`);
    }
    if (!before.net_paid.equals(after.netPaid)) {
      changes.push(`Total paid ${before.net_paid.toFixed(2)} → ${after.netPaid.toFixed(2)}.`);
    }
    if (!before.cash_bonus_amount.equals(after.cashBonus)) changes.push('Cash bonus changed (internal only).');
    if ((before.settlement_notes ?? '') !== (after.notes ?? '')) changes.push('Notes changed.');
    return [
      `Settlement corrected for ${employeeLabel} (paid ${paidOn.toISOString().slice(0, 10)}, date unchanged).`,
      changes.length > 0 ? changes.join(' ') : 'No amounts changed; payslip regenerated.',
      `Reason: ${after.reason}`,
    ].join(' ');
  }

  /**
   * TAFSD-722: takes back a payment recorded by mistake (wrong employee, or
   * Disburse All caught someone who wasn't paid). Super admin only. The line
   * goes back to "to pay" and its settlement record is removed, so it can be
   * settled again properly. Loan and deposit postings belong to finalizing,
   * not paying, so they stay as they are.
   */
  async undoPayment(runId: number, employeeId: number, dto: UndoPayrollPaymentDto, user: IJwtStaffPayload) {
    if (!isSuperAdmin(user)) {
      throw new ForbiddenException('Only a super admin can undo a payment.');
    }
    const reason = dto.reason?.trim();
    if (!reason) throw new BadRequestException('Give a reason for undoing this payment.');

    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      include: {
        employee_profiles: { select: { full_name: true, employee_code: true } },
        payroll_settlements: { select: { overtime_reward_amount: true, net_paid: true } },
      },
    });
    if (!line) throw new NotFoundException(`Payroll line for employee ${employeeId} not found on run ${runId}`);
    if (!line.disbursed_at) {
      throw new BadRequestException("This employee's salary is not marked as paid, so there is nothing to undo.");
    }
    const paidOn = line.disbursed_at;

    await this.prisma.$transaction([
      this.prisma.payroll_settlements.deleteMany({ where: { payroll_run_line_id: line.id } }),
      this.prisma.payroll_run_lines.update({
        where: { id: line.id },
        data: { disbursed_at: null, disbursed_by: null, disbursement_notes: null },
      }),
      // TAFSD-726: adjustments paid with the salary are to pay again with it.
      this.adjustments.unpayWithLine(runId, employeeId),
    ]);

    const employeeLabel = line.employee_profiles.full_name
      ? `${line.employee_profiles.full_name}${line.employee_profiles.employee_code ? ` (${line.employee_profiles.employee_code})` : ''}`
      : line.employee_profiles.employee_code ?? `Employee #${employeeId}`;
    const settlement = line.payroll_settlements;
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'PAYMENT_UNDONE',
      field: 'employee_id',
      old_value: paidOn.toISOString(),
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: [
        `Payment undone for ${employeeLabel}; back to "to pay".`,
        `Was paid ${paidOn.toISOString().slice(0, 10)}`,
        settlement
          ? `(total paid ${settlement.net_paid.toFixed(2)}, overtime reward ${settlement.overtime_reward_amount.toFixed(2)}).`
          : `with Disburse All (net pay ${new Prisma.Decimal(line.net_pay).toFixed(2)}, no settlement details).`,
        `Reason: ${reason}`,
      ].join(' '),
    });

    return this.getRun(runId, user);
  }

  /** TAFSD-722: the paid / settled / corrected / undone history of one line, newest first. */
  async getLineHistory(runId: number, employeeId: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId }, select: { campus_id: true } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    const rows = await this.prisma.audit_logs.findMany({
      where: {
        entity_type: 'PAYROLL_RUN',
        entity_id: String(runId),
        field: 'employee_id',
        new_value: String(employeeId),
        action: { in: [...PAYMENT_HISTORY_ACTIONS] },
      },
      orderBy: { changed_at: 'desc' },
      take: 50,
      select: { id: true, action: true, changed_by: true, changed_at: true, note: true },
    });
    return rows.map((r) => ({ ...r, changed_at: r.changed_at.toISOString() }));
  }

  /**
   * Builds the payslip from what's stored (line, settlement, paid
   * adjustments) and uploads it over the previous one. No settlement, no
   * payslip: a line paid with Disburse All has none until its details are
   * added. Never throws: a failure is logged and leaves the URL as it was.
   */
  private async regeneratePayslip(runId: number, employeeId: number, user: IJwtStaffPayload, revised: boolean) {
    const run = await this.prisma.payroll_runs.findUnique({
      where: { id: runId },
      include: { campuses: { select: { campus_name: true } } },
    });
    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      include: {
        employee_profiles: { select: { full_name: true, employee_code: true, job_title: true } },
        payroll_settlements: true,
      },
    });
    const settlement = line?.payroll_settlements ?? null;
    if (!run || !line || !settlement) return settlement;

    try {
      const paidAdjustments = await this.prisma.payroll_adjustments.findMany({
        where: { payroll_run_id: runId, employee_id: employeeId, status: PayrollAdjustmentStatus.PAID },
        orderBy: { id: 'asc' },
      });
      const adjustmentsTotal = paidAdjustments.reduce((sum, a) => sum.plus(a.amount), new Prisma.Decimal(0));
      const buffer = await this.payslipPdf.generatePayslipPdf({
        employee: {
          fullName: line.employee_profiles.full_name ?? `Employee #${employeeId}`,
          employeeCode: line.employee_profiles.employee_code,
          jobTitle: line.employee_profiles.job_title,
          campusName: run.campuses?.campus_name ?? `Campus #${run.campus_id}`,
        },
        period: {
          start: run.period_start.toISOString().slice(0, 10),
          end: run.period_end.toISOString().slice(0, 10),
        },
        attendance: {
          scheduledWorkingDays: line.scheduled_working_days,
          presentDays: line.present_days,
          lateDays: line.late_days,
          halfDays: line.half_days,
          absentDays: line.absent_days,
          excusedDays: line.excused_days,
          unpaidLeaveDays: line.unpaid_leave_days,
          totalBreakMinutes: line.total_break_minutes,
          totalLateMinutes: line.total_late_minutes,
          totalEarlyLeaveMinutes: line.total_early_leave_minutes,
        },
        pay: {
          monthlyPay: Number(line.monthly_pay),
          dailyRate: Number(line.daily_rate),
          absenceDeduction: Number(line.absence_deduction),
          halfDayDeduction: Number(line.half_day_deduction),
          lateDeduction: Number(line.late_deduction),
          earlyLeaveDeduction: Number(line.early_leave_deduction),
          breakDeduction: Number(line.break_deduction),
          sandwichDeduction: Number(line.sandwich_deduction),
          afterLeavingDeduction: Number(line.after_leaving_deduction),
          consecutiveLateDeduction: Number(line.consecutive_late_deduction),
          eobiDeduction: Number(line.eobi_deduction),
          incomeTaxDeduction: Number(line.income_tax_deduction),
          securityDepositDeduction: Number(line.security_deposit_deduction),
          loanDeduction: Number(line.loan_deduction),
          totalDeductions: Number(line.total_deductions),
          netPay: Number(line.net_pay),
        },
        overtime:
          settlement.overtime_rate_type && settlement.overtime_rate_amount != null
            ? {
                rateType: settlement.overtime_rate_type,
                rateAmount: Number(settlement.overtime_rate_amount),
                overtimeMinutes: line.total_overtime_minutes,
                overtimeDays: line.overtime_days,
                rewardAmount: Number(settlement.overtime_reward_amount),
              }
            : undefined,
        // TAFSD-726: paid adjustments, listed and added to the total.
        adjustments: paidAdjustments.map((a) => ({
          label: ADJUSTMENT_KIND_LABEL[a.kind],
          amount: Number(a.amount),
          carriedIn: a.created_on_run_id !== null && a.created_on_run_id !== runId,
          // TAFSD-747: paid on its own, after the salary: say when.
          note: a.paid_via
            ? `paid ${paidOutsideText(a)}`
            : !a.paid_with_line && a.paid_at
              ? `paid ${pktDateKey(a.paid_at)}`
              : undefined,
        })),
        netPaid: Number(new Prisma.Decimal(settlement.net_paid).plus(adjustmentsTotal)),
        settledAt: settlement.settled_at.toLocaleDateString(),
        generatedByName: user.username,
        revisedOn: revised ? new Date().toLocaleDateString() : undefined,
      });

      const payslipUrl = await this.storage.upload(`payroll/payslips/${runId}/${employeeId}.pdf`, buffer, 'application/pdf');
      return await this.prisma.payroll_settlements.update({
        where: { payroll_run_line_id: line.id },
        data: { payslip_pdf_url: payslipUrl },
      });
    } catch (error) {
      this.logger.error(`Failed to generate/upload payslip for run ${runId}, employee ${employeeId}`, error as Error);
      return settlement;
    }
  }

  // ── TAFSD-726: payroll adjustments ──

  private async adjustmentRun(runId: number, employeeId: number, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const run = await this.prisma.payroll_runs.findUnique({
      where: { id: runId },
      select: { id: true, campus_id: true, period_start: true, period_end: true, is_test: true },
    });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }
    return run;
  }

  async addAdjustment(runId: number, employeeId: number, dto: CreatePayrollAdjustmentDto, user: IJwtStaffPayload) {
    const run = await this.adjustmentRun(runId, employeeId, user);
    await this.adjustments.create(run, employeeId, dto, user);
    // TAFSD-742: recorded as already paid, so it's on the payslip now.
    if (dto.paid_outside) await this.regeneratePayslip(runId, employeeId, user, true);
    return this.getRun(runId, user);
  }

  async updateAdjustment(runId: number, employeeId: number, id: number, dto: UpdatePayrollAdjustmentDto, user: IJwtStaffPayload) {
    const run = await this.adjustmentRun(runId, employeeId, user);
    await this.adjustments.update(run, employeeId, id, dto, user);
    return this.getRun(runId, user);
  }

  async cancelAdjustment(runId: number, employeeId: number, id: number, reason: string, user: IJwtStaffPayload) {
    const run = await this.adjustmentRun(runId, employeeId, user);
    await this.prisma.$transaction(async (tx) => {
      const cancelled = await this.adjustments.cancel(run, employeeId, id, reason, user, tx);
      // TAFSD-727: an NPD return that's cancelled puts the money back in the deposit.
      if (cancelled.deposit_transaction_id) {
        await this.securityDeposits.reverseReturn(cancelled.deposit_transaction_id, tx);
      }
    });
    return this.getRun(runId, user);
  }

  async markAdjustmentPaid(runId: number, employeeId: number, id: number, dto: MarkAdjustmentPaidDto, user: IJwtStaffPayload) {
    const run = await this.adjustmentRun(runId, employeeId, user);
    await this.adjustments.markPaid(run, employeeId, id, user, dto.paid_outside);
    await this.regeneratePayslip(runId, employeeId, user, true);
    return this.getRun(runId, user);
  }

  async undoAdjustmentPaid(runId: number, employeeId: number, id: number, reason: string, user: IJwtStaffPayload) {
    const run = await this.adjustmentRun(runId, employeeId, user);
    await this.adjustments.undoPaid(run, employeeId, id, reason, user);
    await this.regeneratePayslip(runId, employeeId, user, true);
    return this.getRun(runId, user);
  }

  // ── TAFSD-745: correct a finalized line's attendance deductions as an adjustment ──

  /**
   * Works the line out again from today's attendance and the given let-offs,
   * saving nothing, and compares the attendance deductions with the line as
   * it stands: as finalized, or as the latest correction left it.
   */
  private async workOutCorrection(
    runId: number,
    employeeId: number,
    rawWaivers: Record<string, unknown> | undefined,
    user: IJwtStaffPayload,
  ) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) throw new NotFoundException(`Payroll run ${runId} not found`);
    if (run.is_test) throw new BadRequestException('Corrections are not available on test runs.');
    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
    });
    if (!line) throw new NotFoundException(`Payroll line for employee ${employeeId} not found on run ${runId}`);
    if (!line.finalized_at) {
      throw new BadRequestException(
        "This line isn't finalized, so change it directly: let off deductions or override days on the line, then regenerate.",
      );
    }
    const latest = await this.adjustments.latestCorrection(runId, employeeId);
    const basis = (latest && parseCorrection(latest.correction)) ?? {
      waivers: normalizeDeductionWaivers(line.deduction_waivers),
      components: componentsOf(line),
    };
    const waivers = rawWaivers ? normalizeDeductionWaivers(rawWaivers) : basis.waivers;
    const start = run.period_start.toISOString().slice(0, 10);
    const end = run.period_end.toISOString().slice(0, 10);
    for (const date of Object.keys(waivers.days)) {
      if (date < start || date > end) throw new BadRequestException(`${date} is not in this payroll cycle (${start} to ${end}).`);
    }
    const employee = await this.prisma.employee_profiles.findFirst({
      where: { id: employeeId, campus_id: run.campus_id, monthly_pay: { not: null } },
      select: this.employeeLineSelect,
    });
    if (!employee) {
      throw new BadRequestException("This employee is no longer on this run's campus, or has no monthly pay, so the line can't be worked out again.");
    }
    const [computed] = await this.computeEmployeeLinesForRange(
      [employee],
      run.campus_id,
      run.period_start,
      run.period_end,
      line.full_pay_override ? new Set([employeeId]) : undefined,
      new Map([[employeeId, { ...waiversOf(line), deductions: waivers }]]),
    );
    const proposed = componentsOf(computed);
    return { run, line, latest, basis, waivers, proposed, computed, difference: correctionDifference(basis.components, proposed) };
  }

  async previewLineCorrection(runId: number, employeeId: number, dto: PreviewLineCorrectionDto, user: IJwtStaffPayload) {
    const w = await this.workOutCorrection(runId, employeeId, dto.waivers, user);
    const c = w.computed;
    const finalized = componentsOf(w.line);
    return {
      run_id: runId,
      employee_id: employeeId,
      line_paid: !!w.line.disbursed_at,
      finalized: { components: finalized, total: Number(componentsTotal(finalized)) },
      current: {
        components: w.basis.components,
        total: Number(componentsTotal(w.basis.components)),
        waivers: w.basis.waivers,
        correction_id: w.latest?.id ?? null,
      },
      proposed: { components: w.proposed, total: Number(componentsTotal(w.proposed)), waivers: w.waivers },
      difference: Number(w.difference),
      summary: describeCorrection(w.basis.components, w.proposed),
      corrections: await this.adjustments.countCorrections(runId, employeeId),
      // The line as attendance has it today, to show day by day.
      attendance: {
        daily_breakdown: c.daily_breakdown,
        scheduled_working_days: c.scheduled_working_days,
        present_days: c.present_days,
        late_days: c.late_days,
        half_days: c.half_days,
        absent_days: c.absent_days,
        excused_days: c.excused_days,
        unpaid_leave_days: c.unpaid_leave_days,
        unresolved_days: c.unresolved_days,
        total_break_minutes: c.total_break_minutes,
        total_late_minutes: c.total_late_minutes,
        total_early_leave_minutes: c.total_early_leave_minutes,
        ...Object.fromEntries(CORRECTION_COMPONENTS.map((k) => [k, w.proposed[k]])),
      },
    };
  }

  async recordLineCorrection(runId: number, employeeId: number, dto: RecordLineCorrectionDto, user: IJwtStaffPayload) {
    await assertMayChangeEmployee(this.prisma, user, employeeId, 'payroll line');
    const w = await this.workOutCorrection(runId, employeeId, dto.waivers, user);
    if (w.difference.isZero()) {
      throw new BadRequestException('Nothing to record: worked out again, the deductions come to the same as now.');
    }
    const expected = new Prisma.Decimal(dto.expected_amount).toDecimalPlaces(2);
    if (!w.difference.equals(expected)) {
      throw new ConflictException(
        `The difference is now ${w.difference.toFixed(2)}, not ${expected.toFixed(2)}: attendance changed since it was shown. Check it again.`,
      );
    }
    const summary = describeCorrection(w.basis.components, w.proposed);
    await this.prisma.$transaction(async (tx) => {
      // One correction at a time per line: each is measured from the one before.
      await tx.$queryRaw`SELECT id FROM payroll_run_lines WHERE id = ${w.line.id} FOR UPDATE`;
      const latest = await this.adjustments.latestCorrection(runId, employeeId, tx);
      if ((latest?.id ?? null) !== (w.latest?.id ?? null)) {
        throw new ConflictException('Another correction was recorded for this line meanwhile. Recalculate and check again.');
      }
      await this.adjustments.create(
        w.run,
        employeeId,
        {
          amount: Number(w.difference),
          kind: PayrollAdjustmentKind.DEDUCTION_CORRECTION,
          reason: `${dto.reason.trim()} (recalculated: ${summary})`.slice(0, 500),
          apply_in: dto.apply_in,
          paid_outside: dto.paid_outside,
        },
        user,
        { tx, correction: { waivers: w.waivers, components: w.proposed } },
      );
    });
    if (dto.paid_outside) await this.regeneratePayslip(runId, employeeId, user, true);

    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action: 'LINE_CORRECTED',
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: auditActorLabel(user),
      note: `Employee ${employeeId}: finalized line recalculated, ${summary}; difference ${w.difference.toFixed(2)} recorded as an adjustment. Let-offs: ${describeDeductionWaivers(w.waivers)}. Reason: ${dto.reason.trim()}`,
    });
    return this.getRun(runId, user);
  }

  // ── TAFSD-727: change NPD from the payroll ──

  private async assertNpdRunVisible(runId: number | undefined, user: IJwtStaffPayload) {
    if (runId === undefined) return;
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId }, select: { campus_id: true } });
    if (!run || !this.canSeeRun(user, run.campus_id)) throw new NotFoundException(`Payroll run ${runId} not found`);
  }

  async previewNpdChange(employeeId: number, query: NpdChangePreviewQueryDto, user: IJwtStaffPayload) {
    await this.assertNpdRunVisible(query.run_id, user);
    return this.securityDeposits.previewRateChange(employeeId, query, user);
  }

  /** Returns the run it was changed from (refreshed), or null when the employee has no payroll yet. */
  async changeNpd(employeeId: number, dto: ChangeNpdDto, user: IJwtStaffPayload) {
    await this.assertNpdRunVisible(dto.run_id, user);
    if (dto.paid_outside) assertMayRecordPaid(user);
    const runId = await this.securityDeposits.changeRate(employeeId, dto, user);
    if (runId !== null) await this.recomputeRunStatus(runId);
    // TAFSD-742: a give-back already sent outside payroll is paid, so it's on the payslip now.
    if (runId !== null && dto.paid_outside) await this.regeneratePayslip(runId, employeeId, user, true);
    return runId !== null ? this.getRun(runId, user) : null;
  }

  /** Adjustments waiting for a payroll that hasn't been generated yet, for one employee. */
  async pendingAdjustments(employeeId: number, user: IJwtStaffPayload) {
    const employee = await this.prisma.employee_profiles.findUnique({ where: { id: employeeId }, select: { campus_id: true } });
    if (!employee || (employee.campus_id != null && !this.canSeeRun(user, employee.campus_id))) {
      throw new NotFoundException(`Employee ${employeeId} not found`);
    }
    const rows = await this.adjustments.pendingForEmployee(employeeId);
    return rows.map((a) => this.adjustmentView(a));
  }

  /** Returns the persisted payslip URL for an already-settled employee line. */
  async getPayslip(runId: number, employeeId: number, user: IJwtStaffPayload) {
    const run = await this.prisma.payroll_runs.findUnique({ where: { id: runId } });
    if (!run || !this.canSeeRun(user, run.campus_id)) {
      throw new NotFoundException(`Payroll run ${runId} not found`);
    }

    const line = await this.prisma.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      include: { payroll_settlements: true },
    });
    if (!line?.payroll_settlements?.payslip_pdf_url) {
      throw new NotFoundException('This employee has not been settled for this payroll run yet, so there is no payslip.');
    }
    return { pdf_url: line.payroll_settlements.payslip_pdf_url };
  }
}
