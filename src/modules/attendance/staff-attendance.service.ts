import { PeriodTimingsRow, scheduleFromSnapshot, timingsOnDate } from '../hr/employees/timings-history.util';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { attendance_staff_daily, AttendanceSource, CheckInSource, Prisma, StaffAttendanceStatus, StaffRole, zk_attendance_scans } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { CalendarDayResolverService } from '../hr/calendar/calendar-day-resolver.service';
import { HolidayAttendanceSyncService } from '../hr/calendar/holiday-attendance-sync.service';
import {
  BulkMarkStaffAttendanceDto,
  GetMyStaffAttendanceQueryDto,
  GetStaffAttendanceQueryDto,
  GetStaffTimelineQueryDto,
} from './dto/staff-attendance.dto';
import { EmployeeProfileResolverService } from '../hr/employee-profile-resolver.service';
import { auditActorLabel } from '../../common/utils/audit-actor.util';
import { EmployeeExpectedTimesService } from '../timetables/employee-expected-times.service';
import {
  computePayrollWindow,
  currentPayrollPeriodLabel,
  parsePayrollPeriod,
} from '../hr/payroll/payroll-period.util';
import type { DayBreakdownEntry } from '../hr/payroll/payroll.service';
import { ScopeService } from '../../common/scope/scope.service';
import { effectiveManualStatus } from './manual-late.util';
import { buildManualBreaks, ManualBreak, manualDaySegments, parseManualBreaks } from './manual-breaks.util';
import { clipGapToShift } from './shift-breaks.util';
import { ZK_DEVICES } from './zk-device-health.util';
import { describeCycleTenure, offRollReason, progressionOverlapWhere } from '../hr/payroll/tenure-window.util';
import { STAFF_VISIBLE_RUN } from '../hr/payroll/staff-visibility.util';

const STATUS_LABELS: Partial<Record<StaffAttendanceStatus, string>> = {
  PRESENT: 'Present',
  LATE: 'Late',
  ABSENT: 'Absent',
  HALF_DAY: 'Half Day',
  EXCUSED: 'Excused',
  SICK_LEAVE: 'Sick Leave',
  CASUAL_LEAVE: 'Casual Leave',
  ANNUAL_LEAVE: 'Annual Leave',
  UNPAID_LEAVE: 'Unpaid Leave',
};

/** "Late, 08:42–14:05 (biometric)" — the day as one readable audit value. */
function describeDay(row: {
  status: StaffAttendanceStatus;
  check_in_at: Date | null;
  check_out_at: Date | null;
  source: AttendanceSource;
  manual_breaks?: Prisma.JsonValue | null;
}): string {
  const hm = (d: Date | null) => (d ? d.toISOString().slice(11, 16) : '—');
  const times = row.check_in_at || row.check_out_at ? `, ${hm(row.check_in_at)}–${hm(row.check_out_at)}` : '';
  const breaks = parseManualBreaks(row.manual_breaks);
  const breakText = breaks?.length
    ? `, breaks ${breaks
        .map((b) => `${hm(new Date(b.start))}–${hm(new Date(b.end))}${b.reason ? ` (${b.reason})` : ''}`)
        .join(', ')}`
    : breaks
      ? ', no breaks'
      : '';
  return `${STATUS_LABELS[row.status] ?? row.status}${times}${breakText} (${row.source.toLowerCase()})`;
}

