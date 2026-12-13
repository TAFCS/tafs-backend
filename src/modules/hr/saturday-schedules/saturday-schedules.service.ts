import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma, StaffRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { FcmService } from '../../../common/fcm/fcm.service';
import { EmployeeNoticeBoardService } from '../../employee-notice-board/employee-notice-board.service';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { auditActorLabel } from '../../../common/utils/audit-actor.util';
import { ScopeService } from '../../../common/scope/scope.service';
import {
  CreateSaturdayScheduleDto,
  ListSaturdaySchedulesQueryDto,
} from './dto/saturday-schedules.dto';
import {
  SATURDAY_CLASH_FALLBACK,
  isTemplateDisabled,
  renderNotification,
  resolveTemplate,
} from '../../../utils/notification-templates.util';
import { actionsCover } from '../../access/tiles.manifest';
import {
  computePayrollWindow,
  currentPayrollPeriodLabel,
} from '../payroll/payroll-period.util';
import { peerGroupKey, suggestSaturdays } from './saturday-suggestions.util';
import { HolidayAttendanceSyncService } from '../calendar/holiday-attendance-sync.service';

const PEER_SELECT = {
  id: true,
  full_name: true,
  employee_code: true,
  campus_id: true,
  segment_id: true,
  department_id: true,
  staff_category_id: true,
  join_date: true,
  date_of_leaving: true,
  // TAFSD-725: 6-day staff work Saturdays by schedule, not by marks.
  days_per_week: true,
  check_in_source: true,
  employee_work_schedules: { select: { day_of_week: true, is_working: true } },
  campuses: { select: { campus_name: true } },
  segments: { select: { name: true } },
} satisfies Prisma.employee_profilesSelect;

// Max mandatory Saturdays that can be assigned to one employee in one payroll
// month. Employees already at this count are skipped (and reported back in
// skipped_cap) rather than failing the whole batch.
const MONTHLY_SATURDAY_CAP = 5;

