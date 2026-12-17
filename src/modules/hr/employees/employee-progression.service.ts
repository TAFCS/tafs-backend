import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { timingsKey, type EmployeeTimingsSnapshot } from './employee-day-timings.util';

export type PrismaTx = Prisma.TransactionClient;

/** Statuses that take an employee off the roll (TAFSD-602; same set as tenure-window.util). */
const OFF_PAYROLL_STATUSES = new Set(['LEFT', 'TERMINATED']);

/**
 * One class/section assignment. TAFSD-777: `campus_id` is the campus it is
 * taught at; `subject_ids` are the subjects taught there, sorted; empty = "All
 * subjects". Periods recorded before TAFSD-777 have neither: they read as the
 * period's own campus and "All subjects" (what every assignment meant then),
 * see `classSectionsFromPeriod`.
 */
export type ClassSectionSnapshot = {
  campus_id?: number | null;
  class_id: number;
  section_id: number | null;
  subject_ids?: number[];
};

/** The employment state that is tracked over time. */
export type EmployeeProgressionSnapshot = {
  campusId: number | null;
  segmentId: number | null;
  departmentId: number | null;
  staffCategoryId: number | null;
  reportingManagerId: number | null;
  jobTitle: string | null;
  employmentType: string | null;
  employmentStatus: string;
  monthlyPay: Prisma.Decimal | string | number | null;
  payrollEnabled: boolean;
  classSections: ClassSectionSnapshot[];
  /**
   * TAFSD-363: reporting / leaving times, relaxation, working days and
   * per-weekday timings. Omitted by callers that don't load them (salary
   * increments, staff editing): the open period's timings carry forward.
   */
  timings?: EmployeeTimingsSnapshot;
};

export type EmployeeProgressionChangeParams = EmployeeProgressionSnapshot & {
  employeeId: number;
  changeType: string;
  changedBy: string | null;
  notes?: string | null;
  /** Override timestamp (used by the backfill). Defaults to now. */
  at?: Date;
};

function sortedIds(ids: unknown): number[] {
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.map(Number).filter((n) => Number.isFinite(n)))].sort((a, b) => a - b);
}

/**
 * The snapshot of loaded assignment rows. Load them with their subjects
 * (`ASSIGNMENT_SUBJECTS_INCLUDE` or `{ subjects: { select: { subject_id: true } } }`):
 * rows without them read as "All subjects".
 */
export function classSectionsSnapshot(
  rows:
    | { campus_id: number; class_id: number; section_id: number | null; subjects?: { subject_id: number }[] | null }[]
    | null
    | undefined,
): ClassSectionSnapshot[] {
  return (rows ?? []).map((a) => ({
    campus_id: a.campus_id,
    class_id: a.class_id,
    section_id: a.section_id ?? null,
    subject_ids: sortedIds((a.subjects ?? []).map((s) => s.subject_id)),
  }));
}

/**
 * The class/section snapshot stored on a period. Entries written before
 * TAFSD-777 carry no campus: they were taught at the employee's campus of that
 * period, which is what the migration backfilled.
 */
export function classSectionsFromPeriod(json: unknown, periodCampusId: number | null): ClassSectionSnapshot[] {
  if (!Array.isArray(json)) return [];
  return (json as ClassSectionSnapshot[]).map((r) => ({
    ...r,
    campus_id: r?.campus_id ?? periodCampusId,
  }));
}

/** Stable string form of a class/section assignment set, order-independent. */
function normalizeClassSections(rows: unknown): string {
  if (!Array.isArray(rows)) return '[]';
  const cleaned = rows
    .map((r) => ({
      campus_id:
        (r as ClassSectionSnapshot)?.campus_id == null
          ? null
          : Number((r as ClassSectionSnapshot).campus_id),
      class_id: Number((r as ClassSectionSnapshot)?.class_id),
      section_id:
        (r as ClassSectionSnapshot)?.section_id == null
          ? null
          : Number((r as ClassSectionSnapshot).section_id),
      subject_ids: sortedIds((r as ClassSectionSnapshot)?.subject_ids),
    }))
    .filter((r) => Number.isFinite(r.class_id))
    .sort(
      (a, b) =>
        (a.campus_id ?? -1) - (b.campus_id ?? -1) ||
        a.class_id - b.class_id ||
        (a.section_id ?? -1) - (b.section_id ?? -1),
    );
  return JSON.stringify(cleaned);
}

/** Money values arrive as Decimal | string | number | null; compare as strings. */
function normalizeMoney(value: EmployeeProgressionSnapshot['monthlyPay']): string {
  if (value == null) return '';
  return String(value);
}

