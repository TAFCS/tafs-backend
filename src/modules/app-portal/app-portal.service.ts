import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  resolveStudentDayPunches,
  buildStudentSessions,
} from '../attendance/student-punch-direction.util';
import { SCHEDULE_WITH_DAYS_INCLUDE, scheduleNotEndedWhere } from '../attendance/attendance-policy-resolver.service';
import { Prisma, RollRecordStatus, AttendanceSource } from '@prisma/client';
import {
  CalendarDayResolverService,
  isRollCallWorkingDay,
} from '../hr/calendar/calendar-day-resolver.service';
import { resolveStudentAttendanceStatus, getTodayKeyKarachi } from '../attendance/student-attendance-status.util';
import { AttendancePolicyResolverService } from '../attendance/attendance-policy-resolver.service';
import { ClassPeriodsService } from '../timetables/class-periods.service';
import { TeachingGroupsService } from '../timetables/teaching-groups.service';
import {
  AlumniLockedException,
  StudentDeparture,
  departureOf,
  isOnOrBeforeLeaving,
  noticePostWhereForChild,
} from '../../common/student-departure';

@Injectable()
export class AppPortalService {
  constructor(
    private prisma: PrismaService,
    private readonly calendarResolver: CalendarDayResolverService,
    private readonly policyResolver: AttendancePolicyResolverService,
    private readonly teachingGroups: TeachingGroupsService,
    private readonly classPeriods: ClassPeriodsService,
  ) {}

  /**
   * TAFSD-669: the CC must belong to the logged-in family. Same check as the
   * parent fee summary (`fees.service.ts` `getFeeSummaryForParent`). A CC that
   * doesn't exist gets the same 403 as another family's, so the reply never
   * says which CCs are real.
   */
  async assertStudentInFamily(studentCc: number, familyId: number): Promise<void> {
    const student = await this.prisma.students.findFirst({
      where: { cc: studentCc, family_id: familyId, deleted_at: null },
      select: { cc: true },
    });
    if (!student) {
      throw new ForbiddenException(`Student #${studentCc} not linked to your family`);
    }
  }