@Injectable()
export class StaffAttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calendarResolver: CalendarDayResolverService,
    private readonly holidaySync: HolidayAttendanceSyncService,
    private readonly employeeResolver: EmployeeProfileResolverService,
    private readonly expectedTimes: EmployeeExpectedTimesService,
    private readonly auditLogs: AuditLogsService,
    private readonly scope: ScopeService,
  ) {}

  private parseDate(dateStr: string): Date {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) throw new BadRequestException('Invalid date');
    d.setUTCHours(0, 0, 0, 0);
    return d;
  }

  private assertCampusAccess(user: IJwtStaffPayload, campusId: number) {
    this.scope.assertCampus(user, campusId);
  }

  private empCampusId(
    emp: { users?: { campus_id: number | null } | null; campus_id?: number | null },
    fallbackCampusIds: number[],
  ): number {
    return emp.users?.campus_id ?? emp.campus_id ?? fallbackCampusIds[0];
  }

  async getRegister(query: GetStaffAttendanceQueryDto, user: IJwtStaffPayload) {
    const date = this.parseDate(query.date);

    const campusIds = this.scope.campusIdsFor(user, query.campus_id) ?? [];
    if (!campusIds.length) throw new BadRequestException('campus_id is required');
    for (const campusId of campusIds) this.assertCampusAccess(user, campusId);

    await Promise.all(campusIds.map((id) => this.holidaySync.syncCampusForDate(id, date)));

    // department_id pulled out and intersected, not spread, so it never
    // silently overwrites query.department_id. See the scope-sweep handoff.
    const { department_id: universalDeptFilter, ...restUniversalScope } =
      this.scope.whereForEmployees(user);
    const universalDeptIds = universalDeptFilter?.in;
    const effectiveDeptIds = universalDeptIds
      ? query.department_id?.length
        ? query.department_id.filter((id) => universalDeptIds.includes(id))
        : universalDeptIds
      : query.department_id;

    const employees = await this.prisma.employee_profiles.findMany({
      where: {
        users: { campus_id: { in: campusIds }, is_active: true, deleted_at: null },
        ...(effectiveDeptIds !== undefined ? { department_id: { in: effectiveDeptIds } } : {}),
        ...restUniversalScope,
      },
      include: {
        users: { select: { id: true, full_name: true, role: true, email: true, campus_id: true } },
        departments: { select: { id: true, name: true } },
      },
      orderBy: [{ departments: { name: 'asc' } }, { id: 'asc' }],
    });

    if (employees.length === 0) return [];

    const employeeIds = employees.map((e) => e.id);
    const records = await this.prisma.attendance_staff_daily.findMany({
      where: { date, employee_id: { in: employeeIds } },
    });

    const recordMap = new Map(records.map((r) => [r.employee_id, r]));

    const rows = await Promise.all(
      employees.map(async (emp) => {
        const empCampusId = this.empCampusId(emp, campusIds);
        const resolved = await this.calendarResolver.resolveStaffDay(emp.id, empCampusId, date);
        return {
          employee: emp,
          record: recordMap.get(emp.id) ?? null,
          is_working_day: resolved.isWorkingDay,
          day_type: resolved.dayType,
          day_description: resolved.description,
        };
      }),
    );

    return rows;
  }

  // Shared employee scope lookup for the summary/dashboard endpoints — same
  // campus + department filtering as getRegister().
  private async getEmployeesInScope(
    campusIds: number[],
    departmentIds: number[] | undefined,
    user: IJwtStaffPayload,
  ) {
    // Universal scope ANDed alongside the legacy campusIds/departmentIds filters
    // below. department_id is pulled out and intersected rather than spread
    // directly, so it never silently overwrites the caller's own department
    // filter. See the scope-sweep handoff.
    const { department_id: universalDeptFilter, ...restUniversalScope } =
      this.scope.whereForEmployees(user);
    const universalDeptIds = universalDeptFilter?.in;
    const effectiveDeptIds = universalDeptIds
      ? departmentIds?.length
        ? departmentIds.filter((id) => universalDeptIds.includes(id))
        : universalDeptIds
      : departmentIds;

    return this.prisma.employee_profiles.findMany({
      where: {
        users: { campus_id: { in: campusIds }, is_active: true, deleted_at: null },
        ...(effectiveDeptIds !== undefined ? { department_id: { in: effectiveDeptIds } } : {}),
        ...restUniversalScope,
      },
      include: {
        users: { select: { id: true, full_name: true, role: true, email: true, campus_id: true } },
        departments: { select: { id: true, name: true } },
        campuses: { select: { id: true, campus_name: true } },
      },
      orderBy: [{ departments: { name: 'asc' } }, { id: 'asc' }],
    });
  }

  // Classifies a check-in time relative to the employee's reporting time
  // (± late_relaxation_minutes): before reporting time = early, within
  // relaxation = on_time, after = late. Independent of the persisted
  // attendance_staff_daily.status (PRESENT/LATE), which only distinguishes
  // on_time vs late.
  private classifyCheckIn(
    checkInAt: Date,
    reportingTime: Date | null,
    lateRelaxationMinutes: number | null,
  ): 'on_time' | 'late' | 'early' {
    if (!reportingTime) return 'on_time';
    const reportingMinutes = reportingTime.getUTCHours() * 60 + reportingTime.getUTCMinutes();
    const checkInMinutes = checkInAt.getUTCHours() * 60 + checkInAt.getUTCMinutes();
    const relaxation = lateRelaxationMinutes ?? 0;
    if (checkInMinutes < reportingMinutes) return 'early';
    if (checkInMinutes <= reportingMinutes + relaxation) return 'on_time';
    return 'late';
  }

  private computeDailyCounts(
    employees: { id: number }[],
    records: Map<number, attendance_staff_daily>,
    offDayIds: Set<number>,
    expectedByEmployee: Map<number, { expectedCheckIn: Date | null; graceMinutes: number }>,
  ) {
    let onTime = 0;
    let late = 0;
    let early = 0;
    let absent = 0;
    let noClockIn = 0;
    let noClockOut = 0;
    let dayOff = 0;

    for (const emp of employees) {
      if (offDayIds.has(emp.id)) {
        dayOff++;
        continue;
      }

      const record = records.get(emp.id);
      if (!record) {
        noClockIn++;
        continue;
      }
      if (record.status === StaffAttendanceStatus.ABSENT) {
        absent++;
        continue;
      }
      if (StaffAttendanceService.PAID_LEAVE_STATUSES.has(record.status)) {
        dayOff++;
        continue;
      }
      if (!record.check_in_at) {
        noClockIn++;
      } else {
        const expected = expectedByEmployee.get(emp.id);
        const cls = this.classifyCheckIn(
          record.check_in_at,
          expected?.expectedCheckIn ?? null,
          expected?.graceMinutes ?? 0,
        );
        if (cls === 'on_time') onTime++;
        else if (cls === 'late') late++;
        else early++;
      }
      if (!record.check_out_at) noClockOut++;
    }

    return { onTime, late, early, absent, noClockIn, noClockOut, dayOff };
  }

  private async getOffDayEmployeeIds(
    employees: { id: number; users?: { campus_id: number | null } | null; campus_id?: number | null }[],
    date: Date,
    fallbackCampusIds: number[],
  ): Promise<Set<number>> {
    const offDayIds = new Set<number>();
    await Promise.all(
      employees.map(async (emp) => {
        const resolved = await this.calendarResolver.resolveStaffDay(
          emp.id,
          this.empCampusId(emp, fallbackCampusIds),
          date,
        );
        if (!resolved.isWorkingDay) offDayIds.add(emp.id);
      }),
    );
    return offDayIds;
  }

  private async getCountsForDate(
    campusIds: number[],
    departmentIds: number[] | undefined,
    date: Date,
    user: IJwtStaffPayload,
  ) {
    const employees = await this.getEmployeesInScope(campusIds, departmentIds, user);
    if (employees.length === 0) {
      return { onTime: 0, late: 0, early: 0, absent: 0, noClockIn: 0, noClockOut: 0, dayOff: 0 };
    }

    const records = await this.prisma.attendance_staff_daily.findMany({
      where: { date, employee_id: { in: employees.map((e) => e.id) } },
    });
    const recordMap = new Map(records.map((r) => [r.employee_id, r]));
    const offDayIds = await this.getOffDayEmployeeIds(employees, date, campusIds);

    const expectedEntries = await Promise.all(
      employees.map(async (emp) => {
        // Prefer the day's own snapshot (frozen when it was first evaluated)
        // over a live re-derivation, so a timetable edit made since can't
        // silently change what "on time" meant for a day that's already
        // happened. Days with no record yet (e.g. today, before any scan)
        // have nothing to reuse and fall back to live resolution.
        const record = recordMap.get(emp.id);
        if (record?.expected_check_in_snapshot) {
          return [
            emp.id,
            {
              expectedCheckIn: record.expected_check_in_snapshot,
              graceMinutes: record.expected_grace_minutes_snapshot ?? 0,
            },
          ] as const;
        }
        const resolved = await this.expectedTimes.resolveExpectedTimes(
          emp.id,
          this.empCampusId(emp, campusIds),
          date,
        );
        return [
          emp.id,
          {
            expectedCheckIn: resolved.expectedCheckIn,
            graceMinutes: resolved.graceMinutes,
          },
        ] as const;
      }),
    );
    const expectedByEmployee = new Map(expectedEntries);

    return this.computeDailyCounts(employees, recordMap, offDayIds, expectedByEmployee);
  }

  async getSummary(query: GetStaffAttendanceQueryDto, user: IJwtStaffPayload) {
    const date = this.parseDate(query.date);
    const campusIds = this.scope.campusIdsFor(user, query.campus_id) ?? [];
    if (!campusIds.length) throw new BadRequestException('campus_id is required');
    for (const campusId of campusIds) this.assertCampusAccess(user, campusId);

    const previousDate = new Date(date);
    previousDate.setUTCDate(previousDate.getUTCDate() - 1);

    const [today, yesterday] = await Promise.all([
      this.getCountsForDate(campusIds, query.department_id, date, user),
      this.getCountsForDate(campusIds, query.department_id, previousDate, user),
    ]);

    const card = (key: keyof typeof today) => ({ count: today[key], delta: today[key] - yesterday[key] });

    return {
      present_summary: {
        on_time: card('onTime'),
        late: card('late'),
        early: card('early'),
      },
      not_present_summary: {
        absent: card('absent'),
        no_clock_in: card('noClockIn'),
        no_clock_out: card('noClockOut'),
        invalid: { count: 0, delta: 0 },
      },
      away_summary: {
        day_off: card('dayOff'),
        time_off: { count: 0, delta: 0 },
      },
    };
  }

  // max(0, check_out_at - leaving_time) in minutes, or null when not computable.
  private computeOvertimeMinutes(checkOutAt: Date | null | undefined, leavingTime: Date | null | undefined): number | null {
    if (!checkOutAt || !leavingTime) return null;
    const checkOutMinutes = checkOutAt.getUTCHours() * 60 + checkOutAt.getUTCMinutes();
    const leavingMinutes = leavingTime.getUTCHours() * 60 + leavingTime.getUTCMinutes();
    return Math.max(0, checkOutMinutes - leavingMinutes);
  }

  async getDashboard(query: GetStaffAttendanceQueryDto, user: IJwtStaffPayload) {
    const date = this.parseDate(query.date);
    const campusIds = this.scope.campusIdsFor(user, query.campus_id) ?? [];
    if (!campusIds.length) throw new BadRequestException('campus_id is required');
    for (const campusId of campusIds) this.assertCampusAccess(user, campusId);

    const employees = await this.getEmployeesInScope(campusIds, query.department_id, user);
    if (employees.length === 0) return [];

    const records = await this.prisma.attendance_staff_daily.findMany({
      where: { date, employee_id: { in: employees.map((e) => e.id) } },
    });
    const recordMap = new Map(records.map((r) => [r.employee_id, r]));

    const expectedEntries = await Promise.all(
      employees.map(async (emp) => {
        // Same snapshot-first preference as getCountsForDate() above.
        const record = recordMap.get(emp.id);
        if (record?.expected_check_in_snapshot) {
          return [
            emp.id,
            {
              expectedCheckIn: record.expected_check_in_snapshot,
              expectedCheckOut: record.expected_check_out_snapshot,
              graceMinutes: record.expected_grace_minutes_snapshot ?? 0,
              source: record.expected_time_source_snapshot ?? 'NONE',
            },
          ] as const;
        }
        const resolved = await this.expectedTimes.resolveExpectedTimes(
          emp.id,
          this.empCampusId(emp, campusIds),
          date,
        );
        return [emp.id, resolved] as const;
      }),
    );
    const expectedByEmployee = new Map(expectedEntries);

    return employees.map((emp) => {
      const record = recordMap.get(emp.id) ?? null;
      const expected = expectedByEmployee.get(emp.id);
      return {
        employee: {
          id: emp.id,
          full_name: emp.full_name,
          employee_code: emp.employee_code,
          job_title: emp.job_title,
          photo_url: emp.photo_url,
          department: emp.departments?.name ?? null,
        },
        check_in_at: record?.check_in_at ?? null,
        check_out_at: record?.check_out_at ?? null,
        overtime_minutes: this.computeOvertimeMinutes(
          record?.check_out_at,
          expected?.expectedCheckOut ?? null,
        ),
        location: emp.campuses?.campus_name ?? null,
        note: record?.notes ?? null,
        status: record?.status ?? null,
      };
    });
  }

  private static readonly PAID_LEAVE_STATUSES = new Set<StaffAttendanceStatus>([
    StaffAttendanceStatus.EXCUSED,
    StaffAttendanceStatus.SICK_LEAVE,
    StaffAttendanceStatus.CASUAL_LEAVE,
    StaffAttendanceStatus.ANNUAL_LEAVE,
  ]);

  // TAFSD-414: the staff app reads only EXCUSED as leave, so an approved
  // CASUAL/SICK/ANNUAL leave day with no scans showed as Absent (and its
  // payroll classification as "—"). Every installed app version shows
  // EXCUSED as "On leave", so the self-service view sends paid leave as that.
  private static asAppLeave<T extends string | null>(status: T): T {
    return status && StaffAttendanceService.PAID_LEAVE_STATUSES.has(status as StaffAttendanceStatus)
      ? (StaffAttendanceStatus.EXCUSED as T)
      : status;
  }

  // Derives Working time (IN->OUT), Break (OUT->IN gaps), and Overtime
  // (the portion of the final OUT after leaving_time) segments for one day
  // from the persisted scan sequence.
  private buildDaySegments(
    scans: zk_attendance_scans[],
    leavingTime: Date | null,
    record: attendance_staff_daily | null,
    reportingTime: Date | null = null,
  ) {
    const segments: { type: 'WORK' | 'BREAK' | 'OVERTIME' | 'DAY_OFF'; start: string; end: string; reason?: string | null }[] = [];

    if (record?.source === AttendanceSource.MANUAL && record.check_in_at) {
      segments.push(...manualDaySegments(record.check_in_at, record.check_out_at, parseManualBreaks(record.manual_breaks)));
      return segments;
    }

    if (record?.status && StaffAttendanceService.PAID_LEAVE_STATUSES.has(record.status)) {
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

      // TAFSD-699: only the part of the gap inside the shift is a break, the
      // same as payroll charges it.
      const gap = i + 2 < scans.length ? clipGapToShift(outTime, scans[i + 2].scan_time, reportingTime, leavingTime) : null;
      if (gap) {
        segments.push({ type: 'BREAK', start: gap.start.toISOString(), end: gap.end.toISOString() });
      }
    }

    if (scans.length > 0 && scans.length % 2 !== 0) {
      const lastInTime = scans[scans.length - 1].scan_time;
      const end = new Date(lastInTime.getTime() + 10 * 60 * 1000);
      segments.push({ type: 'WORK', start: lastInTime.toISOString(), end: end.toISOString(), isMissingOut: true } as any);
    }

    return segments;
  }

  async getMyAttendance(userId: string, query: GetMyStaffAttendanceQueryDto) {
    const employee = await this.employeeResolver.requireByUserId(userId);
    const maxPeriod = currentPayrollPeriodLabel();
    if (query.period > maxPeriod) {
      throw new BadRequestException('Cannot view attendance for a future payroll period');
    }

    const { year, month } = parsePayrollPeriod(query.period);
    const { periodStart, periodEnd } = computePayrollWindow(year, month);
    const campusId = employee.campus_id ?? 0;

    const [scans, records, objections, payrollLine, scheduleCtx, calendarRows, mandatorySaturdayDates, progressionPeriods] = await Promise.all([
      this.prisma.zk_attendance_scans.findMany({
        where: {
          employee_id: employee.id,
          person_type: 'STAFF',
          is_duplicate: false,
          attendance_date: { gte: periodStart, lte: periodEnd },
        },
        orderBy: { scan_time: 'asc' },
      }),
      this.prisma.attendance_staff_daily.findMany({
        where: { employee_id: employee.id, date: { gte: periodStart, lte: periodEnd } },
      }),
      this.prisma.attendance_objections.findMany({
        where: { employee_id: employee.id, attendance_date: { gte: periodStart, lte: periodEnd } },
      }),
      this.prisma.payroll_run_lines.findFirst({
        where: {
          employee_id: employee.id,
          // TAFSD-478: only a run released to staff, never a draft or test run.
          // TAFSD-642: and only once this employee's own line is finalized.
          finalized_at: { not: null },
          payroll_runs: { period_start: periodStart, period_end: periodEnd, ...STAFF_VISIBLE_RUN },
        },
        include: { payroll_runs: { select: { status: true } } },
      }),
      this.prisma.employee_profiles.findUnique({
        where: { id: employee.id },
        select: {
          department_id: true,
          staff_category_id: true,
          staff_categories: { select: { code: true } },
          days_per_week: true,
          employee_work_schedules: { select: { day_of_week: true, is_working: true } },
          check_in_source: true,
          join_date: true,
          date_of_leaving: true,
        },
      }),
      campusId
        ? this.calendarResolver.loadStaffCalendarRows(campusId, periodStart, periodEnd)
        : Promise.resolve([]),
      campusId
        ? this.calendarResolver.loadMandatorySaturdayDates(employee.id, periodStart, periodEnd)
        : Promise.resolve(new Set<string>()),
      this.prisma.employee_progression_periods.findMany({
        where: {
          employee_id: employee.id,
          ...progressionOverlapWhere(periodStart, periodEnd),
        },
        select: {
          employee_id: true,
          employment_status: true,
          valid_from: true,
          valid_to: true,
          timings: true,
        },
      }),
    ]);

    // TAFSD-277: each day uses the working days and check-in source in effect on it.
    const timingPeriods: PeriodTimingsRow[] = progressionPeriods.map((p) => ({ valid_from: p.valid_from, timings: p.timings }));
    const everTimetable =
      scheduleCtx?.check_in_source === CheckInSource.TIMETABLE ||
      timingPeriods.some((p) => (p.timings as { check_in_source?: string } | null)?.check_in_source === CheckInSource.TIMETABLE);
    const [timetableActiveDays, makeupRescheduleDates, shiftOverrideDates] =
      everTimetable
        ? await Promise.all([
            this.calendarResolver.loadStaffTimetableActiveDays(employee.id),
            this.calendarResolver.loadStaffMakeupRescheduleDates(employee.id, periodStart, periodEnd),
            this.calendarResolver.loadStaffShiftOverrideDates(employee.id, periodStart, periodEnd),
          ])
        : [undefined, undefined, undefined];

    const scansByDate = new Map<string, typeof scans>();
    for (const scan of scans) {
      const key = scan.attendance_date.toISOString().slice(0, 10);
      const bucket = scansByDate.get(key);
      if (bucket) bucket.push(scan);
      else scansByDate.set(key, [scan]);
    }
    const recordMap = new Map(records.map((r) => [r.date.toISOString().slice(0, 10), r]));
    const objectionsByDate = new Map<string, typeof objections>();
    for (const obj of objections) {
      const key = obj.attendance_date.toISOString().slice(0, 10);
      const bucket = objectionsByDate.get(key);
      if (bucket) bucket.push(obj);
      else objectionsByDate.set(key, [obj]);
    }

    const cycleTenure = describeCycleTenure({
      periodStart,
      periodEnd,
      joinDate: scheduleCtx?.join_date ?? null,
      dateOfLeaving: scheduleCtx?.date_of_leaving ?? null,
      progression: progressionPeriods,
    });

    const days: {
      date: string;
      status: StaffAttendanceStatus | string | null;
      off_roll_reason: string | null;
      check_in_at: string | null;
      check_out_at: string | null;
      expected_check_in: string | null;
      expected_check_out: string | null;
      is_override: boolean;
      /** TAFSD-401: an admin overrode this day (attendance_staff_daily.source = MANUAL). */
      is_manual_override: boolean;
      scans: { id: number; scan_time: string; direction: string | null }[];
      /** The device punches, always — `scans` is emptied on an overridden day. */
      raw_scans: { id: number; scan_time: string; direction: string | null }[];
      is_working_day: boolean;
      day_type: string | null;
      objections: {
        id: number;
        scan_id: number | null;
        claimed_time: string;
        claimed_check_out_time: string | null;
        status: string;
      }[];
    }[] = [];

    const toScanDto = (s: (typeof scans)[number]) => ({
      id: s.id,
      scan_time: s.scan_time.toISOString(),
      direction: s.direction,
    });

    // TAFSD-413: an overridden day's check-in/out as clock events. Negative
    // ids never match a real scan; an objection against one is saved as a
    // day objection (see AttendanceObjectionsService.create).
    const overrideScans = (r: { check_in_at: Date | null; check_out_at: Date | null } | null) => {
      const out: { id: number; scan_time: string; direction: string | null }[] = [];
      if (r?.check_in_at) out.push({ id: -1, scan_time: r.check_in_at.toISOString(), direction: 'IN' });
      if (r?.check_out_at) out.push({ id: -2, scan_time: r.check_out_at.toISOString(), direction: 'OUT' });
      return out;
    };

    for (
      let d = new Date(periodStart);
      d <= periodEnd;
      d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1))
    ) {
      const key = d.toISOString().slice(0, 10);
      const offRoll = offRollReason(key, cycleTenure);
      const record = recordMap.get(key) ?? null;
      const dayScans = scansByDate.get(key) ?? [];

      if (offRoll) {
        days.push({
          date: key,
          status: 'NOT_ON_ROLL',
          off_roll_reason: offRoll,
          check_in_at: record?.check_in_at?.toISOString() ?? dayScans[0]?.scan_time.toISOString() ?? null,
          check_out_at:
            record?.check_out_at?.toISOString() ??
            (dayScans.length > 0 && dayScans.length % 2 === 0
              ? dayScans[dayScans.length - 1].scan_time.toISOString()
              : null),
          expected_check_in: null,
          expected_check_out: null,
          is_override: false,
          is_manual_override: false,
          scans: dayScans.map(toScanDto),
          raw_scans: dayScans.map(toScanDto),
          is_working_day: false,
          day_type: 'NOT_ON_ROLL',
          objections: [],
        });
        continue;
      }

      const daySnapshot = timingsOnDate(timingPeriods, d);
      const daySchedule = daySnapshot
        ? scheduleFromSnapshot(daySnapshot)
        : {
            days_per_week: scheduleCtx?.days_per_week ?? null,
            employee_work_schedules: scheduleCtx?.employee_work_schedules ?? [],
            check_in_source: scheduleCtx?.check_in_source ?? null,
          };
      const resolved = campusId
        ? this.calendarResolver.resolveStaffDayFromRows(
            calendarRows,
            new Date(d),
            employee.id,
            scheduleCtx?.department_id ?? null,
            scheduleCtx?.staff_category_id ?? null,
            scheduleCtx?.staff_categories?.code ?? null,
            daySchedule.days_per_week,
            daySchedule.employee_work_schedules,
            mandatorySaturdayDates,
            daySchedule.check_in_source,
            timetableActiveDays,
            makeupRescheduleDates,
            shiftOverrideDates,
          )
        : { isWorkingDay: true, dayType: null, description: null, source: 'DEFAULT' as const };

      // Prefer this day's own snapshot over a live re-derivation — a
      // timetable edit made since a past day happened must not change what
      // "on time" meant for it. Days with no record yet fall back to live.
      const expected = record?.expected_check_in_snapshot
        ? {
            expectedCheckIn: record.expected_check_in_snapshot,
            expectedCheckOut: record.expected_check_out_snapshot,
            source: record.expected_time_source_snapshot ?? 'NONE',
          }
        : campusId
          ? await this.expectedTimes.resolveExpectedTimes(employee.id, campusId, new Date(d))
          : { expectedCheckIn: null as Date | null, expectedCheckOut: null as Date | null, source: 'NONE' as const };

      const manualOverride = record?.source === AttendanceSource.MANUAL;
      days.push({
        date: key,
        status: StaffAttendanceService.asAppLeave(
          record?.status ?? (resolved.isWorkingDay ? null : StaffAttendanceStatus.EXCUSED),
        ),
        off_roll_reason: null,
        check_in_at: record?.check_in_at?.toISOString() ?? dayScans[0]?.scan_time.toISOString() ?? null,
        check_out_at:
          record?.check_out_at?.toISOString() ??
          (dayScans.length > 0 && dayScans.length % 2 === 0
            ? dayScans[dayScans.length - 1].scan_time.toISOString()
            : null),
        expected_check_in: expected.expectedCheckIn?.toISOString() ?? null,
        expected_check_out: expected.expectedCheckOut?.toISOString() ?? null,
        is_override: expected.source === 'OVERRIDE',
        is_manual_override: manualOverride,
        // TAFSD-401: the staff app derives a day from raw punches whenever
        // there are any (an odd count reads "Needs review"). An overridden
        // day's own times are the truth, so hand it those as its clock events
        // (TAFSD-413: an empty list read "No scans recorded"); raw_scans still
        // carries the device punches.
        scans: manualOverride ? overrideScans(record) : dayScans.map(toScanDto),
        raw_scans: dayScans.map(toScanDto),
        is_working_day: resolved.isWorkingDay,
        day_type: resolved.dayType,
        objections: (objectionsByDate.get(key) ?? []).map((o) => ({
          id: o.id,
          scan_id: o.scan_id,
          claimed_time: o.claimed_time.toISOString(),
          claimed_check_out_time: o.claimed_check_out_time?.toISOString() ?? null,
          status: o.status,
        })),
      });
    }

    let payroll_snapshot: {
      status: string;
      disbursed_at: string | null;
      disbursement_notes: string | null;
      daily_rate: number;
      per_minute_rate: number;
      daily_breakdown: DayBreakdownEntry[];
    } | null = null;

    if (payrollLine) {
      const breakdown = payrollLine.daily_breakdown as unknown as DayBreakdownEntry[];
      payroll_snapshot = {
        status: payrollLine.payroll_runs.status,
        disbursed_at: payrollLine.disbursed_at?.toISOString() ?? null,
        disbursement_notes: payrollLine.disbursement_notes,
        daily_rate: Number(payrollLine.daily_rate),
        per_minute_rate: Number(payrollLine.per_minute_rate),
        daily_breakdown: breakdown.map((d) => ({
          ...d,
          classification: StaffAttendanceService.asAppLeave(d.classification),
        })),
      };
    }

    return {
      period: query.period,
      period_start: periodStart.toISOString().slice(0, 10),
      period_end: periodEnd.toISOString().slice(0, 10),
      tenure: cycleTenure,
      days,
      payroll_snapshot,
    };
  }

  async getTimeline(employeeId: number, query: GetStaffTimelineQueryDto, user: IJwtStaffPayload) {
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: {
        id: true,
        full_name: true,
        campus_id: true,
        segment_id: true,
        department_id: true,
        staff_category_id: true,
      },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (employee.campus_id) this.assertCampusAccess(user, employee.campus_id);
    // Covers segment/department/category, which the legacy campus-only check never did.
    this.scope.assertEmployee(user, employee);

    const dateFrom = this.parseDate(query.date_from);
    const dateTo = this.parseDate(query.date_to);
    if (dateFrom > dateTo) throw new BadRequestException('date_from must be before date_to');

    const [scans, records] = await Promise.all([
      this.prisma.zk_attendance_scans.findMany({
        where: {
          employee_id: employeeId,
          person_type: 'STAFF',
          is_duplicate: false,
          attendance_date: { gte: dateFrom, lte: dateTo },
        },
        orderBy: { scan_time: 'asc' },
      }),
      this.prisma.attendance_staff_daily.findMany({
        where: { employee_id: employeeId, date: { gte: dateFrom, lte: dateTo } },
      }),
    ]);

    const scansByDate = new Map<string, zk_attendance_scans[]>();
    for (const scan of scans) {
      const key = scan.attendance_date.toISOString();
      const bucket = scansByDate.get(key);
      if (bucket) bucket.push(scan);
      else scansByDate.set(key, [scan]);
    }
    const recordMap = new Map(records.map((r) => [r.date.toISOString(), r]));

    const days: {
      date: string;
      status: StaffAttendanceStatus | null;
      is_working_day: boolean;
      day_type: string | null;
      day_description: string | null;
      segments: ReturnType<StaffAttendanceService['buildDaySegments']>;
    }[] = [];
    for (let d = new Date(dateFrom); d <= dateTo; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1))) {
      const key = d.toISOString();
      const record = recordMap.get(key) ?? null;
      const campusId = employee.campus_id ?? 0;
      const resolved = campusId
        ? await this.calendarResolver.resolveStaffDay(employeeId, campusId, new Date(d))
        : { isWorkingDay: true, dayType: null, description: null, source: 'DEFAULT' as const };

      // Prefer this day's own snapshot over a live re-derivation — same
      // reasoning as getMyAttendance() above.
      const expected = record?.expected_check_in_snapshot
        ? { expectedCheckIn: record.expected_check_in_snapshot, expectedCheckOut: record.expected_check_out_snapshot }
        : campusId
          ? await this.expectedTimes.resolveExpectedTimes(employeeId, campusId, new Date(d))
          : { expectedCheckIn: null as Date | null, expectedCheckOut: null as Date | null };

      let segments = this.buildDaySegments(
        scansByDate.get(key) ?? [],
        expected.expectedCheckOut ?? null,
        record,
        expected.expectedCheckIn ?? null,
      );
      if (!resolved.isWorkingDay && segments.length === 0) {
        segments = [{ type: 'DAY_OFF', start: '00:00', end: '24:00' }];
      }

      days.push({
        date: key.slice(0, 10),
        status: record?.status ?? (resolved.isWorkingDay ? null : StaffAttendanceStatus.EXCUSED),
        is_working_day: resolved.isWorkingDay,
        day_type: resolved.dayType,
        day_description: resolved.description,
        segments,
      });
    }

    return {
      employee: { id: employee.id, full_name: employee.full_name },
      days,
    };
  }

  async bulkMark(dto: BulkMarkStaffAttendanceDto, user: IJwtStaffPayload) {
    this.assertCampusAccess(user, dto.campus_id);

    const date = this.parseDate(dto.date);

    // Validate all employee IDs belong to this campus.
    // Accept either employee_profiles.campus_id (dummy/direct employees) or
    // users.campus_id (normal accounts), since payroll generation uses the latter.
    const employeeIds = dto.records.map((r) => r.employee_id);
    const onCampus = {
      id: { in: employeeIds },
      OR: [
        { campus_id: dto.campus_id },
        { users: { campus_id: dto.campus_id } },
      ],
    };
    const [atCampus, inScope] = await Promise.all([
      this.prisma.employee_profiles.findMany({
        where: onCampus,
        select: { id: true, user_id: true, users: { select: { role: true } } },
      }),
      this.prisma.employee_profiles.findMany({
        where: { ...onCampus, ...this.scope.whereForEmployees(user) },
        select: { id: true },
      }),
    ]);

    // Two different refusals, reported separately: "not at this campus" and
    // "outside your scope" used to share one message, which sent people
    // hunting for a campus problem when the cause was, say, a segment scope
    // that excludes staff with no segment.
    const atCampusIds = new Set(atCampus.map((e) => e.id));
    const notAtCampus = employeeIds.filter((id) => !atCampusIds.has(id));
    if (notAtCampus.length > 0) {
      throw new BadRequestException(
        `Employee IDs not found on this campus: ${notAtCampus.join(', ')}`,
      );
    }
    // Nobody overrides their own attendance day; it goes to whoever manages them.
    if (user.role !== StaffRole.SUPER_ADMIN && atCampus.some((e) => e.user_id === user.sub)) {
      throw new ForbiddenException('You cannot change your own attendance. Ask someone who manages your attendance.');
    }
    if (user.role !== StaffRole.SUPER_ADMIN && atCampus.some((e) => e.users?.role === StaffRole.SUPER_ADMIN)) {
      throw new ForbiddenException("Only a super admin can change a super admin's attendance.");
    }
    const inScopeIds = new Set(inScope.map((e) => e.id));
    const outOfScope = employeeIds.filter((id) => !inScopeIds.has(id));
    if (outOfScope.length > 0) {
      throw new ForbiddenException(
        `Outside your access scope (segment / department / staff category): employee ${outOfScope.join(', ')}. ` +
          'Widen the scope in People & Access — a dimension with every option ticked still excludes staff with no value on it; use "All".',
      );
    }

    for (const mark of dto.records) {
      const resolved = await this.calendarResolver.resolveStaffDay(mark.employee_id, dto.campus_id, date);
      if (!resolved.isWorkingDay) {
        // Still allow the override when the employee actually punched in that
        // day — HR needs to flip a holiday/off-day with real scans on it to
        // PRESENT (or any other status), just not mark an empty day off.
        const punchCount = await this.prisma.zk_attendance_scans.count({
          where: { employee_id: mark.employee_id, attendance_date: date },
        });
        if (punchCount === 0) {
          throw new BadRequestException(
            `Cannot mark attendance on a day off: ${resolved.description ?? resolved.dayType ?? 'Holiday'}`,
          );
        }
      }
    }

    const existingRows = await this.prisma.attendance_staff_daily.findMany({
      where: { employee_id: { in: employeeIds }, date },
    });
    const existingByEmployee = new Map(existingRows.map((r) => [r.employee_id, r]));

    // Upsert all records in a transaction. The callback returns upsert args,
    // not the query itself — an async function would await (run) a Prisma
    // query it returned, outside the transaction.
    const saved: {
      employee_id: number;
      status: StaffAttendanceStatus;
      check_in_at: Date | null;
      check_out_at: Date | null;
      manual_breaks: Prisma.JsonValue | null;
    }[] = [];
    const upsertArgs = await Promise.all(dto.records.map(async (mark) => {
      let checkInAt: Date | null | undefined = undefined;
      let checkOutAt: Date | null | undefined = undefined;
      const clearsPunches =
        mark.status === StaffAttendanceStatus.ABSENT ||
        mark.status === StaffAttendanceStatus.UNPAID_LEAVE ||
        StaffAttendanceService.PAID_LEAVE_STATUSES.has(mark.status);

      if (clearsPunches) {
        checkInAt = null;
        checkOutAt = null;
      } else {
        if (mark.check_in_time) {
          const [h, m] = mark.check_in_time.split(':').map(Number);
          checkInAt = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), h, m, 0));
        }
        if (mark.check_out_time) {
          const [h, m] = mark.check_out_time.split(':').map(Number);
          checkOutAt = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), h, m, 0));
        }
      }

      // Times left blank keep whatever the row already had (see the upsert
      // below), so judge lateness on the check-in the day will end up with.
      const existing = existingByEmployee.get(mark.employee_id);
      const finalCheckIn = checkInAt !== undefined ? checkInAt : (existing?.check_in_at ?? null);
      const finalCheckOut = checkOutAt !== undefined ? checkOutAt : (existing?.check_out_at ?? null);
      let status = mark.status;
      if (status === StaffAttendanceStatus.LATE && finalCheckIn) {
        const expected = await this.expectedTimes.resolveExpectedTimes(mark.employee_id, dto.campus_id, date);
        status = effectiveManualStatus(status, finalCheckIn, expected.expectedCheckIn, expected.graceMinutes) as StaffAttendanceStatus;
      }
      // TAFSD-484: breaks left out keep what the row has; a day with no
      // punches to keep (absent, leave) has no breaks either.
      let breaks: ManualBreak[] | null | undefined = undefined;
      if (clearsPunches) {
        breaks = null;
      } else if (mark.breaks) {
        const built = buildManualBreaks(date, mark.breaks, finalCheckIn, finalCheckOut);
        if ('error' in built) throw new BadRequestException(built.error);
        breaks = built.breaks;
      }
      const breaksData =
        breaks === undefined
          ? {}
          : { manual_breaks: breaks === null ? Prisma.DbNull : (breaks as unknown as Prisma.InputJsonValue) };
      saved.push({
        employee_id: mark.employee_id,
        status,
        check_in_at: finalCheckIn,
        check_out_at: finalCheckOut,
        manual_breaks:
          breaks === undefined ? (existing?.manual_breaks ?? null) : (breaks as unknown as Prisma.JsonValue),
      });

      return {
        where: { employee_id_date: { employee_id: mark.employee_id, date } },
        create: {
          employee_id: mark.employee_id,
          campus_id: dto.campus_id,
          date,
          status,
          notes: mark.notes ?? null,
          marked_by: user.sub,
          source: AttendanceSource.MANUAL,
          ...(checkInAt !== undefined ? { check_in_at: checkInAt } : {}),
          ...(checkOutAt !== undefined ? { check_out_at: checkOutAt } : {}),
          ...breaksData,
        },
        update: {
          status,
          notes: mark.notes ?? null,
          marked_by: user.sub,
          source: AttendanceSource.MANUAL,
          ...(checkInAt !== undefined ? { check_in_at: checkInAt } : {}),
          ...(checkOutAt !== undefined ? { check_out_at: checkOutAt } : {}),
          ...breaksData,
        },
      } satisfies Prisma.attendance_staff_dailyUpsertArgs;
    }));

    await this.prisma.$transaction(upsertArgs.map((args) => this.prisma.attendance_staff_daily.upsert(args)));

    // One row per employee-day, entity_id = employee (as the device processor
    // logs it) with the date in the note, so getDayHistory can read back the
    // full trail for a single day: device events and every override, in order.
    const dateKey = date.toISOString().slice(0, 10);
    const actor = auditActorLabel(user);
    const names = await this.prisma.employee_profiles.findMany({
      where: { id: { in: employeeIds } },
      select: { id: true, full_name: true, employee_code: true },
    });
    const nameById = new Map(names.map((e) => [e.id, `${e.full_name}${e.employee_code ? ` (${e.employee_code})` : ''}`]));
    for (const row of saved) {
      const existing = existingByEmployee.get(row.employee_id);
      const after = describeDay({ ...row, source: AttendanceSource.MANUAL });
      const corrected = dto.records.find((r) => r.employee_id === row.employee_id)?.status !== row.status;
      void this.auditLogs.log({
        entity_type: 'STAFF_ATTENDANCE',
        entity_id: String(row.employee_id),
        action: existing ? 'UPDATED' : 'CREATED',
        section: 'attendance',
        field: 'override',
        old_value: existing ? describeDay(existing) : null,
        new_value: after,
        note:
          `Manual override for ${nameById.get(row.employee_id) ?? `employee #${row.employee_id}`} on ${dateKey}` +
          (corrected ? ' — marked Late, saved as Present because the check-in is on time.' : '.'),
        changed_by: actor,
      });
    }

    // Avoid reloading the full campus register here — getRegister() runs holiday
    // sync for every enrolled student plus per-employee calendar resolution and
    // can take minutes, causing PUT timeouts from payroll/staff UIs that only
    // need confirmation that the save succeeded.
    return {
      saved_count: dto.records.length,
      records: saved.map((r) => ({ employee_id: r.employee_id, status: r.status })),
    };
  }

  /**
   * Everything behind one employee-day: the raw device punches (with device
   * and campus), the current stored record and who last overrode it, and the
   * audit trail of every change to that day — device writes and overrides.
   * Overrides saved before per-day audit rows existed show only the current
   * record and its marked_by/updated_at.
   */
  async getDayHistory(employeeId: number, dateStr: string, user: IJwtStaffPayload) {
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { id: true, campus_id: true, segment_id: true, department_id: true, staff_category_id: true },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (employee.campus_id) this.assertCampusAccess(user, employee.campus_id);
    this.scope.assertEmployee(user, employee);

    const date = this.parseDate(dateStr);
    const dateKey = date.toISOString().slice(0, 10);

    const [record, scans, audit, campuses] = await Promise.all([
      this.prisma.attendance_staff_daily.findUnique({
        where: { employee_id_date: { employee_id: employeeId, date } },
      }),
      this.prisma.zk_attendance_scans.findMany({
        where: { employee_id: employeeId, person_type: 'STAFF', attendance_date: date },
        orderBy: { scan_time: 'asc' },
        select: { scan_time: true, device_sn: true, is_duplicate: true, verify_mode: true },
      }),
      this.prisma.audit_logs.findMany({
        where: { entity_type: 'STAFF_ATTENDANCE', entity_id: String(employeeId), note: { contains: dateKey } },
        orderBy: { changed_at: 'asc' },
        select: { id: true, action: true, field: true, old_value: true, new_value: true, note: true, changed_by: true, changed_at: true },
      }),
      this.prisma.campuses.findMany({ select: { campus_code: true, campus_name: true } }),
    ]);

    const campusNameByCode = new Map(campuses.map((c) => [c.campus_code, c.campus_name]));
    const actorIds = [record?.marked_by, ...audit.map((a) => a.changed_by)].filter((v): v is string => !!v);
    const users = actorIds.length
      ? await this.prisma.users.findMany({
          where: { OR: [{ id: { in: actorIds } }, { username: { in: actorIds } }] },
          select: { id: true, username: true, full_name: true },
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const userByUsername = new Map(users.map((u) => [u.username, u]));
    const actorName = (v: string | null) => {
      if (!v) return null;
      const u = userById.get(v) ?? userByUsername.get(v);
      return u ? u.full_name?.trim() || u.username : v === 'zk-device' ? 'Biometric device' : v;
    };

    return {
      date: dateKey,
      record: record
        ? {
            status: record.status,
            source: record.source,
            check_in_at: record.check_in_at?.toISOString() ?? null,
            check_out_at: record.check_out_at?.toISOString() ?? null,
            notes: record.notes,
            marked_by: actorName(record.marked_by),
            created_at: record.created_at.toISOString(),
            updated_at: record.updated_at.toISOString(),
          }
        : null,
      punches: scans.map((s) => {
        const device = ZK_DEVICES[s.device_sn];
        return {
          at: s.scan_time.toISOString(),
          device_sn: s.device_sn,
          device_name: device?.name ?? s.device_sn,
          campus_code: device?.campusCode ?? null,
          campus_name: device ? (campusNameByCode.get(device.campusCode) ?? device.campusCode) : null,
          is_duplicate: s.is_duplicate,
          verify_mode: s.verify_mode,
        };
      }),
      audit: audit.map((a) => ({
        id: a.id,
        action: a.action,
        field: a.field,
        old_value: a.old_value,
        new_value: a.new_value,
        note: a.note,
        changed_by: actorName(a.changed_by),
        changed_at: a.changed_at.toISOString(),
      })),
    };
  }
}
