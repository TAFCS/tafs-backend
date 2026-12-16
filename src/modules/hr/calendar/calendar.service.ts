import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { isWeekendDate, isSaturdayDate, parseCalendarDateKey } from './student-calendar-day.util';
import { HolidayAttendanceSyncService } from './holiday-attendance-sync.service';
import { CalendarNotificationService, formatNotificationReport, type CalendarNotificationReport } from './calendar-notification.service';
import { StaffCalendarNotificationService } from './staff-calendar-notification.service';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { expandHolidayTargets, type NotOfferedTarget } from './scoped-holiday-targets';

import { IsInt, IsDateString, IsString, IsOptional, IsIn, IsArray, ArrayMinSize, ArrayMaxSize } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateCalendarDayDto {
  @Type(() => Number)
  @IsInt()
  campus_id: number;

  @IsDateString()
  date: string;

  @IsString()
  @IsIn(['WORKDAY', 'HOLIDAY', 'WEEKEND'])
  day_type: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsString()
  @IsIn(['STUDENT', 'STAFF'])
  applies_to: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  class_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  section_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  department_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  employee_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  staff_category_id?: number;
}

export class CreateBulkCalendarDayDto {
  @IsDateString()
  date: string;

  @IsString()
  @IsIn(['WORKDAY', 'HOLIDAY', 'WEEKEND'])
  day_type: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsString()
  @IsIn(['STUDENT', 'STAFF'])
  applies_to: string;
}

/**
 * TAFSD-761: a student holiday (or weekend opening) for several campuses,
 * classes and sections in one save. No classes = whole campus; no sections =
 * whole class. See scoped-holiday-targets.ts.
 */
export class CreateScopedCalendarDaysDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  @Type(() => Number)
  campus_ids: number[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Type(() => Number)
  class_ids?: number[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Type(() => Number)
  section_ids?: number[];

  @IsDateString()
  date: string;

  @IsString()
  @IsIn(['WORKDAY', 'HOLIDAY'])
  day_type: string;

  @IsOptional()
  @IsString()
  description?: string;
}

export interface ScopedCalendarCreateResult {
  targets_total: number;
  created: number;
  /** Already had an entry with exactly this scope on this date. */
  skipped: number;
  failed: number;
  errors: { campus_id: number; class_id: number | null; section_id: number | null; message: string }[];
  /** Picked combinations the campus doesn't run, so nothing was written. */
  not_offered: NotOfferedTarget[];
  notification_report?: CalendarNotificationReport | null;
  notification_warning?: string | null;
}

/** Most rows one scoped save may write. */
export const MAX_SCOPED_TARGETS = 500;

export class CreateEmployeeCalendarDaysDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  @Type(() => Number)
  employee_ids: number[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(90)
  @IsDateString({}, { each: true })
  dates: string[];

  @IsString()
  @IsIn(['WORKDAY', 'HOLIDAY'])
  day_type: string;

  @IsOptional()
  @IsString()
  description?: string;
}

export interface EmployeeCalendarDaysResult {
  employees_total: number;
  dates_total: number;
  created: number;
  skipped: number;
  failed: number;
  /** Detailed list of employee/date pairs where the requested override was applied (created). */
  applied: Array<{
    employee_id: number;
    employee_name?: string | null;
    date: string;
    day_type: 'HOLIDAY' | 'WORKDAY';
    description?: string | null;
  }>;
  /** Detailed list of employee/date pairs that were NOT applied because a row already existed. */
  skipped_details: Array<{
    employee_id: number;
    employee_name?: string | null;
    date: string;
    reason: string;
    existing_day_type?: string | null;
    existing_description?: string | null;
  }>;
  errors: { employee_id: number; date: string; message: string }[];
  /** Saturday-scoped HOLIDAY entries created for an employee who already has a
   *  mandatory Saturday schedule for that date — the mandatory Saturday wins,
   *  so the holiday will have no effect for them on that date. */
  conflicts: { employee_id: number; date: string; message: string }[];
  /** Always empty on the bulk-employees path — attendance re-sync runs in the
   *  background after the response. Kept for API shape compatibility; failures
   *  are logged server-side (retry from Academic Calendar if needed). */
  sync_failed: { campus_id: number; date: string }[];
}

export class SyncCalendarAttendanceDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  campus_id?: number;

  @IsDateString()
  date: string;

  @IsOptional()
  force?: boolean;

  @IsOptional()
  all_campuses?: boolean;
}

export interface BulkCalendarCreateResult {
  campuses_total: number;
  created: number;
  skipped: number;
  failed: number;
  errors: { campus_id: number; message: string }[];
  /** Campuses where the calendar row saved but the attendance re-sync failed. */
  sync_failed: number;
  /** Aggregated family notification delivery across campuses that were created. */
  notification_report?: CalendarNotificationReport | null;
  notification_warning?: string | null;
}