  async getStudentLedger(studentCc: number) {
    const student = await this.prisma.students.findUnique({
      where: { cc: studentCc },
      select: {
        cc: true,
        family_id: true,
        full_name: true,
        gr_number: true,
        photograph_url: true,
        academic_year: true,
        campuses: { select: { campus_name: true } },
        classes: { select: { description: true } },
        sections: { select: { description: true } },
        houses: { select: { house_name: true, house_color: true } },
        status: true,
        graduated_from_class_id: true,
        graduated_at: true,
        graduated_from_class: { select: { description: true } },
        dob: true,
        gender: true,
        student_guardians: {
          include: {
            guardians: {
              select: {
                full_name: true,
                primary_phone: true,
              },
            },
          },
        },
      },
    });

    if (!student) {
      throw new NotFoundException(`Student with CC ${studentCc} not found`);
    }

    // Fetch all relevant fees for this student
    const allFees = await this.prisma.student_fees.findMany({
      where: {
        student_id: studentCc,
      },
      include: {
        fee_types: true,
        voucher_heads: {
          select: {
            vouchers: { select: { released_to_parent_at: true } },
          },
        },
      },
      orderBy: [
        { academic_year: 'desc' },
        { target_month: 'desc' },
      ],
    });

    const isHeldFromParents = (fee: (typeof allFees)[number]) => {
      const linked = fee.voucher_heads
        .map((h) => h.vouchers)
        .filter(Boolean);
      if (linked.length === 0) return false;
      return linked.every((v) => v.released_to_parent_at == null);
    };

    const outstandingHeads = allFees.filter(fee => {
      if (isHeldFromParents(fee)) return false;
      const isIssued = fee.status === 'ISSUED';
      const isPartial = fee.status === 'PARTIALLY_PAID';
      const notPaid = fee.status !== 'PAID';
      
      const amount = new Prisma.Decimal(fee.amount ?? 0);
      const paid = new Prisma.Decimal(fee.amount_paid ?? 0);
      const payable = amount.sub(paid);

      return notPaid && (isIssued || isPartial) && payable.gt(0);
    });

    const paidHeads = allFees.filter(fee => fee.status === 'PAID');

    // Grouping helper
    const groupByMonth = (fees: any[]) => {
      const groups = new Map<string, any>();

      for (const fee of fees) {
        const key = `${fee.academic_year}-${fee.target_month}`;
        if (!groups.has(key)) {
          groups.set(key, {
            target_month: fee.target_month,
            academic_year: fee.academic_year,
            monthLabel: this.getMonthLabel(fee.target_month),
            heads: [],
            group_payable: 0,
          });
        }

        const group = groups.get(key);
        const amount = new Prisma.Decimal(fee.amount ?? 0);
        const paid = new Prisma.Decimal(fee.amount_paid ?? 0);
        const payable = amount.sub(paid);

        group.heads.push({
          id: fee.id,
          description: `${fee.description_prefix ? fee.description_prefix + ' — ' : ''}${fee.fee_types.description}`,
          amount: amount.toNumber(),
          amount_paid: paid.toNumber(),
          payable: payable.toNumber(),
          status: fee.status,
          fee_date: fee.fee_date,
          is_issued: fee.status !== 'NOT_ISSUED',
        });

        group.group_payable += payable.toNumber();
      }

      return Array.from(groups.values());
    };

    const outstandingGroups = groupByMonth(outstandingHeads);
    const paidGroups = groupByMonth(paidHeads);

    const totalOutstanding = outstandingHeads.reduce((sum, fee) => {
      const amount = new Prisma.Decimal(fee.amount ?? 0);
      const paid = new Prisma.Decimal(fee.amount_paid ?? 0);
      return sum.add(amount.sub(paid));
    }, new Prisma.Decimal(0));

    const totalPaidThisYear = paidHeads
      .filter(fee => fee.academic_year === student.academic_year)
      .reduce((sum, fee) => sum.add(new Prisma.Decimal(fee.amount_paid ?? 0)), new Prisma.Decimal(0));

    let pendingFields: string[] = [];
    if (student.family_id) {
      const pendingReqs = await this.prisma.parent_change_requests.findMany({
        where: {
          family_id: student.family_id,
          status: 'PENDING',
        },
      });
      for (const req of pendingReqs) {
        const data = req.requested_data as Record<string, any>;
        if (
          data?.request_type === 'STUDENT_UPDATE' &&
          Number(data.student_cc) === student.cc &&
          data.changes &&
          typeof data.changes === 'object'
        ) {
          for (const key of Object.keys(data.changes)) {
            if (!pendingFields.includes(key)) {
              pendingFields.push(key);
            }
          }
        }
      }
    }

    return {
      student: {
        cc: student.cc,
        full_name: student.full_name,
        gr_number: student.gr_number,
        campus: student.campuses?.campus_name,
        class: student.classes?.description,
        section: student.sections?.description,
        house: student.houses?.house_name,
        house_color: student.houses?.house_color,
        photograph_url: student.photograph_url,
        dob: student.dob,
        gender: student.gender,
        enrollment_status: student.status,
        graduated_from_class: student.graduated_from_class?.description ?? null,
        graduated_at: student.graduated_at,
        pending_fields: pendingFields,
        pendingFields: pendingFields,
        guardians: student.student_guardians.map(sg => ({
          name: sg.guardians.full_name,
          relationship: sg.relationship,
          phone: sg.guardians.primary_phone,
        })),
      },
      outstanding: outstandingGroups,
      paid: paidGroups,
      summary: {
        total_outstanding: totalOutstanding.toNumber(),
        total_paid_this_year: totalPaidThisYear.toNumber(),
      },
    };
  }

  // ── Alumni portal (TAFSD-776) ─────────────────────────────────────────────