function snapshotsEqual(
  a: EmployeeProgressionSnapshot,
  b: EmployeeProgressionSnapshot,
): boolean {
  return (
    a.campusId === b.campusId &&
    a.segmentId === b.segmentId &&
    a.departmentId === b.departmentId &&
    a.staffCategoryId === b.staffCategoryId &&
    a.reportingManagerId === b.reportingManagerId &&
    (a.jobTitle ?? null) === (b.jobTitle ?? null) &&
    (a.employmentType ?? null) === (b.employmentType ?? null) &&
    a.employmentStatus === b.employmentStatus &&
    normalizeMoney(a.monthlyPay) === normalizeMoney(b.monthlyPay) &&
    a.payrollEnabled === b.payrollEnabled &&
    normalizeClassSections(a.classSections) ===
      normalizeClassSections(b.classSections) &&
    // Only compared when the caller supplied timings (see the type).
    // A period recorded before timings were tracked (none on it) is filled in
    // rather than treated as a change.
    (b.timings === undefined || a.timings === undefined || timingsKey(a.timings) === timingsKey(b.timings))
  );
}

function openPeriodToSnapshot(open: {
  campus_id: number | null;
  segment_id: number | null;
  department_id: number | null;
  staff_category_id: number | null;
  reporting_manager_id: number | null;
  job_title: string | null;
  employment_type: string | null;
  employment_status: string;
  monthly_pay: Prisma.Decimal | null;
  payroll_enabled: boolean;
  class_sections: Prisma.JsonValue | null;
  timings?: Prisma.JsonValue | null;
}): EmployeeProgressionSnapshot {
  return {
    campusId: open.campus_id,
    segmentId: open.segment_id,
    departmentId: open.department_id,
    staffCategoryId: open.staff_category_id,
    reportingManagerId: open.reporting_manager_id,
    jobTitle: open.job_title,
    employmentType: open.employment_type,
    employmentStatus: open.employment_status,
    monthlyPay: open.monthly_pay,
    payrollEnabled: open.payroll_enabled,
    classSections: classSectionsFromPeriod(open.class_sections, open.campus_id),
    timings: (open.timings as unknown as EmployeeTimingsSnapshot | null) ?? undefined,
  };
}

/** The tracked snapshot of an employee_profiles row (with its class/section assignments included). */
export function progressionSnapshotFromRow(row: any): EmployeeProgressionSnapshot {
  return {
    campusId: row.campus_id ?? null,
    segmentId: row.segment_id ?? null,
    departmentId: row.department_id ?? null,
    staffCategoryId: row.staff_category_id ?? null,
    reportingManagerId: row.reporting_manager_id ?? null,
    jobTitle: row.job_title ?? null,
    employmentType: row.employment_type ?? null,
    employmentStatus: row.employment_status,
    monthlyPay: row.monthly_pay ?? null,
    payrollEnabled: row.payroll_enabled ?? true,
    classSections: classSectionsSnapshot(row.employee_class_section_assignments),
  };
}

@Injectable()
export class EmployeeProgressionService {
  /**
   * Close the employee's open employment period (if any) and open a new one
   * when any tracked field actually changed. No-op otherwise.
   */
  async recordProgressionChange(
    tx: PrismaTx,
    params: EmployeeProgressionChangeParams,
  ): Promise<void> {
    const open = await tx.employee_progression_periods.findFirst({
      where: { employee_id: params.employeeId, valid_to: null },
    });

    if (open && snapshotsEqual(openPeriodToSnapshot(open), params)) {
      if (open.timings == null && params.timings) {
        await tx.employee_progression_periods.update({
          where: { id: open.id },
          data: { timings: params.timings as unknown as Prisma.InputJsonValue },
        });
      }
      return;
    }

    const now = params.at ?? new Date();

    if (open) {
      await tx.employee_progression_periods.update({
        where: { id: open.id },
        data: { valid_to: now },
      });
    }

    await tx.employee_progression_periods.create({
      data: {
        employee_id: params.employeeId,
        campus_id: params.campusId,
        segment_id: params.segmentId,
        department_id: params.departmentId,
        staff_category_id: params.staffCategoryId,
        reporting_manager_id: params.reportingManagerId,
        job_title: params.jobTitle,
        employment_type: params.employmentType,
        employment_status: params.employmentStatus,
        monthly_pay: params.monthlyPay ?? null,
        payroll_enabled: params.payrollEnabled,
        class_sections: params.classSections as unknown as Prisma.InputJsonValue,
        timings: ((params.timings ?? open?.timings) as unknown as Prisma.InputJsonValue) ?? Prisma.DbNull,
        change_type: params.changeType,
        changed_by: params.changedBy,
        notes: params.notes ?? null,
        valid_from: now,
        valid_to: null,
      },
    });
  }

  /**
   * Record the employee's current state as it stands in the database (inside
   * `tx`, after a write) on the progression timeline. For writes outside the
   * employee form that change one tracked thing, such as the Teacher subjects
   * screen's class/section links (TAFSD-782). The open period's timings carry
   * forward. A no-op when nothing tracked changed.
   */
  async recordCurrentState(
    tx: PrismaTx,
    employeeId: number,
    opts: {
      changeType: string;
      changedBy: string | null;
      notes?: string | null;
    },
  ): Promise<void> {
    const row = await tx.employee_profiles.findUnique({
      where: { id: employeeId },
      include: {
        employee_class_section_assignments: {
          select: {
            campus_id: true,
            class_id: true,
            section_id: true,
            subjects: { select: { subject_id: true } },
          },
        },
      },
    });
    if (!row) return;
    await this.recordProgressionChange(tx, {
      employeeId,
      ...progressionSnapshotFromRow(row),
      changeType: opts.changeType,
      changedBy: opts.changedBy,
      notes: opts.notes ?? null,
    });
  }