@Injectable()
export class CalendarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly holidaySync: HolidayAttendanceSyncService,
    private readonly notificationService: CalendarNotificationService,
    private readonly staffNotificationService: StaffCalendarNotificationService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  async findAll(campusId?: number, appliesTo?: string, employeeId?: number) {
    if (campusId == null && employeeId == null) {
      throw new BadRequestException('campusId or employeeId is required');
    }
    return this.prisma.academic_calendar_days.findMany({
      where: {
        ...(campusId != null ? { campus_id: campusId } : {}),
        ...(appliesTo ? { applies_to: appliesTo } : {}),
        ...(employeeId != null ? { employee_id: employeeId } : {}),
      },
      include: {
        classes: { select: { id: true, description: true, class_code: true } },
        sections: { select: { id: true, description: true } },
        departments: { select: { id: true, name: true } },
        staff_categories: { select: { id: true, code: true, name: true, department_id: true } },
        employee: { select: { id: true, full_name: true, employee_code: true } },
      },
      orderBy: { date: 'asc' },
    });
  }

  async findOne(id: number) {
    const day = await this.prisma.academic_calendar_days.findUnique({
      where: { id },
      include: {
        classes: { select: { id: true, description: true, class_code: true } },
        sections: { select: { id: true, description: true } },
        departments: { select: { id: true, name: true } },
        staff_categories: { select: { id: true, code: true, name: true, department_id: true } },
        employee: { select: { id: true, full_name: true, employee_code: true } },
      },
    });
    if (!day) {
      throw new NotFoundException(`Calendar day with ID ${id} not found`);
    }
    return day;
  }

  async syncAttendance(dto: SyncCalendarAttendanceDto) {
    const date = this.holidaySync.parseDateKey(dto.date);
    const force = dto.force ?? false;

    if (dto.all_campuses) {
      return this.holidaySync.syncAllCampusesForDate(date, { force });
    }

    if (dto.campus_id == null) {
      throw new BadRequestException('campus_id is required unless all_campuses is true');
    }

    return this.holidaySync.syncCampusForDate(dto.campus_id, date, { force });
  }

  private validateScope(dto: CreateCalendarDayDto) {
    if (dto.section_id != null && dto.class_id == null) {
      throw new BadRequestException('section_id requires class_id');
    }
    if (dto.applies_to === 'STUDENT' && (dto.department_id != null || dto.employee_id != null || dto.staff_category_id != null)) {
      throw new BadRequestException('department_id, staff_category_id, and employee_id are only valid for STAFF calendar entries');
    }
    if (dto.applies_to === 'STAFF' && (dto.class_id != null || dto.section_id != null)) {
      throw new BadRequestException('class_id and section_id are only valid for STUDENT calendar entries');
    }
  }

  private validateStudentDayType(dto: CreateCalendarDayDto) {
    if (dto.applies_to !== 'STUDENT') return;

    const date = parseCalendarDateKey(dto.date);

    if (dto.day_type === 'WORKDAY' && !isWeekendDate(date)) {
      throw new BadRequestException(
        'Student WORKDAY overrides are only for Saturdays and Sundays (turn a weekend back on).',
      );
    }

    if (dto.day_type === 'WEEKEND') {
      throw new BadRequestException(
        'Student weekends are off by default. Use HOLIDAY for named holidays or WORKDAY to open a weekend.',
      );
    }
  }

  private scopeWhere(dto: CreateCalendarDayDto) {
    return {
      campus_id: dto.campus_id,
      date: new Date(dto.date),
      applies_to: dto.applies_to,
      class_id: dto.class_id ?? null,
      section_id: dto.section_id ?? null,
      department_id: dto.department_id ?? null,
      staff_category_id: dto.staff_category_id ?? null,
      employee_id: dto.employee_id ?? null,
    };
  }

  private dateKeyFromRow(row: { date: Date }): string {
    return row.date.toISOString().slice(0, 10);
  }

  /**
   * A Saturday-scoped STAFF HOLIDAY entry for a specific employee has no effect
   * if that employee already has a mandatory Saturday schedule for the same date —
   * applyMandatorySaturday() in the resolver always wins. Surface that instead of
   * letting the override silently do nothing.
   */
  private async checkSaturdayConflict(day: {
    applies_to: string;
    day_type: string;
    employee_id: number | null;
    date: Date;
  }): Promise<string | null> {
    if (day.applies_to !== 'STAFF' || day.day_type !== 'HOLIDAY' || day.employee_id == null) return null;
    if (!isSaturdayDate(day.date)) return null;

    const mandatory = await this.prisma.teacher_saturday_schedules.findUnique({
      where: { employee_id_date: { employee_id: day.employee_id, date: day.date } },
    });
    if (!mandatory) return null;

    return 'This employee has a mandatory Saturday schedule for this date, which takes priority — this holiday will have no effect unless the mandatory Saturday is removed first.';
  }

  async create(
    dto: CreateCalendarDayDto,
    createdBy?: string,
    changedBy?: string,
    options?: { skipSync?: boolean },
  ) {
    this.validateScope(dto);
    this.validateStudentDayType(dto);

    const existing = await this.prisma.academic_calendar_days.findFirst({
      where: this.scopeWhere(dto),
    });
    if (existing) {
      throw new BadRequestException('A calendar entry with the same scope already exists for this date');
    }

    const day = await this.prisma.academic_calendar_days.create({
      data: {
        ...this.scopeWhere(dto),
        day_type: dto.day_type,
        description: dto.description || null,
        created_by: createdBy ?? null,
      },
      include: {
        classes: { select: { id: true, description: true, class_code: true } },
        sections: { select: { id: true, description: true } },
        departments: { select: { id: true, name: true } },
        staff_categories: { select: { id: true, code: true, name: true } },
        employee: { select: { id: true, full_name: true, employee_code: true } },
      },
    });

    let syncWarning: string | null = null;
    if (!options?.skipSync) {
      const syncResult = await this.holidaySync.syncAfterCalendarChange(day.campus_id, dto.date);
      if (syncResult === null) {
        syncWarning = 'Calendar entry saved, but the attendance re-sync failed — use "Apply holiday attendance manually" to retry.';
      }
    }
    const conflictWarning = await this.checkSaturdayConflict(day);

    let notificationReport: CalendarNotificationReport | null = null;
    let notificationWarning: string | null = null;
    if (day.applies_to === 'STUDENT') {
      try {
        if (day.day_type === 'HOLIDAY') {
          notificationReport = await this.notificationService.notifyFamiliesForCalendarDay(day);
        } else if (day.day_type === 'WORKDAY' && isWeekendDate(day.date)) {
          notificationReport = await this.notificationService.notifySchoolOpenForCalendarDay(day);
        }
        notificationWarning = formatNotificationReport(notificationReport);
      } catch (err: any) {
        console.error('[Calendar] Student notify (created) failed:', err?.message);
        notificationReport = {
          attempted: 0,
          notified: 0,
          already_notified: 0,
          skipped_no_family: 0,
          failed: 1,
          failures: [{ student_cc: 0, reason: err?.message || 'Notification batch failed' }],
        };
        notificationWarning =
          'Calendar entry saved, but sending family notifications failed — check notification templates / FCM.';
      }
      if (notificationReport) {
        await this.persistNotificationReport({
          calendarDayId: day.id,
          campusId: day.campus_id,
          date: day.date,
          dayType: day.day_type,
          alertType: day.day_type === 'HOLIDAY' ? 'HOLIDAY' : 'SCHOOL_OPEN',
          description: day.description,
          report: notificationReport,
          summary: notificationWarning,
          createdBy: changedBy ?? createdBy ?? null,
        });
      }
    } else if (day.applies_to === 'STAFF') {
      void this.staffNotificationService
        .notifyForCalendarChange(day, 'CREATED')
        .catch((err) => console.error('[Calendar] Staff notice (created) failed:', err?.message));
      if (conflictWarning && day.employee_id != null) {
        void this.staffNotificationService
          .notifySaturdayConflict(day.employee_id, day.date)
          .catch((err) => console.error('[Calendar] Staff conflict notice failed:', err?.message));
      }
    }

    void this.auditLogs.log({
      entity_type: 'ACADEMIC_CALENDAR_DAY',
      entity_id: String(day.id),
      action: 'CREATED',
      changed_by: changedBy ?? createdBy ?? 'system',
      note: `${day.day_type} on ${this.dateKeyFromRow(day)} for ${day.applies_to}, campus #${day.campus_id}.${day.description ? ` ${day.description}` : ''}`,
    });

    return {
      ...day,
      sync_warning: syncWarning,
      conflict_warning: conflictWarning,
      notification_report: notificationReport,
      notification_warning: notificationWarning,
    };
  }

  async createBulk(dto: CreateBulkCalendarDayDto, createdBy?: string, changedBy?: string): Promise<BulkCalendarCreateResult> {
    const template: Omit<CreateCalendarDayDto, 'campus_id'> = {
      date: dto.date,
      day_type: dto.day_type,
      description: dto.description,
      applies_to: dto.applies_to,
    };
    this.validateStudentDayType({ ...template, campus_id: 0 });

    const campuses = await this.prisma.campuses.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
    const aggregatedNotify: CalendarNotificationReport = {
      attempted: 0,
      notified: 0,
      already_notified: 0,
      skipped_no_family: 0,
      failed: 0,
      failures: [],
    };
    const result: BulkCalendarCreateResult = {
      campuses_total: campuses.length,
      created: 0,
      skipped: 0,
      failed: 0,
      errors: [],
      sync_failed: 0,
      notification_report: null,
      notification_warning: null,
    };

    for (const campus of campuses) {
      try {
        const day = await this.create({ ...template, campus_id: campus.id }, createdBy, changedBy, { skipSync: true });
        result.created++;
        const nr = day.notification_report as CalendarNotificationReport | null | undefined;
        if (nr) {
          aggregatedNotify.attempted += nr.attempted;
          aggregatedNotify.notified += nr.notified;
          aggregatedNotify.already_notified += nr.already_notified;
          aggregatedNotify.skipped_no_family += nr.skipped_no_family;
          aggregatedNotify.failed += nr.failed;
          if (aggregatedNotify.failures.length < 20) {
            aggregatedNotify.failures.push(...nr.failures.slice(0, 20 - aggregatedNotify.failures.length));
          }
        }
      } catch (err) {
        const message = err instanceof BadRequestException ? String(err.message) : (err as Error).message;
        if (message.includes('same scope already exists')) {
          result.skipped++;
        } else {
          result.failed++;
          result.errors.push({ campus_id: campus.id, message });
        }
      }
    }

    // Attendance re-sync rescans the campus rosters — kick it off in the
    // background so the bulk save HTTP response returns immediately.
    for (const campus of campuses) {
      void this.holidaySync
        .syncAfterCalendarChange(campus.id, dto.date)
        .catch((err) =>
          console.error(
            `[Calendar] Bulk background attendance sync failed for campus ${campus.id} on ${dto.date}:`,
            (err as Error)?.message,
          ),
        );
    }

    if (result.created === 0 && result.failed > 0) {
      throw new BadRequestException(
        `Failed to create calendar entry on all campuses (${result.failed} failed${result.skipped > 0 ? `, ${result.skipped} already exist` : ''}).`,
      );
    }

    if (aggregatedNotify.attempted > 0 || aggregatedNotify.failed > 0 || aggregatedNotify.skipped_no_family > 0) {
      result.notification_report = aggregatedNotify;
      result.notification_warning = formatNotificationReport(aggregatedNotify);
    }

    return result;
  }

  /**
   * TAFSD-761: one student calendar entry per selected campus × class × section
   * the school runs. Each row goes through create(), so duplicates, family
   * notifications and the audit log behave exactly as a single save; the
   * attendance re-sync runs once per campus in the background afterwards.
   */
  async createForScopes(
    dto: CreateScopedCalendarDaysDto,
    createdBy?: string,
    changedBy?: string,
  ): Promise<ScopedCalendarCreateResult> {
    const campusIds = [...new Set(dto.campus_ids)];
    const classIds = [...new Set(dto.class_ids ?? [])];
    const sectionIds = [...new Set(dto.section_ids ?? [])];
    if (sectionIds.length > 0 && classIds.length === 0) {
      throw new BadRequestException('Pick at least one class to narrow a holiday to sections');
    }
    this.validateStudentDayType({
      campus_id: 0,
      date: dto.date,
      day_type: dto.day_type,
      applies_to: 'STUDENT',
    });

    const [offeredClasses, offeredSections] = classIds.length === 0
      ? [[], []]
      : await Promise.all([
          this.prisma.campus_classes.findMany({
            where: { campus_id: { in: campusIds }, class_id: { in: classIds }, is_active: true },
            select: { campus_id: true, class_id: true },
          }),
          sectionIds.length === 0
            ? Promise.resolve([])
            : this.prisma.campus_sections.findMany({
                where: {
                  campus_id: { in: campusIds },
                  class_id: { in: classIds },
                  section_id: { in: sectionIds },
                  is_active: true,
                },
                select: { campus_id: true, class_id: true, section_id: true },
              }),
        ]);

    const { targets, not_offered } = expandHolidayTargets(
      { campus_ids: campusIds, class_ids: classIds, section_ids: sectionIds },
      { classes: offeredClasses, sections: offeredSections },
    );
    if (targets.length === 0) {
      throw new BadRequestException('None of the picked classes or sections run at the picked campuses');
    }
    if (targets.length > MAX_SCOPED_TARGETS) {
      throw new BadRequestException(
        `That is ${targets.length} separate entries; save at most ${MAX_SCOPED_TARGETS} at a time`,
      );
    }

    const aggregatedNotify: CalendarNotificationReport = {
      attempted: 0,
      notified: 0,
      already_notified: 0,
      skipped_no_family: 0,
      failed: 0,
      failures: [],
    };
    const result: ScopedCalendarCreateResult = {
      targets_total: targets.length,
      created: 0,
      skipped: 0,
      failed: 0,
      errors: [],
      not_offered,
      notification_report: null,
      notification_warning: null,
    };

    for (const target of targets) {
      try {
        const day = await this.create(
          {
            campus_id: target.campus_id,
            class_id: target.class_id ?? undefined,
            section_id: target.section_id ?? undefined,
            date: dto.date,
            day_type: dto.day_type,
            description: dto.description,
            applies_to: 'STUDENT',
          },
          createdBy,
          changedBy,
          { skipSync: true },
        );
        result.created++;
        const nr = day.notification_report as CalendarNotificationReport | null | undefined;
        if (nr) {
          aggregatedNotify.attempted += nr.attempted;
          aggregatedNotify.notified += nr.notified;
          aggregatedNotify.already_notified += nr.already_notified;
          aggregatedNotify.skipped_no_family += nr.skipped_no_family;
          aggregatedNotify.failed += nr.failed;
          if (aggregatedNotify.failures.length < 20) {
            aggregatedNotify.failures.push(...nr.failures.slice(0, 20 - aggregatedNotify.failures.length));
          }
        }
      } catch (err) {
        const message = err instanceof BadRequestException ? String(err.message) : (err as Error).message;
        if (message.includes('same scope already exists')) {
          result.skipped++;
        } else {
          result.failed++;
          result.errors.push({ ...target, message });
        }
      }
    }

    // Re-sync each touched campus once, in the background, like the
    // all-campuses save.
    for (const campusId of new Set(targets.map((t) => t.campus_id))) {
      void this.holidaySync
        .syncAfterCalendarChange(campusId, dto.date)
        .catch((err) =>
          console.error(
            `[Calendar] Scoped background attendance sync failed for campus ${campusId} on ${dto.date}:`,
            (err as Error)?.message,
          ),
        );
    }

    if (result.created === 0 && result.failed > 0) {
      throw new BadRequestException(
        `Failed to create any of the ${targets.length} calendar entries (${result.failed} failed${result.skipped > 0 ? `, ${result.skipped} already exist` : ''}).`,
      );
    }

    if (aggregatedNotify.attempted > 0 || aggregatedNotify.failed > 0 || aggregatedNotify.skipped_no_family > 0) {
      result.notification_report = aggregatedNotify;
      result.notification_warning = formatNotificationReport(aggregatedNotify);
    }

    return result;
  }

  /**
   * Per-employee day override (e.g. a one-off holiday for specific staff) —
   * `employee_id` scope already outranks every other STAFF calendar scope
   * (campus/department/staff_category) in CalendarDayResolverService's
   * specificity ranking, so this always wins for the employees it targets.
   *
   * Hot path: prefetch existing scopes → createMany in chunks → fire-and-forget
   * campus attendance sync. Avoids the old employees×dates sequential create()
   * loop that blocked on per-row lookups and full-roster syncs.
   */
  async createForEmployees(
    dto: CreateEmployeeCalendarDaysDto,
    createdBy?: string,
    changedBy?: string,
  ): Promise<EmployeeCalendarDaysResult> {
    if (dto.day_type !== 'HOLIDAY' && dto.day_type !== 'WORKDAY') {
      throw new BadRequestException('Employee overrides only support HOLIDAY or WORKDAY');
    }

    const uniqueEmployeeIds = [...new Set(dto.employee_ids)];
    const employees = await this.prisma.employee_profiles.findMany({
      where: { id: { in: uniqueEmployeeIds } },
      select: { id: true, full_name: true, campus_id: true },
    });
    if (employees.length !== uniqueEmployeeIds.length) {
      throw new BadRequestException('One or more employee IDs were not found');
    }

    const uniqueDates = [...new Set(dto.dates)];
    const dateObjs = uniqueDates.map((d) => parseCalendarDateKey(d));
    const result: EmployeeCalendarDaysResult = {
      employees_total: employees.length,
      dates_total: uniqueDates.length,
      created: 0,
      skipped: 0,
      failed: 0,
      applied: [],
      skipped_details: [],
      errors: [],
      conflicts: [],
      // Sync is kicked off asynchronously — failures are logged server-side.
      // Callers should retry from Academic Calendar if attendance looks stale.
      sync_failed: [],
    };

    // Employees with no campus assigned can't get a campus-scoped calendar row —
    // skip just them (one failed entry per date) instead of aborting the whole
    // batch, so the rest of the selection still gets processed.
    const missingCampus = employees.filter((e) => e.campus_id == null);
    for (const employee of missingCampus) {
      for (const date of uniqueDates) {
        result.failed++;
        result.errors.push({
          employee_id: employee.id,
          date,
          message: `${employee.full_name ?? `Employee #${employee.id}`} has no campus assigned`,
        });
        result.skipped_details.push({
          employee_id: employee.id,
          employee_name: employee.full_name ?? null,
          date,
          reason: `${employee.full_name ?? `Employee #${employee.id}`} has no campus assigned`,
          existing_day_type: null,
          existing_description: null,
        });
      }
    }
    const eligibleEmployees = employees.filter((e) => e.campus_id != null);
    if (eligibleEmployees.length === 0) {
      throw new BadRequestException(
        `Failed to create any calendar override (${result.failed} failed, ${result.skipped} skipped).`,
      );
    }

    const eligibleIds = eligibleEmployees.map((e) => e.id);

    // One query for all existing employee-scoped rows in this batch.
    const existingRows = await this.prisma.academic_calendar_days.findMany({
      where: {
        applies_to: 'STAFF',
        employee_id: { in: eligibleIds },
        date: { in: dateObjs },
        class_id: null,
        section_id: null,
        department_id: null,
        staff_category_id: null,
      },
      select: {
        employee_id: true,
        date: true,
        day_type: true,
        description: true,
        employee: { select: { full_name: true } },
      },
    });
    const existingKeyToRow = new Map<string, typeof existingRows[number]>(
      existingRows.map((r) => [`${r.employee_id}:${this.dateKeyFromRow(r)}`, r]),
    );
    const existingKeys = new Set(
      existingRows.map((r) => `${r.employee_id}:${this.dateKeyFromRow(r)}`),
    );

    type RowInput = {
      campus_id: number;
      date: Date;
      day_type: string;
      description: string | null;
      applies_to: string;
      employee_id: number;
      class_id: null;
      section_id: null;
      department_id: null;
      staff_category_id: null;
      created_by: string | null;
    };

    const toCreate: RowInput[] = [];
    const syncPairs = new Map<string, { campusId: number; date: string }>();
    const expectedKeys = new Set<string>();

    for (const employee of eligibleEmployees) {
      for (let i = 0; i < uniqueDates.length; i++) {
        const date = uniqueDates[i];
        const key = `${employee.id}:${date}`;
        if (existingKeys.has(key)) {
          result.skipped++;

          const existing = existingKeyToRow.get(key);
          result.skipped_details.push({
            employee_id: employee.id,
            employee_name: existing?.employee?.full_name ?? null,
            date,
            reason: existing?.day_type === dto.day_type ? 'already exists' : 'already exists with different day_type',
            existing_day_type: existing?.day_type ?? null,
            existing_description: existing?.description ?? null,
          });
          continue;
        }
        toCreate.push({
          campus_id: employee.campus_id!,
          date: dateObjs[i],
          day_type: dto.day_type,
          description: dto.description || null,
          applies_to: 'STAFF',
          employee_id: employee.id,
          class_id: null,
          section_id: null,
          department_id: null,
          staff_category_id: null,
          created_by: createdBy ?? null,
        });
        syncPairs.set(`${employee.campus_id}:${date}`, { campusId: employee.campus_id!, date });
        expectedKeys.add(key);
      }
    }

    const CHUNK = 500;
    for (let i = 0; i < toCreate.length; i += CHUNK) {
      const chunk = toCreate.slice(i, i + CHUNK);
      const inserted = await this.prisma.academic_calendar_days.createMany({
        data: chunk,
        skipDuplicates: true,
      });
      result.created += inserted.count;
      // Race: another request may have inserted between our prefetch and createMany.
      result.skipped += chunk.length - inserted.count;

      // Staff notices are fire-and-forget so they don't block the HTTP response.
      for (const row of chunk) {
        void this.staffNotificationService
          .notifyForCalendarChange(
            {
              campus_id: row.campus_id,
              date: row.date,
              applies_to: 'STAFF',
              day_type: row.day_type,
              description: row.description,
              department_id: null,
              staff_category_id: null,
              employee_id: row.employee_id,
            },
            'CREATED',
          )
          .catch((err) => console.error('[Calendar] Staff notice (bulk created) failed:', err?.message));
      }
    }

    // Saturday HOLIDAY + mandatory Saturday schedule → override has no effect.
    if (dto.day_type === 'HOLIDAY' && toCreate.length > 0) {
      const saturdayDateObjs = dateObjs.filter((d) => isSaturdayDate(d));
      if (saturdayDateObjs.length > 0) {
        const createdKeys = new Set(toCreate.map((r) => `${r.employee_id}:${this.dateKeyFromRow(r)}`));
        const mandatory = await this.prisma.teacher_saturday_schedules.findMany({
          where: {
            employee_id: { in: eligibleIds },
            date: { in: saturdayDateObjs },
          },
          select: { employee_id: true, date: true },
        });
        const conflictMsg =
          'This employee has a mandatory Saturday schedule for this date, which takes priority — this holiday will have no effect unless the mandatory Saturday is removed first.';
        for (const row of mandatory) {
          const dateKey = this.dateKeyFromRow(row);
          // Only warn for rows we attempted to create (not pre-existing skips).
          if (!createdKeys.has(`${row.employee_id}:${dateKey}`)) continue;
          result.conflicts.push({
            employee_id: row.employee_id,
            date: dateKey,
            message: conflictMsg,
          });
          void this.staffNotificationService
            .notifySaturdayConflict(row.employee_id, row.date)
            .catch((err) => console.error('[Calendar] Staff conflict notice failed:', err?.message));
        }
      }
    }

    // Attendance re-sync rescans the whole campus roster — kick it off in the
    // background (deduped per campus×date) so Apply returns immediately.
    for (const { campusId, date } of syncPairs.values()) {
      void this.holidaySync
        .syncAfterCalendarChange(campusId, date)
        .catch((err) =>
          console.error(
            `[Calendar] Background attendance sync failed for campus ${campusId} on ${date}:`,
            (err as Error)?.message,
          ),
        );
    }

    // Build applied/skipped detailed lists by querying the final state for
    // the expected employee/date pairs we attempted to create.
    // This lets us capture "race skipped" pairs (inserted.count < chunk.length)
    // with a deterministic per-pair outcome.
    if (expectedKeys.size > 0) {
      const expectedEmployeeIds = [...new Set([...expectedKeys].map((k) => Number(k.split(':')[0])))] as number[];
      const expectedDates = [...new Set([...expectedKeys].map((k) => k.split(':')[1]))] as string[];
      const expectedDateObjs = expectedDates.map((d) => parseCalendarDateKey(d));

      const finalRows = await this.prisma.academic_calendar_days.findMany({
        where: {
          applies_to: 'STAFF',
          employee_id: { in: expectedEmployeeIds },
          date: { in: expectedDateObjs },
          class_id: null,
          section_id: null,
          department_id: null,
          staff_category_id: null,
        },
        select: {
          employee_id: true,
          date: true,
          day_type: true,
          description: true,
          employee: { select: { full_name: true } },
        },
      });

      const finalKeyToRow = new Map<string, typeof finalRows[number]>();
      for (const r of finalRows) {
        finalKeyToRow.set(`${r.employee_id}:${this.dateKeyFromRow(r)}`, r);
      }

      for (const key of expectedKeys) {
        const row = finalKeyToRow.get(key);
        if (row && row.day_type === dto.day_type && row.employee_id != null) {
          result.applied.push({
            employee_id: row.employee_id,
            employee_name: row.employee?.full_name ?? null,
            date: this.dateKeyFromRow(row),
            day_type: row.day_type as 'HOLIDAY' | 'WORKDAY',
            description: row.description,
          });
        } else if (row) {
          // Row exists but isn't what we requested (should be rare unless a parallel request wrote first).
          const [employeeIdStr, dateStr] = key.split(':');
          result.skipped_details.push({
            employee_id: Number(employeeIdStr),
            employee_name: row.employee?.full_name ?? null,
            date: dateStr,
            reason: 'already exists with different day_type (race)',
            existing_day_type: row.day_type,
            existing_description: row.description,
          });
        } else {
          // Not found after createMany attempt (race / transient failure).
          const [employeeIdStr, dateStr] = key.split(':');
          result.skipped_details.push({
            employee_id: Number(employeeIdStr),
            employee_name: null,
            date: dateStr,
            reason: 'not created (race)',
            existing_day_type: null,
            existing_description: null,
          });
        }
      }
    }

    if (result.created > 0) {
      void this.auditLogs.log({
        entity_type: 'ACADEMIC_CALENDAR_DAY',
        entity_id: 'bulk-employees',
        action: 'CREATED',
        changed_by: changedBy ?? createdBy ?? 'system',
        note: `Bulk employee ${dto.day_type}: ${result.created} created, ${result.skipped} skipped across ${eligibleEmployees.length} employee(s) × ${uniqueDates.length} date(s).${dto.description ? ` ${dto.description}` : ''}`,
      });
    }

    if (result.created === 0 && result.failed > 0) {
      throw new BadRequestException(
        `Failed to create any calendar override (${result.failed} failed, ${result.skipped} skipped).`,
      );
    }

    return result;
  }

  async update(id: number, dto: Partial<CreateCalendarDayDto>, changedBy: string) {
    const existing = await this.findOne(id);
    const merged: CreateCalendarDayDto = {
      campus_id: dto.campus_id ?? existing.campus_id,
      date: dto.date ?? existing.date.toISOString().slice(0, 10),
      day_type: dto.day_type ?? existing.day_type,
      description: dto.description ?? existing.description ?? undefined,
      applies_to: dto.applies_to ?? existing.applies_to,
      class_id: dto.class_id !== undefined ? dto.class_id : existing.class_id ?? undefined,
      section_id: dto.section_id !== undefined ? dto.section_id : existing.section_id ?? undefined,
      department_id:
        dto.department_id !== undefined ? dto.department_id : existing.department_id ?? undefined,
      employee_id: dto.employee_id !== undefined ? dto.employee_id : existing.employee_id ?? undefined,
      staff_category_id:
        dto.staff_category_id !== undefined ? dto.staff_category_id : existing.staff_category_id ?? undefined,
    };
    this.validateScope(merged);
    this.validateStudentDayType(merged);

    const duplicate = await this.prisma.academic_calendar_days.findFirst({
      where: { ...this.scopeWhere(merged), NOT: { id } },
    });
    if (duplicate) {
      throw new BadRequestException('A calendar entry with the same scope already exists for this date');
    }

    const day = await this.prisma.academic_calendar_days.update({
      where: { id },
      data: {
        campus_id: dto.campus_id,
        date: dto.date ? new Date(dto.date) : undefined,
        day_type: dto.day_type,
        description: dto.description,
        applies_to: dto.applies_to,
        class_id: dto.class_id !== undefined ? dto.class_id : undefined,
        section_id: dto.section_id !== undefined ? dto.section_id : undefined,
        department_id: dto.department_id !== undefined ? dto.department_id : undefined,
        staff_category_id: dto.staff_category_id !== undefined ? dto.staff_category_id : undefined,
        employee_id: dto.employee_id !== undefined ? dto.employee_id : undefined,
      },
      include: {
        classes: { select: { id: true, description: true, class_code: true } },
        sections: { select: { id: true, description: true } },
        departments: { select: { id: true, name: true } },
        staff_categories: { select: { id: true, code: true, name: true, department_id: true } },
        employee: { select: { id: true, full_name: true, employee_code: true } },
      },
    });

    const syncResult = await this.holidaySync.syncAfterCalendarChange(day.campus_id, merged.date);
    const syncWarning =
      syncResult === null
        ? 'Calendar entry updated, but the attendance re-sync failed — use "Apply holiday attendance manually" to retry.'
        : null;
    const conflictWarning = await this.checkSaturdayConflict(day);

    let notificationReport: CalendarNotificationReport | null = null;
    let notificationWarning: string | null = null;
    if (day.applies_to === 'STUDENT') {
      try {
        if (day.day_type === 'HOLIDAY') {
          notificationReport = await this.notificationService.notifyFamiliesForCalendarDay(day);
        } else if (day.day_type === 'WORKDAY' && isWeekendDate(day.date)) {
          notificationReport = await this.notificationService.notifySchoolOpenForCalendarDay(day);
        }
        notificationWarning = formatNotificationReport(notificationReport);
      } catch (err: any) {
        console.error('[Calendar] Student notify (updated) failed:', err?.message);
        notificationReport = {
          attempted: 0,
          notified: 0,
          already_notified: 0,
          skipped_no_family: 0,
          failed: 1,
          failures: [{ student_cc: 0, reason: err?.message || 'Notification batch failed' }],
        };
        notificationWarning =
          'Calendar entry updated, but sending family notifications failed — check notification templates / FCM.';
      }
      if (notificationReport) {
        await this.persistNotificationReport({
          calendarDayId: day.id,
          campusId: day.campus_id,
          date: day.date,
          dayType: day.day_type,
          alertType: day.day_type === 'HOLIDAY' ? 'HOLIDAY' : 'SCHOOL_OPEN',
          description: day.description,
          report: notificationReport,
          summary: notificationWarning,
          createdBy: changedBy ?? null,
        });
      }
    } else if (day.applies_to === 'STAFF') {
      const dateChanged = this.dateKeyFromRow(day) !== this.dateKeyFromRow(existing);
      const onNotifyError = (err: any) => console.error('[Calendar] Staff notice (updated) failed:', err?.message);
      if (dateChanged) {
        // The old date is no longer covered by this entry — tell the same
        // audience it moved, then notify for the new date as a fresh change.
        void this.staffNotificationService
          .notifyForCalendarChange(existing, 'REMOVED', existing.day_type)
          .catch(onNotifyError);
        void this.staffNotificationService.notifyForCalendarChange(day, 'CREATED').catch(onNotifyError);
      } else {
        void this.staffNotificationService
          .notifyForCalendarChange(day, 'UPDATED', existing.day_type)
          .catch(onNotifyError);
      }
      if (conflictWarning && day.employee_id != null) {
        void this.staffNotificationService
          .notifySaturdayConflict(day.employee_id, day.date)
          .catch((err) => console.error('[Calendar] Staff conflict notice failed:', err?.message));
      }
    }

    const changes: string[] = [];
    if (dto.day_type !== undefined && dto.day_type !== existing.day_type) {
      changes.push(`Day Type: ${existing.day_type} → ${dto.day_type}`);
    }
    if (dto.date !== undefined) {
      const newDate = new Date(dto.date).toISOString().slice(0, 10);
      const oldDate = this.dateKeyFromRow(existing);
      if (newDate !== oldDate) changes.push(`Date: ${oldDate} → ${newDate}`);
    }
    if (dto.description !== undefined && dto.description !== existing.description) {
      changes.push(`Description: ${existing.description ?? '—'} → ${dto.description ?? '—'}`);
    }
    if (dto.applies_to !== undefined && dto.applies_to !== existing.applies_to) {
      changes.push(`Applies To: ${existing.applies_to} → ${dto.applies_to}`);
    }
    void this.auditLogs.log({
      entity_type: 'ACADEMIC_CALENDAR_DAY',
      entity_id: String(id),
      action: 'UPDATED',
      changed_by: changedBy,
      note: changes.length > 0 ? changes.join('; ') : 'No field changes detected.',
    });

    return {
      ...day,
      sync_warning: syncWarning,
      conflict_warning: conflictWarning,
      notification_report: notificationReport,
      notification_warning: notificationWarning,
    };
  }

  async remove(id: number, changedBy: string) {
    const existing = await this.findOne(id);
    const campusId = existing.campus_id;
    const dateKey = this.dateKeyFromRow(existing);

    const deleted = await this.prisma.academic_calendar_days.delete({
      where: { id },
    });

    const syncResult = await this.holidaySync.syncAfterCalendarChange(campusId, dateKey);
    const syncWarning =
      syncResult === null
        ? 'Calendar entry deleted, but the attendance re-sync failed — use "Apply holiday attendance manually" to retry.'
        : null;

    if (existing.applies_to === 'STAFF') {
      void this.staffNotificationService
        .notifyForCalendarChange(existing, 'REMOVED', existing.day_type)
        .catch((err) => console.error('[Calendar] Staff notice (removed) failed:', err?.message));
    }

    void this.auditLogs.log({
      entity_type: 'ACADEMIC_CALENDAR_DAY',
      entity_id: String(id),
      action: 'DELETED',
      changed_by: changedBy,
      note: `Deleted ${existing.day_type} on ${dateKey} for ${existing.applies_to}, campus #${campusId}.`,
    });

    return { ...deleted, sync_warning: syncWarning };
  }

  private async persistNotificationReport(params: {
    calendarDayId: number;
    campusId: number;
    date: Date;
    dayType: string;
    alertType: string;
    description: string | null;
    report: CalendarNotificationReport;
    summary: string | null;
    createdBy: string | null;
  }) {
    try {
      await this.prisma.calendar_notification_reports.create({
        data: {
          calendar_day_id: params.calendarDayId,
          campus_id: params.campusId,
          date: params.date,
          day_type: params.dayType,
          alert_type: params.alertType,
          description: params.description,
          attempted: params.report.attempted,
          notified: params.report.notified,
          already_notified: params.report.already_notified,
          skipped_no_family: params.report.skipped_no_family,
          failed: params.report.failed,
          failures: params.report.failures.length > 0 ? (params.report.failures as any) : undefined,
          summary: params.summary,
          created_by: params.createdBy,
        },
      });
    } catch (err: any) {
      console.error('[Calendar] Failed to persist notification report:', err?.message);
    }
  }

  /**
   * Saved delivery snapshots for a campus, plus reconstructed counts from
   * calendar_notifications for older holidays that predate report storage.
   */
  async listNotificationReports(campusId: number, limit = 50) {
    if (!campusId || Number.isNaN(campusId)) {
      throw new BadRequestException('campusId is required');
    }
    const take = Math.min(Math.max(limit, 1), 100);

    const saved = await this.prisma.calendar_notification_reports.findMany({
      where: { campus_id: campusId },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take,
    });

    const savedKeys = new Set(
      saved.map((r) => `${r.date.toISOString().slice(0, 10)}:${r.alert_type}`),
    );

    // Reconstruct older delivery counts from in-app notification rows when no snapshot exists.
    const legacyRows = await this.prisma.calendar_notifications.findMany({
      where: {
        alert_type: { in: ['HOLIDAY', 'SCHOOL_OPEN'] },
        students: { campus_id: campusId },
      },
      select: { date: true, alert_type: true, created_at: true },
    });

    const legacyMap = new Map<
      string,
      { date: Date; alert_type: string; count: number; firstAt: Date | null }
    >();
    for (const row of legacyRows) {
      const key = `${row.date.toISOString().slice(0, 10)}:${row.alert_type}`;
      if (savedKeys.has(key)) continue;
      const existing = legacyMap.get(key);
      if (!existing) {
        legacyMap.set(key, {
          date: row.date,
          alert_type: row.alert_type,
          count: 1,
          firstAt: row.created_at,
        });
      } else {
        existing.count += 1;
        if (row.created_at && (!existing.firstAt || row.created_at < existing.firstAt)) {
          existing.firstAt = row.created_at;
        }
      }
    }

    const legacy = Array.from(legacyMap.values()).map((g) => ({
      id: null as number | null,
      calendar_day_id: null as number | null,
      campus_id: campusId,
      date: g.date,
      day_type: g.alert_type === 'SCHOOL_OPEN' ? 'WORKDAY' : 'HOLIDAY',
      alert_type: g.alert_type,
      description: null as string | null,
      attempted: g.count,
      notified: g.count,
      already_notified: 0,
      skipped_no_family: 0,
      failed: 0,
      failures: [] as CalendarNotificationReport['failures'],
      summary: `Notifications: ${g.count} student(s) covered (historical estimate from delivery log)`,
      created_by: null as string | null,
      created_at: g.firstAt,
      source: 'reconstructed' as const,
    }));

    const mappedSaved = saved.map((r) => ({
      id: r.id,
      calendar_day_id: r.calendar_day_id,
      campus_id: r.campus_id,
      date: r.date,
      day_type: r.day_type,
      alert_type: r.alert_type,
      description: r.description,
      attempted: r.attempted,
      notified: r.notified,
      already_notified: r.already_notified,
      skipped_no_family: r.skipped_no_family,
      failed: r.failed,
      failures: (Array.isArray(r.failures) ? r.failures : []) as CalendarNotificationReport['failures'],
      summary: r.summary,
      created_by: r.created_by,
      created_at: r.created_at,
      source: 'saved' as const,
    }));

    return [...mappedSaved, ...legacy]
      .sort((a, b) => {
        const at = a.created_at ? new Date(a.created_at).getTime() : 0;
        const bt = b.created_at ? new Date(b.created_at).getTime() : 0;
        if (bt !== at) return bt - at;
        const ad = new Date(a.date).getTime();
        const bd = new Date(b.date).getTime();
        return bd - ad;
      })
      .slice(0, take);
  }
}