  /**
   * The graduate's alumni portal: a card, "Your years at TAFS" and the alumni
   * notices (the posts the main feed's rule gives a graduate: those naming
   * GRADUATED, and school-wide ones). 404 when the child did not graduate,
   * 403 ALUMNI_LOCKED while they still owe fees.
   */
  async getAlumniPortal(studentCc: number, familyId: number) {
    const departure = await departureOf(this.prisma, studentCc);
    if (departure?.kind !== 'ALUMNI') {
      throw new NotFoundException('The alumni portal is for graduates only');
    }
    if (departure.alumni_locked)
      throw new AlumniLockedException(departure.alumni_dues);

    const student = await this.prisma.students.findUnique({
      where: { cc: studentCc },
      select: {
        cc: true,
        full_name: true,
        gr_number: true,
        photograph_url: true,
        doa: true,
        status: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        academic_year: true,
        campuses: { select: { campus_name: true } },
      },
    });
    if (!student)
      throw new NotFoundException(`Student with CC ${studentCc} not found`);

    const [timeline, notices] = await Promise.all([
      this.alumniTimeline(studentCc, student.doa, departure),
      this.alumniNotices(student, familyId),
    ]);

    return {
      student_cc: studentCc,
      card: {
        full_name: student.full_name,
        initials: initialsOf(student.full_name),
        photograph_url: student.photograph_url,
        class_of: departure.graduated_year,
        graduated_class: departure.graduated_class,
        campus: student.campuses?.campus_name ?? null,
        gr_number: student.gr_number,
        graduated_on: departure.left_on,
      },
      timeline,
      notices,
    };
  }

  /**
   * Joined, each academic year with its class and attendance %, graduated.
   * Built from student_progression_periods; a year's attendance counts days
   * present or late out of days present, late or absent (excused days left out),
   * from the daily biometric record or, for roll-call classes, the roll records.
   */
  private async alumniTimeline(
    studentCc: number,
    doa: Date | null,
    departure: StudentDeparture,
  ) {
    const periods = await this.prisma.student_progression_periods.findMany({
      where: { student_cc: studentCc },
      orderBy: { valid_from: 'asc' },
      select: {
        academic_year: true,
        change_type: true,
        valid_from: true,
        valid_to: true,
        classes: { select: { description: true } },
        campuses: { select: { campus_name: true } },
      },
    });

    const day = (d: Date) => d.toISOString().slice(0, 10);
    const enrolled = periods.filter(
      (p) =>
        p.change_type !== 'GRADUATED' &&
        p.change_type !== 'LEFT' &&
        p.change_type !== 'EXPELLED',
    );
    const years = new Map<
      string,
      {
        academic_year: string;
        class_name: string | null;
        campus: string | null;
        from: Date;
        to: Date;
      }
    >();
    for (const p of enrolled) {
      const key = p.academic_year ?? 'unknown';
      const to = p.valid_to ?? new Date();
      const y = years.get(key);
      if (!y) {
        years.set(key, {
          academic_year: key,
          class_name: p.classes?.description ?? null,
          campus: p.campuses?.campus_name ?? null,
          from: p.valid_from,
          to,
        });
      } else {
        // The class they finished the year in.
        y.class_name = p.classes?.description ?? y.class_name;
        y.campus = p.campuses?.campus_name ?? y.campus;
        if (to > y.to) y.to = to;
      }
    }

    const rangeFrom = enrolled[0]?.valid_from ?? null;
    const rangeTo = departure.left_on
      ? new Date(`${departure.left_on}T23:59:59Z`)
      : new Date();
    const [daily, roll] = rangeFrom
      ? await Promise.all([
          this.prisma.attendance_student_daily.findMany({
            where: {
              student_cc: studentCc,
              date: { gte: rangeFrom, lte: rangeTo },
            },
            select: { date: true, status: true },
          }),
          this.prisma.attendance_roll_records.findMany({
            where: {
              student_cc: studentCc,
              attendance_roll_sessions: {
                session_date: { gte: rangeFrom, lte: rangeTo },
              },
            },
            select: {
              status: true,
              attendance_roll_sessions: { select: { session_date: true } },
            },
          }),
        ])
      : [[], []];
    const marks: { date: Date; status: string }[] = [
      ...daily.map((d) => ({ date: d.date, status: d.status as string })),
      ...roll.map((r) => ({
        date: r.attendance_roll_sessions.session_date,
        status: r.status as string,
      })),
    ];

    const percent = (from: Date, to: Date): number | null => {
      let attended = 0;
      let counted = 0;
      for (const m of marks) {
        if (m.date < from || m.date > to) continue;
        if (m.status === 'PRESENT' || m.status === 'LATE') attended++;
        if (
          m.status === 'PRESENT' ||
          m.status === 'LATE' ||
          m.status === 'ABSENT'
        )
          counted++;
      }
      return counted ? Math.round((attended / counted) * 1000) / 10 : null;
    };

    const joinedOn = doa ? day(doa) : rangeFrom ? day(rangeFrom) : null;
    const yearList = [...years.values()];
    return [
      ...(joinedOn
        ? [
            {
              kind: 'JOINED' as const,
              date: joinedOn,
              academic_year: yearList[0]?.academic_year ?? null,
              class_name: yearList[0]?.class_name ?? null,
              campus: yearList[0]?.campus ?? null,
              attendance_percent: null,
            },
          ]
        : []),
      ...yearList.map((y) => ({
        kind: 'YEAR' as const,
        date: day(y.from),
        academic_year: y.academic_year,
        class_name: y.class_name,
        campus: y.campus,
        attendance_percent: percent(y.from, y.to),
      })),
      {
        kind: 'GRADUATED' as const,
        date: departure.left_on,
        academic_year: yearList[yearList.length - 1]?.academic_year ?? null,
        class_name: departure.graduated_class,
        campus: yearList[yearList.length - 1]?.campus ?? null,
        attendance_percent: null,
      },
    ];
  }