  /**
   * TAFSD-602: the LEFT / TERMINATED row opens when the status change is
   * recorded, which is rarely the day after the date of leaving. Move the
   * boundary between the last ACTIVE row and the first row of the current
   * leave to UTC midnight of the day after `dateOfLeaving`, so the ACTIVE row
   * (valid_to exclusive) covers the leaving date itself. Called on rejoin,
   * just before date_of_leaving is cleared.
   *
   * The boundary never moves past now or past the end of that first leave
   * row (a leave revoked before its date leaves no gap), and never back past
   * the ACTIVE row's own start. No-op when the rows aren't shaped as
   * expected.
   */
  async alignLeaveBoundary(tx: PrismaTx, employeeId: number, dateOfLeaving: Date): Promise<void> {
    const periods = await tx.employee_progression_periods.findMany({
      where: { employee_id: employeeId },
      orderBy: [{ valid_from: 'asc' }, { id: 'asc' }],
      select: { id: true, employment_status: true, valid_from: true, valid_to: true },
    });
    let lastActive = -1;
    for (let i = 0; i < periods.length; i++) {
      if (!OFF_PAYROLL_STATUSES.has(periods[i].employment_status)) lastActive = i;
    }
    if (lastActive < 0 || lastActive === periods.length - 1) return;
    const active = periods[lastActive];
    const firstLeave = periods[lastActive + 1];
    if (!OFF_PAYROLL_STATUSES.has(firstLeave.employment_status)) return;
    if (!active.valid_to || active.valid_to.getTime() !== firstLeave.valid_from.getTime()) return;

    const dayAfter = new Date(
      Date.UTC(dateOfLeaving.getUTCFullYear(), dateOfLeaving.getUTCMonth(), dateOfLeaving.getUTCDate() + 1),
    );
    const ceiling = Math.min(Date.now(), firstLeave.valid_to?.getTime() ?? Number.POSITIVE_INFINITY);
    const boundary = new Date(Math.max(Math.min(dayAfter.getTime(), ceiling), active.valid_from.getTime()));
    if (boundary.getTime() === firstLeave.valid_from.getTime()) return;

    await tx.employee_progression_periods.update({ where: { id: active.id }, data: { valid_to: boundary } });
    await tx.employee_progression_periods.update({ where: { id: firstLeave.id }, data: { valid_from: boundary } });
  }

  /**
   * Pick a specific label when exactly one dimension changed, else `defaultType`.
   */
  resolveChangeType(params: {
    prior: EmployeeProgressionSnapshot | null;
    next: EmployeeProgressionSnapshot;
    defaultType: string;
  }): string {
    const { prior, next, defaultType } = params;
    if (!prior) return defaultType;

    const payChanged =
      normalizeMoney(prior.monthlyPay) !== normalizeMoney(next.monthlyPay) ||
      prior.payrollEnabled !== next.payrollEnabled;
    const statusChanged = prior.employmentStatus !== next.employmentStatus;
    const segmentChanged = prior.segmentId !== next.segmentId;
    const campusChanged = prior.campusId !== next.campusId;
    const classesChanged =
      normalizeClassSections(prior.classSections) !==
      normalizeClassSections(next.classSections);
    const otherChanged =
      prior.departmentId !== next.departmentId ||
      prior.staffCategoryId !== next.staffCategoryId ||
      prior.reportingManagerId !== next.reportingManagerId ||
      (prior.jobTitle ?? null) !== (next.jobTitle ?? null) ||
      (prior.employmentType ?? null) !== (next.employmentType ?? null);
    const timingsChanged =
      next.timings !== undefined &&
      prior.timings !== undefined &&
      timingsKey(prior.timings) !== timingsKey(next.timings);

    const changedDimensions = [
      payChanged,
      statusChanged,
      segmentChanged,
      campusChanged,
      classesChanged,
      otherChanged,
      timingsChanged,
    ].filter(Boolean).length;

    if (changedDimensions !== 1) return defaultType;

    if (payChanged) return 'PAY_CHANGED';
    // Use the new status itself (LEFT, TERMINATED, ACTIVE, …) so UI gap bands
    // can key off change_type the same way student progression does.
    if (statusChanged) return next.employmentStatus || 'STATUS_CHANGED';
    if (segmentChanged) return 'SEGMENT_CHANGED';
    if (campusChanged) return 'TRANSFERRED';
    if (classesChanged) return 'CLASS_REASSIGNED';
    if (timingsChanged) return 'TIMING_CHANGED';
    return defaultType;
  }
}