const scheduleInclude = {
  employee_profiles: {
    select: {
      id: true,
      full_name: true,
      campus_id: true,
      user_id: true,
      // The profile segment — the page groups and filters by it first, with
      // class-assignment segments on top (TAFSD-273).
      segment_id: true,
      segments: { select: { id: true, code: true, name: true, display_order: true } },
      employee_class_section_assignments: {
        select: {
          section_id: true,
          class_id: true,
          sections: { select: { description: true } },
          classes: {
            select: {
              description: true,
              class_code: true,
              segment_id: true,
              segments: {
                select: {
                  id: true,
                  code: true,
                  name: true,
                  display_order: true,
                },
              },
            },
          },
        },
      },
    },
  },
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.teacher_saturday_schedulesInclude;

@Injectable()
export class SaturdaySchedulesService {
  private readonly logger = new Logger(SaturdaySchedulesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly noticeBoard: EmployeeNoticeBoardService,
    private readonly fcmService: FcmService,
    private readonly auditLogs: AuditLogsService,
    private readonly scope: ScopeService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /**
   * TAFSD-463: assigning or removing a Saturday that has already happened
   * changes whether that day was a working day, so its attendance is synced
   * at once — punches turned into a Present/Late row, or the day marked off
   * — instead of waiting for someone to run Recompute Status. Today and
   * future Saturdays are left to the normal punch and daily-sync paths.
   *
   * The sync service is looked up at call time: HrModule imports this
   * module, so injecting it would be a module cycle.
   */
  private async resyncPastSaturdays(
    rows: { employee_id: number; campus_id: number | null; date: Date }[],
  ): Promise<void> {
    const now = new Date();
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const groups = new Map<string, { campusId: number; date: Date; employeeIds: number[] }>();
    for (const row of rows) {
      if (row.campus_id == null || row.date.getTime() > todayUtc) continue;
      const key = `${row.campus_id}:${this.dateKey(row.date)}`;
      const group = groups.get(key) ?? { campusId: row.campus_id, date: row.date, employeeIds: [] };
      group.employeeIds.push(row.employee_id);
      groups.set(key, group);
    }
    if (groups.size === 0) return;

    let sync: HolidayAttendanceSyncService;
    try {
      sync = this.moduleRef.get(HolidayAttendanceSyncService, { strict: false });
    } catch {
      this.logger.warn('Attendance sync unavailable — past Saturdays not re-synced');
      return;
    }
    for (const group of groups.values()) {
      try {
        await sync.syncCampusForDate(group.campusId, group.date, {
          skipStudents: true,
          employeeWhere: { id: { in: group.employeeIds } },
        });
      } catch (err) {
        this.logger.error(
          `Attendance re-sync failed for campus ${group.campusId} on ${this.dateKey(group.date)}: ${(err as Error).message}`,
        );
      }
    }
  }

  async create(dto: CreateSaturdayScheduleDto, user: IJwtStaffPayload) {
    this.assertCanManage(user);

    const rawDates = dto.dates.map((d) => this.parseDate(d));
    for (const date of rawDates) {
      if (date.getUTCDay() !== 6) {
        throw new BadRequestException('Only Saturdays can be scheduled');
      }
    }
    const uniqueDates = [
      ...new Map(rawDates.map((d) => [this.dateKey(d), d])).values(),
    ];

    // Keyed by payroll cycle (26th of previous month – 25th), e.g. 26 Sep
    // falls in the '2026-10' cycle — the same window payroll deducts over.
    const monthRanges = new Map<string, { start: Date; end: Date }>();
    for (const d of uniqueDates) {
      const key = currentPayrollPeriodLabel(d);
      if (!monthRanges.has(key)) {
        const [y, m] = key.split('-').map(Number);
        const { periodStart, periodEnd } = computePayrollWindow(y, m);
        monthRanges.set(key, { start: periodStart, end: periodEnd });
      }
    }
    const overallStart = new Date(
      Math.min(...[...monthRanges.values()].map((r) => r.start.getTime())),
    );
    const overallEnd = new Date(
      Math.max(...[...monthRanges.values()].map((r) => r.end.getTime())),
    );

    const employees = await this.prisma.employee_profiles.findMany({
      where: { id: { in: dto.employeeIds } },
      select: {
        id: true,
        full_name: true,
        campus_id: true,
        segment_id: true,
        department_id: true,
        staff_category_id: true,
        user_id: true,
      },
    });

    if (employees.length !== dto.employeeIds.length) {
      throw new BadRequestException('One or more employee IDs were not found');
    }

    for (const employee of employees) {
      this.assertCampusAccess(user, employee.campus_id);
      // Covers segment/department/category, which the legacy campus-only check never did.
      this.scope.assertEmployee(user, employee);
    }

    const existingRows = await this.prisma.teacher_saturday_schedules.findMany({
      where: {
        employee_id: { in: dto.employeeIds },
        date: { gte: overallStart, lte: overallEnd },
      },
      select: { employee_id: true, date: true },
    });

    // Running per-employee-per-month counts (seeded from the DB, incremented as
    // rows are created below) and a set of dates each employee is already on —
    // both scoped by month so a request spanning two payroll months enforces the
    // monthly cap independently per month rather than across the whole batch.
    const monthCountMap = new Map<string, number>();
    const alreadyScheduled = new Set<string>();
    for (const row of existingRows) {
      const monthKey = currentPayrollPeriodLabel(row.date);
      const countKey = `${row.employee_id}:${monthKey}`;
      monthCountMap.set(countKey, (monthCountMap.get(countKey) ?? 0) + 1);
      alreadyScheduled.add(`${row.employee_id}:${this.dateKey(row.date)}`);
    }

    // An employee over the monthly cap for a given month is skipped for that
    // month's dates, not fatal to the whole batch — everything else still goes through.
    const cappedEmployeeIds = new Set<number>();
    const skippedCap: { employee_id: number; full_name: string | null }[] = [];
    const created: Prisma.teacher_saturday_schedulesGetPayload<{
      include: typeof scheduleInclude;
    }>[] = [];

    for (const date of uniqueDates) {
      const monthKey = currentPayrollPeriodLabel(date);
      const dateKey = this.dateKey(date);

      for (const employee of employees) {
        const scheduledKey = `${employee.id}:${dateKey}`;
        if (alreadyScheduled.has(scheduledKey)) continue;

        const countKey = `${employee.id}:${monthKey}`;
        const count = monthCountMap.get(countKey) ?? 0;
        if (count >= MONTHLY_SATURDAY_CAP) {
          cappedEmployeeIds.add(employee.id);
          skippedCap.push({
            employee_id: employee.id,
            full_name: employee.full_name,
          });
          continue;
        }

        try {
          const row = await this.prisma.teacher_saturday_schedules.create({
            data: {
              employee_id: employee.id,
              date,
              marked_by: user.sub,
            },
            include: scheduleInclude,
          });
          created.push(row);
          monthCountMap.set(countKey, count + 1);
          alreadyScheduled.add(scheduledKey);
        } catch (err) {
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2002'
          ) {
            continue;
          }
          throw err;
        }
      }
    }

    await this.resyncPastSaturdays(
      created.map((row) => ({
        employee_id: row.employee_id,
        campus_id: row.employee_profiles.campus_id,
        date: row.date,
      })),
    );

    // A mandatory Saturday always overrides an employee-scoped STAFF HOLIDAY
    // calendar entry for the same date (see CalendarDayResolverService) — flag
    // it so the admin knows the holiday will be ignored for that employee now,
    // instead of that happening silently.
    const holidayConflicts: {
      employee_id: number;
      full_name: string | null;
    }[] = [];
    const conflictDatesByEmployee = new Map<number, Date[]>();
    if (created.length > 0) {
      const conflictRows = await this.prisma.academic_calendar_days.findMany({
        where: {
          applies_to: 'STAFF',
          day_type: 'HOLIDAY',
          OR: created.map((r) => ({
            employee_id: r.employee_id,
            date: r.date,
          })),
        },
        select: { employee_id: true, date: true },
      });
      const conflictKeySet = new Set(
        conflictRows.map((r) => `${r.employee_id}:${this.dateKey(r.date)}`),
      );
      for (const row of created) {
        if (
          conflictKeySet.has(`${row.employee_id}:${this.dateKey(row.date)}`)
        ) {
          const bucket = conflictDatesByEmployee.get(row.employee_id) ?? [];
          bucket.push(row.date);
          conflictDatesByEmployee.set(row.employee_id, bucket);
        }
      }
      for (const employeeId of conflictDatesByEmployee.keys()) {
        const row = created.find((r) => r.employee_id === employeeId);
        holidayConflicts.push({
          employee_id: employeeId,
          full_name: row?.employee_profiles.full_name ?? null,
        });
      }
    }

    for (const [monthKey, range] of monthRanges) {
      const createdInMonth = created.filter(
        (row) => currentPayrollPeriodLabel(row.date) === monthKey,
      );
      if (createdInMonth.length === 0) continue;

      const monthLabel = this.formatMonthLabel(range.end);
      const affectedCampusIds = new Set<number>();
      for (const row of createdInMonth) {
        if (row.employee_profiles.campus_id != null)
          affectedCampusIds.add(row.employee_profiles.campus_id);
      }

      // TAFSD-514: text from the Notification Templates page; off = no broadcast.
      const broadcast = affectedCampusIds.size
        ? await renderNotification(
            this.prisma,
            'notif_staff_saturday_broadcast',
            {
              title: 'Mandatory Saturday Attendance — {month}',
              body: 'Saturday attendance schedules for {month} have been updated. Please check your assigned dates in the employee app.',
            },
            { month: monthLabel },
          )
        : null;
      for (const campusId of broadcast ? affectedCampusIds : []) {
        void this.noticeBoard
          .createPost(
            {
              title: broadcast!.title,
              body: broadcast!.body,
              target_roles: [StaffRole.TEACHER],
              campus_ids: [campusId],
            },
            user,
          )
          .catch((err) =>
            console.error(
              '[SaturdaySchedules] Notice board post failed:',
              err?.message,
            ),
          );
      }

      const employeeIdsInMonth = [
        ...new Set(createdInMonth.map((row) => row.employee_id)),
      ];
      void this.notifyEmployeesMonthlySummary(
        employeeIdsInMonth,
        range.start,
        range.end,
        range.end,
      ).catch((err) =>
        console.error(
          '[SaturdaySchedules] Monthly summary notice failed:',
          err?.message,
        ),
      );
    }

    if (holidayConflicts.length > 0) {
      const createdById = new Map(created.map((row) => [row.employee_id, row]));
      for (const conflict of holidayConflicts) {
        const userId = createdById.get(conflict.employee_id)?.employee_profiles
          .user_id;
        if (!userId) continue;
        const conflictDates =
          conflictDatesByEmployee.get(conflict.employee_id) ?? [];
        const conflictDateLabel = this.formatSaturdayList(conflictDates);
        void this.noticeBoard
          .createTemplatedScheduleNotice(
            conflict.employee_id,
            userId,
            'notif_staff_saturday_clash',
            SATURDAY_CLASH_FALLBACK,
            { dates: conflictDateLabel },
          )
          .catch((err) =>
            console.error(
              '[SaturdaySchedules] Conflict notice failed:',
              err?.message,
            ),
          );
      }
    }

    if (created.length > 0) {
      const createdByDate = new Map<string, typeof created>();
      for (const row of created) {
        const key = this.dateKey(row.date);
        const bucket = createdByDate.get(key) ?? [];
        bucket.push(row);
        createdByDate.set(key, bucket);
      }
      for (const [dateKey, rows] of createdByDate) {
        const employeeNames = rows
          .map(
            (row) =>
              row.employee_profiles.full_name ??
              `Employee #${row.employee_profiles.id}`,
          )
          .join(', ');
        void this.auditLogs.log({
          entity_type: 'SATURDAY_SCHEDULE',
          entity_id: dateKey,
          action: 'CREATED',
          changed_by: auditActorLabel(user),
          note: `Assigned mandatory Saturday ${dateKey} to ${rows.length} employee(s): ${employeeNames}.`,
        });
      }
    }

    // De-dupe skipped_cap entries — an employee capped out mid-batch across
    // multiple dates would otherwise appear once per date they were skipped for.
    const dedupedSkippedCap = [
      ...new Map(skippedCap.map((s) => [s.employee_id, s])).values(),
    ];

    return {
      created,
      skipped_cap: dedupedSkippedCap,
      holiday_conflicts: holidayConflicts,
    };
  }

  async list(query: ListSaturdaySchedulesQueryDto, user: IJwtStaffPayload) {
    this.assertCanManage(user, 'view');

    const [year, month] = query.month.split('-').map((v) => parseInt(v, 10));
    if (!year || !month || month < 1 || month > 12) {
      throw new BadRequestException('month must be YYYY-MM');
    }

    // `month` names a payroll cycle: 26th of the previous month – 25th.
    const { periodStart: monthStart, periodEnd: monthEnd } =
      computePayrollWindow(year, month);

    const campusIds = this.scope.campusIdsFor(user, query.campusId);

    // campus_id is pulled out and intersected, not spread, so it never
    // silently overwrites (or gets overwritten by) the legacy campusIds
    // filter below. See the scope-sweep handoff.
    const { campus_id: universalCampusFilter, ...restUniversalScope } =
      this.scope.whereForEmployees(user);
    const universalCampusIds = universalCampusFilter?.in;
    const effectiveCampusIds = universalCampusIds
      ? campusIds?.length
        ? campusIds.filter((id) => universalCampusIds.includes(id))
        : universalCampusIds
      : campusIds;

    const employeeFilter: Prisma.employee_profilesWhereInput = { ...restUniversalScope };
    if (effectiveCampusIds !== undefined) employeeFilter.campus_id = { in: effectiveCampusIds };
    if (query.sectionId != null) {
      employeeFilter.employee_class_section_assignments = {
        some: { section_id: query.sectionId },
      };
    }

    const where: Prisma.teacher_saturday_schedulesWhereInput = {
      date: { gte: monthStart, lte: monthEnd },
      ...(query.employeeId != null ? { employee_id: query.employeeId } : {}),
      ...(Object.keys(employeeFilter).length > 0
        ? { employee_profiles: employeeFilter }
        : {}),
    };

    return this.prisma.teacher_saturday_schedules.findMany({
      where,
      include: scheduleInclude,
      orderBy: [{ employee_profiles: { full_name: 'asc' } }, { date: 'asc' }],
    });
  }

  async remove(id: number, user: IJwtStaffPayload) {
    this.assertCanManage(user);

    const existing = await this.prisma.teacher_saturday_schedules.findUnique({
      where: { id },
      include: {
        employee_profiles: {
          select: {
            campus_id: true,
            segment_id: true,
            department_id: true,
            staff_category_id: true,
            full_name: true,
            user_id: true,
          },
        },
      },
    });
    if (!existing) throw new NotFoundException('Saturday schedule not found');

    this.assertCampusAccess(user, existing.employee_profiles.campus_id);
    // Covers segment/department/category, which the legacy campus-only check never did.
    this.scope.assertEmployee(user, existing.employee_profiles);
    await this.prisma.teacher_saturday_schedules.delete({ where: { id } });
    await this.resyncPastSaturdays([
      { employee_id: existing.employee_id, campus_id: existing.employee_profiles.campus_id, date: existing.date },
    ]);

    void this.auditLogs.log({
      entity_type: 'SATURDAY_SCHEDULE',
      entity_id: String(id),
      action: 'DELETED',
      changed_by: auditActorLabel(user),
      note: `Removed Saturday schedule for ${existing.employee_profiles.full_name ?? `employee #${existing.employee_id}`} on ${this.dateKey(existing.date)}.`,
    });

    if (existing.employee_profiles.user_id) {
      void this.noticeBoard
        .createTemplatedScheduleNotice(
          existing.employee_id,
          existing.employee_profiles.user_id,
          'notif_staff_saturday_removed',
          {
            title: 'Saturday Attendance Cancelled',
            body: "You're no longer required to attend on {date} — this Saturday has been removed from your schedule.",
          },
          { date: this.formatSaturdayList([existing.date]) },
        )
        .catch((err) =>
          console.error(
            '[SaturdaySchedules] Removal notice failed:',
            err?.message,
          ),
        );
    }

    return { id };
  }

  /**
   * TAFSD-445: the Saturdays this cycle and next that most of this employee's
   * campus + segment peers are marked for, from their joining date, which they
   * are not marked for yet. Shown on the employee so HR can add them in one
   * click after a mid-cycle join, a rejoin or a move.
   */
  async suggestionsFor(employeeId: number, user: IJwtStaffPayload) {
    this.assertCanManage(user, 'view');
    const employee = await this.prisma.employee_profiles.findUnique({ where: { id: employeeId }, select: PEER_SELECT });
    if (!employee) throw new NotFoundException('Employee not found');
    this.assertCampusAccess(user, employee.campus_id);
    this.scope.assertEmployee(user, employee);

    const { start, end } = this.suggestionWindow();
    const key = peerGroupKey(employee);
    if (!key) return { employee_id: employeeId, dates: [] as string[], group: null };
    const peers = await this.prisma.employee_profiles.findMany({
      where: {
        employment_status: 'ACTIVE',
        campus_id: employee.campus_id,
        ...(employee.segment_id != null
          ? { segment_id: employee.segment_id }
          : { segment_id: null, department_id: employee.department_id }),
      },
      select: PEER_SELECT,
    });
    const everyone = peers.some((p) => p.id === employee.id) ? peers : [...peers, employee];
    const marks = await this.prisma.teacher_saturday_schedules.findMany({
      where: { employee_id: { in: everyone.map((p) => p.id) }, date: { gte: start, lte: end } },
      select: { employee_id: true, date: true },
    });
    return {
      employee_id: employeeId,
      dates: suggestSaturdays(everyone, marks).get(employee.id) ?? [],
      group: {
        campus: employee.campuses?.campus_name ?? null,
        segment: employee.segments?.name ?? null,
        size: everyone.length - 1,
      },
    };
  }

  /**
   * TAFSD-445 safety net: ACTIVE employees with no working Saturday in a
   * cycle although most of their segment works some — whatever route they
   * came in by (new, rejoined, moved, imported). Each comes with the dates
   * their peers work.
   */
  async gaps(query: { month: string; campusId?: number[] }, user: IJwtStaffPayload) {
    this.assertCanManage(user, 'view');
    const [year, month] = query.month.split('-').map((v) => parseInt(v, 10));
    if (!year || !month || month < 1 || month > 12) throw new BadRequestException('month must be YYYY-MM');
    const { periodStart, periodEnd } = computePayrollWindow(year, month);

    const campusIds = this.scope.campusIdsFor(user, query.campusId);
    const { campus_id: universalCampusFilter, ...restUniversalScope } = this.scope.whereForEmployees(user);
    const universalCampusIds = universalCampusFilter?.in;
    const effectiveCampusIds = universalCampusIds
      ? campusIds?.length
        ? campusIds.filter((id) => universalCampusIds.includes(id))
        : universalCampusIds
      : campusIds;
    const campusWhere: Prisma.employee_profilesWhereInput =
      effectiveCampusIds !== undefined ? { campus_id: { in: effectiveCampusIds } } : {};

    // Peers are the whole campus; the list is limited to who this user may see.
    const [universe, visible] = await Promise.all([
      this.prisma.employee_profiles.findMany({ where: { employment_status: 'ACTIVE', ...campusWhere }, select: PEER_SELECT }),
      this.prisma.employee_profiles.findMany({
        where: { employment_status: 'ACTIVE', ...campusWhere, ...restUniversalScope },
        select: { id: true },
      }),
    ]);
    const marks = await this.prisma.teacher_saturday_schedules.findMany({
      where: { employee_id: { in: universe.map((e) => e.id) }, date: { gte: periodStart, lte: periodEnd } },
      select: { employee_id: true, date: true },
    });
    const hasAny = new Set(marks.map((m) => m.employee_id));
    const visibleIds = new Set(visible.map((v) => v.id));
    const suggested = suggestSaturdays(universe, marks);
    return universe
      .filter((e) => visibleIds.has(e.id) && !hasAny.has(e.id) && suggested.has(e.id))
      .map((e) => ({
        employee_id: e.id,
        full_name: e.full_name,
        employee_code: e.employee_code,
        campus: e.campuses?.campus_name ?? null,
        segment: e.segments?.name ?? null,
        join_date: e.join_date ? this.dateKey(e.join_date) : null,
        dates: suggested.get(e.id)!,
      }))
      .sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? ''));
  }

  /** The current payroll cycle and the next one (Saturdays for next month are often marked early). */
  private suggestionWindow(): { start: Date; end: Date } {
    const [y, m] = currentPayrollPeriodLabel(new Date()).split('-').map(Number);
    const { periodStart } = computePayrollWindow(y, m);
    const { periodEnd } = computePayrollWindow(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1);
    return { start: periodStart, end: periodEnd };
  }

  /**
   * SUPER_ADMIN and CAMPUS_ADMIN keep exactly the access they had. A SUPER_ADMIN
   * can now also delegate: a user who holds the tile's action (`view` to list,
   * `manage` to change) passes too. The controller's TileActionGuard has already
   * enforced the action; this only stops the role check from refusing a
   * delegated user. Sessions without an `actions` claim fall back to the role.
   */
  private assertCanManage(user: IJwtStaffPayload, action: 'view' | 'manage' = 'manage') {
    if (user.role === StaffRole.SUPER_ADMIN || user.role === StaffRole.CAMPUS_ADMIN) return;
    if (actionsCover(user.actions ?? [], `attendance.saturday_schedules#${action}`)) return;
    throw new ForbiddenException('Only super admins and campus admins can manage Saturday schedules');
  }

  private assertCampusAccess(
    user: IJwtStaffPayload,
    employeeCampusId: number | null,
  ) {
    if (user.role === StaffRole.SUPER_ADMIN) return;
    if (employeeCampusId == null) {
      throw new ForbiddenException('You do not have access to this employee');
    }
    this.scope.assertCampus(user, employeeCampusId);
  }

  private dateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private parseDate(dateStr: string): Date {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime()))
      throw new BadRequestException('Invalid date');
    d.setUTCHours(0, 0, 0, 0);
    return d;
  }

  private formatMonthLabel(date: Date): string {
    return date.toLocaleDateString('en-GB', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }

  private formatSaturdayList(dates: Date[]): string {
    const formatted = dates.map((d) =>
      d.toLocaleDateString('en-GB', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      }),
    );
    if (formatted.length === 0) return '';
    if (formatted.length === 1) return formatted[0];
    if (formatted.length === 2) return `${formatted[0]} and ${formatted[1]}`;
    return `${formatted.slice(0, -1).join(', ')} and ${formatted[formatted.length - 1]}`;
  }

  private async notifyEmployeesMonthlySummary(
    employeeIds: number[],
    monthStart: Date,
    monthEnd: Date,
    referenceDate: Date,
  ) {
    const monthLabel = this.formatMonthLabel(referenceDate);

    const rows = await this.prisma.teacher_saturday_schedules.findMany({
      where: {
        employee_id: { in: employeeIds },
        date: { gte: monthStart, lte: monthEnd },
      },
      select: {
        date: true,
        employee_profiles: { select: { user_id: true } },
        employee_id: true,
      },
      orderBy: { date: 'asc' },
    });

    const datesByEmployee = new Map<number, Date[]>();
    const userIdByEmployee = new Map<number, string>();
    for (const row of rows) {
      const bucket = datesByEmployee.get(row.employee_id) ?? [];
      bucket.push(row.date);
      datesByEmployee.set(row.employee_id, bucket);
      if (row.employee_profiles.user_id) {
        userIdByEmployee.set(row.employee_id, row.employee_profiles.user_id);
      }
    }

    await Promise.allSettled(
      [...datesByEmployee.entries()].map(async ([employeeId, dates]) => {
        const userId = userIdByEmployee.get(employeeId);
        if (!userId || dates.length === 0) return;

        const dateList = this.formatSaturdayList(dates);
        const attendanceNote =
          dates.length === 1
            ? 'Please ensure your attendance on that day.'
            : dates.length === 2
              ? 'Please ensure your attendance on both days.'
              : 'Please ensure your attendance on all assigned days.';
        if (await isTemplateDisabled(this.prisma, 'notif_staff_saturday_title'))
          return;

        const vars = {
          month: monthLabel,
          date_list: dateList,
          attendance_note: attendanceNote,
        };
        const title = await resolveTemplate(
          this.prisma,
          'notif_staff_saturday_title',
          'Working Saturday Notice',
          vars,
        );
        const body = await resolveTemplate(
          this.prisma,
          'notif_staff_saturday_body',
          'You are required to attend school on the following Saturday(s) in {month}: {date_list}. {attendance_note}',
          vars,
        );

        await this.fcmService.sendToUsers([userId], title, body, {
          type: 'EMPLOYEE_NOTICE',
        });
      }),
    );
  }
}