  /** The posts a graduate sees: naming GRADUATED, or school-wide. Newest first, 30. */
  private async alumniNotices(
    student: {
      status: string;
      campus_id: number | null;
      class_id: number | null;
      section_id: number | null;
      academic_year: string | null;
    },
    familyId: number,
  ) {
    const match = noticePostWhereForChild(student);
    if (!match) return [];
    const posts = await this.prisma.notice_board_posts.findMany({
      where: {
        deleted_at: null,
        status: 'APPROVED',
        notification_only: false,
        student_ccs: { isEmpty: true },
        AND: [
          match,
          { OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
        ],
      },
      orderBy: { posted_at: 'desc' },
      take: 30,
      select: {
        id: true,
        title: true,
        body: true,
        media_urls: true,
        media_types: true,
        is_pinned: true,
        posted_at: true,
        student_statuses: true,
        post_reads: {
          where: { family_id: familyId },
          select: { read_at: true },
        },
      },
    });
    return posts.map(({ post_reads, student_statuses, ...p }) => ({
      ...p,
      for_alumni: student_statuses.includes('GRADUATED'),
      read_at: post_reads[0]?.read_at ?? null,
    }));
  }

  private getMonthLabel(month: number): string {
    const labels = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    return labels[month - 1] || 'Unknown';
  }

  /**
   * TAFSD-758 / 776: the child's departure, refusing a locked graduate's
   * records with 403 ALUMNI_LOCKED. Fees, chat and the profile never call this.
   */
  /** TAFSD-758: the child's departure (null while enrolled). */
  departureOfStudent(studentCc: number): Promise<StudentDeparture | null> {
    return departureOf(this.prisma, studentCc);
  }

  /**
   * The month's attendance. TAFSD-758: a departed child with a leaving date gets
   * only the days on or before it, and `left_on` so the calendar can mark it.
   *
   * TAFSD-776: a graduate with pending fees gets the same shape with no days,
   * plus `alumni_locked` and `alumni_dues`. No 403: builds from before this
   * change read an empty month instead of an error. Both fields are additive.
   */
  async getStudentAttendanceHistory(
    studentCc: number,
    monthStr: string,
    departure: StudentDeparture | null = null,
  ) {
    const history = await this.attendanceMonth(studentCc, monthStr);
    const leftOn = departure?.left_on ?? null;
    const locked = departure?.alumni_locked ?? false;
    return {
      ...history,
      left_on: leftOn,
      alumni_locked: locked,
      alumni_dues: locked ? departure!.alumni_dues : 0,
      days: locked
        ? []
        : history.days.filter((d: { date: string }) =>
            isOnOrBeforeLeaving(d.date, leftOn),
          ),
    };
  }

  private async attendanceMonth(studentCc: number, monthStr: string) {
    if (!monthStr || !/^\d{4}-\d{2}$/.test(monthStr)) {
      throw new Error('Invalid month format. Expected YYYY-MM');
    }

    const [year, month] = monthStr.split('-').map(Number);
    const dateFrom = new Date(Date.UTC(year, month - 1, 1));
    const dateTo = new Date(Date.UTC(year, month, 0)); // last day of month

    const student = await this.prisma.students.findUnique({
      where: { cc: studentCc },
      select: { campus_id: true, class_id: true, section_id: true },
    });

    if (await this.isRollCallClass(student?.class_id ?? null)) {
      return this.getStudentRollCallHistory(studentCc, student!, dateFrom, dateTo, monthStr);
    }

    const [schedules, policySets] = student?.campus_id != null
      ? await Promise.all([
          this.prisma.class_check_in_schedules.findMany({
            where: {
              class_id: student.class_id ?? undefined,
              campus_id: student.campus_id,
              effective_from: { lte: dateTo },
            },
            orderBy: { effective_from: 'desc' },
            include: SCHEDULE_WITH_DAYS_INCLUDE,
          }),
          this.prisma.hr_policy_sets.findMany({
            where: {
              campus_id: student.campus_id,
              effective_from: { lte: dateTo },
            },
            orderBy: { effective_from: 'desc' },
            include: { hr_policy_rules: true },
          }),
        ])
      : [[], []];

    const [scans, records] = await Promise.all([
      this.prisma.zk_attendance_scans.findMany({
        where: {
          student_cc: studentCc,
          person_type: 'STUDENT',
          is_duplicate: false,
          attendance_date: { gte: dateFrom, lte: dateTo },
        },
        orderBy: { scan_time: 'asc' },
      }),
      this.prisma.attendance_student_daily.findMany({
        where: { student_cc: studentCc, date: { gte: dateFrom, lte: dateTo } },
      }),
    ]);

    const calendarMap =
      student?.campus_id != null
        ? await this.calendarResolver.loadStudentCalendarMap(
            student.campus_id,
            student.class_id,
            student.section_id,
            dateFrom,
            dateTo,
          )
        : new Map();

    const scansByDate = new Map<string, any[]>();
    for (const scan of scans) {
      const key = scan.attendance_date.toISOString().slice(0, 10);
      const bucket = scansByDate.get(key);
      if (bucket) bucket.push(scan);
      else scansByDate.set(key, [scan]);
    }
    const recordMap = new Map(records.map((r) => [r.date.toISOString().slice(0, 10), r]));

    const todayKey = getTodayKeyKarachi();
    const days: any[] = [];
    for (let d = new Date(dateFrom); d <= dateTo; d.setUTCDate(d.getUTCDate() + 1)) {
      const key = d.toISOString().slice(0, 10);
      const record = recordMap.get(key) ?? null;
      const dayScans = scansByDate.get(key) ?? [];
      const resolved = calendarMap.get(key) ?? {
        isWorkingDay: d.getUTCDay() !== 0 && d.getUTCDay() !== 6,
        dayType: d.getUTCDay() === 0 || d.getUTCDay() === 6 ? 'WEEKEND' : null,
        description: null,
        source: 'DEFAULT',
      };

      const { holiday_type, holiday_description } = this.calendarResolver.toHolidayDisplay(resolved);

      // Resolve the pairing's policy in memory. The intermediate time is what
      // decides whether a punch is an arrival or a departure — never sent to
      // the app, only used here to pair the day up the same way the ingest
      // pipeline stored it.
      const { expectedCheckIn, intermediateTime } =
        this.policyResolver.resolveStudentCheckInPolicyFromCache(
          student?.class_id ?? null,
          student?.campus_id ?? null,
          d,
          schedules,
          policySets,
        );

      const sessions = buildStudentSessions(resolveStudentDayPunches(dayScans, intermediateTime));

      const hasCheckIn = !!record?.check_in_at || dayScans.length > 0;
      const status = resolveStudentAttendanceStatus({
        dateKey: key,
        todayKey,
        isWorkingDay: resolved.isWorkingDay,
        recordStatus: record?.status ?? null,
        recordSource: record?.source ?? null,
        hasCheckIn,
        checkInAt: record?.check_in_at ?? dayScans[0]?.scan_time ?? null,
        expectedCheckIn,
      });

      // Fallback for older mobile app builds (e.g. current iOS App Store builds before
      // nullable clock_in) where `s['clock_in'] as String` throws a TypeError
      // when clock_in is null and crashes the entire month with
      // "Something went wrong. Please try again." Fall back to clock_out so
      // older apps do not crash on departure-only punch days.
      const safeSessions = sessions.map((s) => ({
        clock_in: s.clock_in ?? s.clock_out,
        clock_out: s.clock_out,
      }));

      days.push({
        date: key,
        status,
        sessions: safeSessions,
        holiday_type: resolved.isWorkingDay
          ? null
          : holiday_type ?? (status === RollRecordStatus.EXCUSED ? resolved.dayType ?? 'HOLIDAY' : null),
        holiday_description: resolved.isWorkingDay ? null : holiday_description ?? resolved.description,
      });
    }

    return {
      student_cc: studentCc,
      month: monthStr,
      mode: 'BIOMETRIC_DAILY',
      timings: await this.resolveParentVisibleTimings(student, dateTo),
      days,
    };
  }

  /**
   * The school-day timings the parent app shows in its calendar tab.
   *
   * Start and end only. The intermediate time is an internal punch-direction
   * threshold and must never leave the back office — it is not in this shape
   * at all, so it cannot be leaked by a careless spread further down.
   *
   * Resolved for today when the requested month has not finished, and for the
   * month's last day otherwise, so a past month shows the timings that actually
   * applied to it rather than whatever is current.
   */
  private async resolveParentVisibleTimings(
    student: { campus_id: number | null; class_id: number | null } | null,
    dateTo: Date,
  ): Promise<{
    start_time: string;
    end_time: string | null;
    effective_from: string;
    /** TAFSD-385: last day of temporary timings; normal timings resume the day after. */
    effective_to: string | null;
    /** Weekdays that run to different times — Friday, at TAFS. */
    days: { day_of_week: number; start_time: string; end_time: string | null }[];
  } | null> {
    if (student?.campus_id == null || student.class_id == null) return null;

    const today = new Date();
    const asOfMs = Math.min(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()),
      dateTo.getTime(),
    );

    const schedule = await this.prisma.class_check_in_schedules.findFirst({
      where: {
        campus_id: student.campus_id,
        class_id: student.class_id,
        effective_from: { lte: new Date(asOfMs) },
        ...scheduleNotEndedWhere(new Date(asOfMs)),
      },
      orderBy: { effective_from: 'desc' },
      select: {
        expected_check_in: true,
        end_time: true,
        effective_from: true,
        effective_to: true,
        // Only the parent-visible pair. intermediate_time is not selected at
        // all, so it cannot reach the app by accident.
        class_check_in_schedule_days: {
          select: { day_of_week: true, expected_check_in: true, end_time: true },
          orderBy: { day_of_week: 'asc' },
        },
      },
    });
    if (!schedule) return null;

    const hhmm = (d: Date) => d.toISOString().slice(11, 16);
    return {
      start_time: hhmm(schedule.expected_check_in),
      end_time: schedule.end_time ? hhmm(schedule.end_time) : null,
      effective_from: schedule.effective_from.toISOString().slice(0, 10),
      effective_to: schedule.effective_to ? schedule.effective_to.toISOString().slice(0, 10) : null,
      days: schedule.class_check_in_schedule_days.map((d) => ({
        day_of_week: d.day_of_week,
        start_time: hhmm(d.expected_check_in),
        end_time: d.end_time ? hhmm(d.end_time) : null,
      })),
    };
  }

  /** Fallback IDs used only when no class_attendance_modes rows exist yet
   * (mirrors roll-sessions.service.ts's DEFAULT_ROLL_CALL_CLASS_IDS). */
  private async isRollCallClass(classId: number | null): Promise<boolean> {
    if (classId == null) return false;
    const mode = await this.prisma.class_attendance_modes.findUnique({
      where: { class_id: classId },
    });
    if (mode) return mode.mode === 'ROLL_CALL_SESSION';
    return [20, 21].includes(classId);
  }

  /** Attendance history for AS/A2-style roll-call classes: each day's
   * scheduled periods (from the student's teaching-group enrollments)
   * annotated with that day's actual roll-call status, if taken.
   *
   * TAFSD-787: plus every lesson the child was marked in that today's timetable
   * doesn't place there, because they dropped the subject, left, or the
   * timetable moved.
   *
   * TAFSD-790: a Saturday is a school day when the child has a lesson on it. */
  private async getStudentRollCallHistory(
    studentCc: number,
    student: { campus_id: number | null; class_id: number | null; section_id: number | null },
    dateFrom: Date,
    dateTo: Date,
    monthStr: string,
  ) {
    const weekly = await this.teachingGroups.getStudentWeeklySlots(studentCc);
    const slotsByDay = new Map<number, typeof weekly.blocks>();
    for (const slot of weekly.blocks) {
      const list = slotsByDay.get(slot.day_of_week) ?? [];
      list.push(slot);
      slotsByDay.set(slot.day_of_week, list);
    }

    const groupIds = [...new Set(weekly.blocks.map((b) => b.teaching_group_id))].filter(
      (id): id is number => id != null,
    );
    const sessions = await this.prisma.attendance_roll_sessions.findMany({
      where: {
        session_date: { gte: dateFrom, lte: dateTo },
        OR: [
          { teaching_group_id: { in: groupIds } },
          { attendance_roll_records: { some: { student_cc: studentCc } } },
        ],
      },
      include: {
        attendance_roll_records: { where: { student_cc: studentCc } },
        // Subject/teacher as they stood when this session was recorded —
        // preferred over the live weekly-schedule lookup below so a later
        // timetable edit or teaching-group reassignment can't relabel a
        // day that's already happened. Null on pre-snapshot rows, which
        // fall back to the live lookup same as a day with no session yet.
        subjects: { select: { id: true, name: true, code: true } },
        employee_profiles: { select: { id: true, full_name: true } },
        teaching_groups: {
          select: {
            subjects: { select: { id: true, name: true, code: true } },
            employee_profiles: { select: { id: true, full_name: true } },
          },
        },
      },
    });
    type Session = (typeof sessions)[number];
    const dateOf = (s: Session) => s.session_date.toISOString().slice(0, 10);
    const isMarked = (s: Session) => s.attendance_roll_records.length > 0;
    const sessionByKey = new Map<string, Session>();
    for (const s of sessions) {
      const key = `${dateOf(s)}|${s.teaching_group_id}|${s.period}`;
      const held = sessionByKey.get(key);
      // A group can meet twice in one period: keep the one the child was marked in.
      if (!held || !isMarked(held) || isMarked(s)) sessionByKey.set(key, s);
    }
    const markedByDate = new Map<string, Session[]>();
    for (const s of sessions.filter(isMarked)) {
      markedByDate.set(dateOf(s), [...(markedByDate.get(dateOf(s)) ?? []), s]);
    }
    const bells = await this.classPeriods.resolveMany(
      sessions
        .filter(isMarked)
        .map((s) => ({ campus_id: s.campus_id, class_id: s.class_id, block_number: s.period })),
    );
    const outcomeOf = (s: Session | undefined) => ({
      status:
        s?.status === 'SKIPPED'
          ? 'SKIPPED'
          : (s?.attendance_roll_records[0]?.status ?? 'NOT_MARKED'),
      skip_reason: s?.status === 'SKIPPED' ? s.skip_reason : null,
    });

    const calendarMap =
      student.campus_id != null
        ? await this.calendarResolver.loadStudentCalendarMap(
            student.campus_id,
            student.class_id,
            student.section_id,
            dateFrom,
            dateTo,
          )
        : new Map();

    const days: any[] = [];
    for (let d = new Date(dateFrom); d <= dateTo; d.setUTCDate(d.getUTCDate() + 1)) {
      const key = d.toISOString().slice(0, 10);
      const resolved = calendarMap.get(key) ?? {
        isWorkingDay: d.getUTCDay() !== 0 && d.getUTCDay() !== 6,
        dayType: d.getUTCDay() === 0 || d.getUTCDay() === 6 ? 'WEEKEND' : null,
        description: null,
        source: 'DEFAULT',
      };
      const { holiday_type, holiday_description } = this.calendarResolver.toHolidayDisplay(resolved);

      const open = isRollCallWorkingDay(resolved, d);
      const daySlots = open ? slotsByDay.get(d.getUTCDay()) ?? [] : [];
      const placed = new Set<number>();
      const scheduled = daySlots.map((slot) => {
        const session = sessionByKey.get(`${key}|${slot.teaching_group_id}|${slot.block_number}`);
        if (session) placed.add(session.id);
        return {
          block_number: slot.block_number,
          start_time: slot.start_time,
          end_time: slot.end_time,
          label: slot.label,
          subject: session?.subjects ?? slot.subject,
          teacher: session?.employee_profiles ?? slot.teacher,
          room: slot.room,
          ...outcomeOf(session),
        };
      });
      const unplaced = (open ? markedByDate.get(key) ?? [] : [])
        .filter((s) => !placed.has(s.id))
        .map((s) => {
          const bell = bells.get(`${s.campus_id}:${s.class_id}:${s.period}`);
          return {
            block_number: s.period,
            start_time: bell?.start_time ?? null,
            end_time: bell?.end_time ?? null,
            label: bell?.label ?? null,
            subject: s.subjects ?? s.teaching_groups?.subjects ?? null,
            teacher: s.employee_profiles ?? s.teaching_groups?.employee_profiles ?? null,
            room: null,
            ...outcomeOf(s),
          };
        });
      const periods = [...scheduled, ...unplaced].sort((a, b) => a.block_number - b.block_number);
      const isSchoolDay = resolved.isWorkingDay || periods.length > 0;

      // Day-level rollup so the existing calendar month-grid (built around
      // one status per day) keeps working unchanged. Present in one lesson is
      // a day at school, even when another has no mark: the parent app draws
      // EXCUSED as a holiday.
      let status: string | null = null;
      if (periods.length > 0) {
        if (periods.some((p) => p.status === 'ABSENT')) status = 'ABSENT';
        else if (periods.some((p) => p.status === 'LATE')) status = 'LATE';
        else if (periods.some((p) => p.status === 'PRESENT')) status = 'PRESENT';
        else if (periods.every((p) => p.status === 'NOT_MARKED')) status = null;
        else status = 'EXCUSED';
      }

      days.push({
        date: key,
        status,
        periods,
        holiday_type: isSchoolDay ? null : holiday_type,
        holiday_description: isSchoolDay ? null : holiday_description ?? resolved.description,
      });
    }

    return {
      student_cc: studentCc,
      month: monthStr,
      mode: 'ROLL_CALL_SESSION',
      timings: await this.resolveParentVisibleTimings(student, dateTo),
      days,
    };
  }
}

/** "Ayesha Khan Siddiqui" -> "AS": first and last word. */
export function initialsOf(name: string | null | undefined): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const first = words[0][0] ?? '';
  const last = words.length > 1 ? (words[words.length - 1][0] ?? '') : '';
  return (first + last).toUpperCase();
}
