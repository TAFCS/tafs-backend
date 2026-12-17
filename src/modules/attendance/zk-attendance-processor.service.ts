import { isDepartureStatus } from '../../constants/student-return-mode.constant';
import { ConflictException, Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import {
  attendance_student_daily,
  AttendanceSource,
  DevicePersonType,
  ExpectedTimeSource,
  Prisma,
  RollRecordStatus,
  ScanDirection,
  StaffAttendanceStatus,
  zk_attendance_scans,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { FcmService } from '../../common/fcm/fcm.service';
import { CalendarDayResolverService } from '../hr/calendar/calendar-day-resolver.service';
import {
  AttendancePolicyResolverService,
  SCHEDULE_WITH_DAYS_INCLUDE,
} from './attendance-policy-resolver.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ChatGateway } from '../chat/chat.gateway';
import { resolveTemplate, isTemplateDisabled } from '../../utils/notification-templates.util';
import { EmployeeNoticeBoardService } from '../employee-notice-board/employee-notice-board.service';
import { personDayKey, resolvePersonRef } from './device-mapping-resolution.util';
import { Coral9AttendanceWriterService } from './coral9-attendance-writer.service';
import {
  resolveStudentDayPunches,
  nextStudentDirection,
  shouldAnnouncePunch,
  type StudentDayPunches,
} from './student-punch-direction.util';
import { buildAttendanceActivityNote, formatPunchTime } from './attendance-activity-note.util';
import { NonEnrolledScansService } from './non-enrolled-scans/non-enrolled-scans.service';

const DEDUP_WINDOW_MS = 2 * 60 * 1000; // accidental double-tap / device retry window
const LIVE_THRESHOLD_MS = 10 * 60 * 1000; // scans older than this on arrival are backfill, not live

/**
 * Pseudo-device serial for gate-desk check-ins punched by a staff member in the
 * webapp rather than by a real ZKTeco unit. Manual punches ride the same
 * zk_attendance_scans pipeline (sequence, day segments, timeline, parent
 * notifications) so a student with no biometric enrolment is handled exactly
 * like one who scanned — this SN is what tells the two apart afterwards.
 */
export const MANUAL_DEVICE_SN = 'MANUAL';

/** Gate-desk punches may flip a default ABSENT mark to present; other manual/system marks stay protected. */
function isDailyRecordPunchProtected(existing: attendance_student_daily | null): boolean {
  if (!existing) return false;
  if (existing.source === AttendanceSource.LEAVE) return true;
  if (existing.source === AttendanceSource.BIOMETRIC) return false;
  if (existing.source === AttendanceSource.MANUAL || existing.source === AttendanceSource.SYSTEM) {
    return existing.status !== RollRecordStatus.ABSENT;
  }
  return false;
}

/**
 * Kill switch for student LATE marking, paused campus-wide by request. While
 * false, every student check-in classifies as PRESENT regardless of expected
 * check-in time or grace period. Flip back to true to restore lateness
 * classification. Must stay in sync with the matching flag in
 * student-attendance-status.util.ts's resolveStudentAttendanceStatus, which
 * independently re-derives LATE at read time for rows with no stored status.
 */
export const STUDENT_LATE_MARKING_ENABLED = false;

/** Cap concurrent ATTLOG ingest so a device backfill cannot exhaust the Prisma pool. */
const MAX_CONCURRENT_PUSH_PROCESS = 2;

interface ParsedAttLogRow {
  pin: string;
  scanTime: Date;
  status?: string;
  verify?: string;
  workCode?: string;
}

export interface DaySegment {
  checkInAt: Date | null;
  checkOutAt: Date | null;
  lastScanAt: Date | null;
  scanCount: number;
  /**
   * Direction of the day's LAST punch, and whether it is worth telling the
   * parent about.
   *
   * These used to be re-derived from scanCount parity by the caller, which only
   * worked because every punch flipped the state. Under the student rule a
   * punch's meaning depends on the clock, not the count (a 2nd morning tap is
   * another IN, a lone afternoon tap is an OUT), so the resolver that decided it
   * hands the answer up rather than letting the caller guess again.
   *
   * Null when the day has no punches.
   */
  lastDirection: ScanDirection | null;
  announceLast: boolean;
  /** Punches exist but none is an arrival — see StudentDayPunches.checkOutOnly. */
  checkOutOnly: boolean;
}

/** A day with nothing in it. */
const EMPTY_DAY_SEGMENT: DaySegment = {
  checkInAt: null,
  checkOutAt: null,
  lastScanAt: null,
  scanCount: 0,
  lastDirection: null,
  announceLast: false,
  checkOutOnly: false,
};

/**
 * Fold resolved punches into the DaySegment shape the daily upserts consume.
 * Staff pass a null intermediate time, which is exactly legacy parity.
 */
function toDaySegment(resolved: StudentDayPunches): DaySegment {
  const last = resolved.directions.length - 1;
  return {
    checkInAt: resolved.checkInAt,
    checkOutAt: resolved.checkOutAt,
    lastScanAt: resolved.lastScanAt,
    scanCount: resolved.scanCount,
    lastDirection: last >= 0 ? resolved.directions[last] : null,
    announceLast: shouldAnnouncePunch(resolved, last),
    checkOutOnly: resolved.checkOutOnly,
  };
}

/**
 * What happened to a person's daily attendance row during a recompute.
 * SKIPPED_* values mean the row was deliberately left alone.
 */
export type DayAction =
  | 'UPSERTED'
  | 'CLEARED'
  | 'NOOP'
  | 'SKIPPED_PROTECTED_SOURCE'
  | 'SKIPPED_NON_WORKING_DAY'
  | 'SKIPPED_NO_CAMPUS';

export interface DayRecomputeOutcome {
  personType: DevicePersonType;
  employeeId: number | null;
  studentCc: number | null;
  date: Date;
  scanCountBefore: number;
  scanCountAfter: number;
  statusBefore: string | null;
  statusAfter: string | null;
  action: DayAction;
}

/**
 * Guards the person-scoped scan queries. Without this, a null id builds
 * `where: { person_type: 'STAFF', employee_id: null }` — which matches every
 * unattributed scan that day and would renumber all of them under one person.
 */
export function assertPersonId(
  personType: DevicePersonType,
  employeeId: number | null,
  studentCc: number | null,
): void {
  if (personType === DevicePersonType.STAFF && employeeId == null) {
    throw new Error('STAFF day recompute requires a non-null employee_id');
  }
  if (personType === DevicePersonType.STUDENT && studentCc == null) {
    throw new Error('STUDENT day recompute requires a non-null student_cc');
  }
}

/** personDayKey with the person fields spread, for callers that don't hold a PersonRef. */
function segmentKey(
  personType: DevicePersonType,
  employeeId: number | null,
  studentCc: number | null,
  date: Date,
): string {
  return personDayKey({ person_type: personType, employee_id: employeeId, student_cc: studentCc }, date)!;
}

export type NotificationSkipReason =
  | 'unmapped_pin'
  | 'duplicate_scan'
  | 'not_live'
  | 'no_direction'
  | 'repeat_arrival'
  | 'no_family_id'
  | 'no_user_account';

export interface ScanProcessResult {
  scanId: number;
  notified: boolean;
  skipReason?: NotificationSkipReason;
}

export interface ProcessPushOptions {
  /** Simulate-scan and other deliberate test paths — always notify when possible. */
  forceNotify?: boolean;
}

/**
 * Turns raw ZKTeco ADMS pushes (already logged verbatim to zk_push_logs) into
 * attendance records. Staff don't select Check-In/Check-Out/Break on the device —
 * they just scan — so direction (IN/OUT) is inferred purely from scan order per
 * person per day: 1st scan = IN (check-in), 2nd = OUT, 3rd = IN, etc. The first IN
 * is check-in, the most recent OUT is the running check-out time, and any IN/OUT
 * pairs in between are breaks (fully derived, nothing stored separately).
 */
@Injectable()
export class ZkAttendanceProcessorService {
  private readonly logger = new Logger(ZkAttendanceProcessorService.name);

  /** In-flight ATTLOG processors + waiters. See MAX_CONCURRENT_PUSH_PROCESS. */
  private activePushProcessors = 0;
  private readonly pushWaiters: Array<() => void> = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcmService: FcmService,
    private readonly calendarResolver: CalendarDayResolverService,
    private readonly policyResolver: AttendancePolicyResolverService,
    private readonly auditLogs: AuditLogsService,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
    private readonly employeeNoticeBoard: EmployeeNoticeBoardService,
    private readonly coral9Writer: Coral9AttendanceWriterService,
    private readonly nonEnrolledScans?: NonEnrolledScansService,
  ) {}

  /**
   * Per-run memo for the campus/class/section lookup the daily upserts need.
   * A rebuild touches the same one or two people across every affected day, so
   * without this the same row is re-read once per day. Opt-in and explicitly
   * scoped — ingest never enables it, so a long-lived cache can't go stale.
   */
  private personCache:
    | Map<
        string,
        | {
            campus_id: number | null;
            class_id: number | null;
            section_id: number | null;
            full_name?: string | null;
            employee_code?: string | null;
          }
        | null
      >
    | null = null;

  beginBatch(): void {
    this.personCache = new Map();
  }

  endBatch(): void {
    this.personCache = null;
  }

  private async loadStaffRecord(employeeId: number) {
    const key = `S:${employeeId}`;
    const cached = this.personCache?.get(key);
    if (cached !== undefined) return cached;
    const row = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { campus_id: true, full_name: true, employee_code: true },
    });
    const value = row
      ? {
          campus_id: row.campus_id,
          class_id: null,
          section_id: null,
          full_name: row.full_name,
          employee_code: row.employee_code,
        }
      : null;
    this.personCache?.set(key, value);
    return value;
  }

  private async loadStudentRecord(studentCc: number) {
    const key = `T:${studentCc}`;
    const cached = this.personCache?.get(key);
    if (cached !== undefined) return cached;
    const row = await this.prisma.students.findUnique({
      where: { cc: studentCc },
      select: { campus_id: true, class_id: true, section_id: true, full_name: true },
    });
    this.personCache?.set(key, row ?? null);
    return row ?? null;
  }

  async processPush(
    payload: {
      sn: string;
      query: Record<string, string>;
      body: string;
      pushLogId: number | null;
    },
    options?: ProcessPushOptions,
  ): Promise<ScanProcessResult[]> {
    await this.acquirePushSlot();
    try {
      const table = (payload.query['table'] ?? payload.query['Table'] ?? '').toUpperCase();

      if (table === 'ATTLOG') {
        return await this.processAttLog(payload.sn, payload.body, payload.pushLogId, options);
      }
      if (table === 'OPERLOG') {
        await this.processOperLog(payload.sn, payload.body);
      }
      // Other table types (USERINFO, BIOPHOTO, etc.) are already captured raw in
      // zk_push_logs by ZkPushService — no further action needed.
      return [];
    } finally {
      this.releasePushSlot();
    }
  }

  private acquirePushSlot(): Promise<void> {
    if (this.activePushProcessors < MAX_CONCURRENT_PUSH_PROCESS) {
      this.activePushProcessors += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.pushWaiters.push(() => {
        this.activePushProcessors += 1;
        resolve();
      });
    });
  }

  private releasePushSlot(): void {
    this.activePushProcessors = Math.max(0, this.activePushProcessors - 1);
    const next = this.pushWaiters.shift();
    if (next) next();
  }

  private async processAttLog(
    sn: string,
    body: string,
    pushLogId: number | null,
    options?: ProcessPushOptions,
  ): Promise<ScanProcessResult[]> {
    const rows = this.parseAttLogLines(body);
    const now = new Date();
    const results: ScanProcessResult[] = [];

    // Memoize the person and policy lookups for the duration of this push.
    //
    // A push carries a batch of scans, and resolving a student's punch
    // direction needs their campus+class pairing — which upsertStudentDaily
    // then resolves again for the expected check-in. Unmemoized that is two
    // students reads, two schedule reads and two hr_policy_sets reads (a join)
    // per scan, against a remote database. The policy-set read fires on every
    // scan of a class with no schedule row, which is the common case.
    //
    // Scoped to one push and released in `finally`, so the staleness the
    // caches are opt-in to avoid can't happen: a student's campus, class or
    // schedule cannot change inside a single request. Same contract
    // ZkScanResolutionService uses around a rebuild.
    this.beginBatch();
    this.policyResolver.beginBatch();
    try {
      for (const row of rows) {
        try {
          const result = await this.processOneScan(
            {
              sn,
              pin: row.pin,
              scanTime: row.scanTime,
              status: row.status,
              verify: row.verify,
              workCode: row.workCode,
              pushLogId,
              now,
            },
            options,
          );
          if (result) results.push(result);
        } catch (err: any) {
          this.logger.error(`Failed to process scan (pin=${row.pin}, sn=${sn}): ${err.message}`);
        }
      }
    } finally {
      this.endBatch();
      this.policyResolver.endBatch();
    }

    return results;
  }

  private parseAttLogLines(body: string): ParsedAttLogRow[] {
    const rows: ParsedAttLogRow[] = [];
    const DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

    for (const line of body.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)) {
      const fields = line.split('\t');

      // ADMS v1 / LogIDFunOn=0: PIN\tDateTime\tStatus\tVerify\tWorkCode
      // ADMS v2 / LogIDFunOn=1: LogID\tPIN\tDateTime\tStatus\tVerify\tWorkCode
      // Distinguish by checking which field position contains the datetime string.
      let pin: string, dateTimeStr: string, status: string, verify: string, workCode: string;
      if (fields.length >= 3 && DATETIME_RE.test(fields[2])) {
        // LogIDFunOn=1 — field[0] is LogID, skip it
        [, pin, dateTimeStr, status, verify, workCode] = fields;
      } else {
        [pin, dateTimeStr, status, verify, workCode] = fields;
      }

      const scanTime = this.parseDeviceDateTime(dateTimeStr);
      if (pin && scanTime) {
        rows.push({ pin, scanTime, status, verify, workCode });
      }
    }
    return rows;
  }

  // "YYYY-MM-DD HH:MM:SS" device-local wall clock -> stored as a naive timestamp
  // (Date.UTC preserves the literal numbers regardless of server process TZ),
  // matching the convention used for employee_profiles.reporting_time/leaving_time.
  private parseDeviceDateTime(s: string): Date | null {
    const m = s?.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
    if (!m) return null;
    const [, y, mo, d, h, mi, se] = m;
    return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +se));
  }

  // OPERLOG enrollment lines look like: "USER PIN=16\tName=Ali Khan\tPri=0\t..."
  // Used only to suggest names to admins mapping unmapped PINs.
  private async processOperLog(sn: string, body: string): Promise<void> {
    const rows = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((line) => {
        const fields: Record<string, string> = {};
        for (const token of line.split(/\s+/)) {
          const eq = token.indexOf('=');
          if (eq > 0) fields[token.slice(0, eq)] = token.slice(eq + 1);
        }
        return { pin: fields['PIN'], name: fields['Name'] };
      })
      .filter((r) => !!r.pin);

    for (const row of rows) {
      try {
        await this.prisma.zk_pin_name_hints.upsert({
          where: { device_sn_device_pin: { device_sn: sn, device_pin: row.pin } },
          create: { device_sn: sn, device_pin: row.pin, suggested_name: row.name ?? null },
          update: { suggested_name: row.name ?? undefined },
        });
      } catch (err: any) {
        this.logger.error(`Failed to upsert PIN name hint (pin=${row.pin}, sn=${sn}): ${err.message}`);
      }
    }
  }

  private startOfUTCDay(d: Date): Date {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }

  // Converts a real instant to its Asia/Karachi wall-clock components expressed
  // as a Date.UTC value — the same naive-local convention used for scanTime.
  private toNaiveLocalMs(d: Date): number {
    const p = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Karachi',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(d)
      .reduce<Record<string, string>>((acc, part) => { acc[part.type] = part.value; return acc; }, {});
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  }

  private scanDirectionFromSegment(seg: DaySegment): ScanDirection | null {
    return seg.lastDirection;
  }

  /**
   * The internal threshold for this student's campus+class pairing on this day,
   * or null when the pairing has none (legacy parity).
   *
   * Resolved for the day being recomputed, never for today: a rebuild of last
   * month must decide those punches with the schedule that was in effect then,
   * which is what effective_from is for.
   */
  private async resolveStudentIntermediate(studentCc: number, date: Date): Promise<Date | null> {
    const student = await this.loadStudentRecord(studentCc);
    if (student?.campus_id == null) return null;
    const policy = await this.policyResolver.resolveStudentCheckInPolicy(
      student.class_id,
      student.campus_id,
      date,
    );
    return policy.intermediateTime;
  }

  private async processOneScan(
    input: {
      sn: string;
      pin: string;
      scanTime: Date;
      status?: string;
      verify?: string;
      workCode?: string;
      pushLogId: number | null;
      now: Date;
    },
    options?: ProcessPushOptions,
  ): Promise<ScanProcessResult | undefined> {
    const attendanceDate = this.startOfUTCDay(input.scanTime);

    const mapping = await this.prisma.device_user_mappings.findUnique({
      where: { device_sn_device_pin: { device_sn: input.sn, device_pin: input.pin } },
    });

    // Shared with re-resolution (ZkScanResolutionService) so the two can never
    // derive identity differently — if they did, a rebuild would create drift.
    const { person_type: personType, employee_id: employeeId, student_cc: studentCc } =
      resolvePersonRef(mapping);

    // Soft dedup: a scan within DEDUP_WINDOW_MS of this person's last accepted scan
    // (any device) doesn't toggle the sequence — accidental double-tap / retry.
    let isDuplicate = false;
    if (personType) {
      const last = await this.prisma.zk_attendance_scans.findFirst({
        where: {
          person_type: personType,
          ...(personType === 'STAFF' ? { employee_id: employeeId } : { student_cc: studentCc }),
          is_duplicate: false,
        },
        orderBy: { scan_time: 'desc' },
      });
      if (last && Math.abs(input.scanTime.getTime() - last.scan_time.getTime()) < DEDUP_WINDOW_MS) {
        isDuplicate = true;
      }
    }

    // scanTime is a naive-local (PKT) timestamp stored via Date.UTC, so compare
    // against now expressed in the same naive-local space, not real UTC.
    const isLive = Math.abs(input.scanTime.getTime() - this.toNaiveLocalMs(input.now)) < LIVE_THRESHOLD_MS;

    let scanRow: zk_attendance_scans;
    try {
      scanRow = await this.prisma.zk_attendance_scans.create({
        data: {
          device_sn: input.sn,
          device_pin: input.pin,
          person_type: personType ?? undefined,
          employee_id: employeeId ?? undefined,
          student_cc: studentCc ?? undefined,
          scan_time: input.scanTime,
          attendance_date: attendanceDate,
          verify_mode: input.verify,
          device_status: input.status,
          work_code: input.workCode,
          is_duplicate: isDuplicate,
          is_live: isLive,
          zk_push_log_id: input.pushLogId ?? undefined,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return; // exact duplicate (device_sn, device_pin, scan_time) already processed
      }
      throw err;
    }

    // Coral9 forwarding. Deliberately above the unmapped-PIN return: Coral9's
    // staff are not TAFS employees, so most of these PINs resolve to no person
    // here and would never reach the code below. Skipped for duplicates
    // (double-tap) and for backfill, so a device reconnecting after downtime
    // doesn't replay weeks of stale punches at Coral9 in one burst — Coral9's
    // own debounce also folds any that get through.
    if (!isDuplicate && isLive) {
      void this.coral9Writer.forward(input.sn, input.pin, input.scanTime);
    }

    if (!personType || isDuplicate) return; // unmapped PIN or accidental double-scan: stop here

    // TAFSD-556: a student who is no longer enrolled still gets processed
    // exactly as before; this only records a flag beside the scan.
    if (personType === DevicePersonType.STUDENT && studentCc != null) {
      await this.flagIfNotEnrolled(scanRow, studentCc);
    }

    const seg = await this.recomputeDaySequence(personType, employeeId, studentCc, attendanceDate);

    if (personType === DevicePersonType.STAFF) {
      await this.upsertStaffDaily(employeeId!, attendanceDate, seg);

      const staffScanDirection = this.scanDirectionFromSegment(seg);
      const staffShouldNotify = (isLive || options?.forceNotify) && staffScanDirection;
      if (!staffShouldNotify) {
        const skipReason: NotificationSkipReason = !staffScanDirection ? 'no_direction' : 'not_live';
        this.logger.debug(
          `Notification skipped for employee ${employeeId} (scan ${scanRow.id}): ${skipReason}`,
        );
        return { scanId: scanRow.id, notified: false, skipReason };
      }

      const staffNotified = await this.sendStaffScanNotification(employeeId!, scanRow, staffScanDirection);
      if (staffNotified) {
        await this.prisma.zk_attendance_scans.update({
          where: { id: scanRow.id },
          data: { notified_at: new Date() },
        });
        return { scanId: scanRow.id, notified: true };
      }

      this.logger.warn(
        `Notification skipped for employee ${employeeId} (scan ${scanRow.id}): no_user_account`,
      );
      return { scanId: scanRow.id, notified: false, skipReason: 'no_user_account' };
    }

    const scanDirection = this.scanDirectionFromSegment(seg);
    await this.upsertStudentDaily(studentCc!, attendanceDate, seg);

    // announceLast is false for the 2nd, 3rd … tap before the cut-off: the
    // child is already in, so only the first of those tells the parent anything.
    const shouldNotify = (isLive || options?.forceNotify) && scanDirection && seg.announceLast;
    if (!shouldNotify) {
      const skipReason: NotificationSkipReason = !scanDirection
        ? 'no_direction'
        : !seg.announceLast
          ? 'repeat_arrival'
          : 'not_live';
      this.logger.debug(
        `Notification skipped for student ${studentCc} (scan ${scanRow.id}): ${skipReason}`,
      );
      return { scanId: scanRow.id, notified: false, skipReason };
    }

    const notified = await this.sendScanNotification(studentCc!, scanRow, scanDirection);
    if (notified) {
      await this.prisma.zk_attendance_scans.update({
        where: { id: scanRow.id },
        data: { notified_at: new Date() },
      });
      return { scanId: scanRow.id, notified: true };
    }

    this.logger.warn(
      `Notification skipped for student ${studentCc} (scan ${scanRow.id}): no_family_id`,
    );
    return { scanId: scanRow.id, notified: false, skipReason: 'no_family_id' };
  }

  /**
   * TAFSD-556. Best-effort: NonEnrolledScansService.flagScan never throws, and
   * this catch is a second guard so nothing about flagging can ever stop the
   * scan from marking the day or telling the parent.
   */
  private async flagIfNotEnrolled(scan: zk_attendance_scans, studentCc: number): Promise<void> {
    if (!this.nonEnrolledScans) return;
    try {
      await this.nonEnrolledScans.flagScan({
        id: scan.id,
        student_cc: studentCc,
        device_sn: scan.device_sn,
        device_pin: scan.device_pin,
        scan_time: scan.scan_time,
        attendance_date: scan.attendance_date,
      });
    } catch (err) {
      this.logger.error(`Non-enrolled check failed for scan ${scan.id}: ${(err as Error).message}`);
    }
  }

  // Reassigns sequence_no/direction for every scan of this person+day, ordered by
  // scan_time: even index = IN, odd index = OUT. Index 0 = check-in. The most
  // recent OUT = current check-out time (earlier OUTs become "break-out" once a
  // later IN/OUT pair exists). Daily scan counts are tiny, so recomputing the
  // whole day is cheap and self-heals if scans arrive out of order.
  async recomputeDaySequence(
    personType: DevicePersonType,
    employeeId: number | null,
    studentCc: number | null,
    attendanceDate: Date,
  ): Promise<DaySegment> {
    assertPersonId(personType, employeeId, studentCc);

    const scans = await this.prisma.zk_attendance_scans.findMany({
      where: {
        person_type: personType,
        ...(personType === 'STAFF' ? { employee_id: employeeId } : { student_cc: studentCc }),
        attendance_date: attendanceDate,
        is_duplicate: false,
      },
      orderBy: { scan_time: 'asc' },
    });

    if (scans.length === 0) {
      return { ...EMPTY_DAY_SEGMENT };
    }

    // Students resolve against their pairing's intermediate time; staff pass
    // null, which the resolver treats as the strict parity they have always had.
    const intermediate =
      personType === DevicePersonType.STUDENT
        ? await this.resolveStudentIntermediate(studentCc!, attendanceDate)
        : null;
    const resolved = resolveStudentDayPunches(scans, intermediate);

    const updates = scans
      .map((s, idx) => {
        const direction = resolved.directions[idx];
        return { id: s.id, sequence_no: idx, direction, changed: s.sequence_no !== idx || s.direction !== direction };
      })
      .filter((u) => u.changed);

    if (updates.length > 0) {
      await this.prisma.$transaction(
        updates.map((u) =>
          this.prisma.zk_attendance_scans.update({
            where: { id: u.id },
            data: { sequence_no: u.sequence_no, direction: u.direction },
          }),
        ),
      );
    }

    return toDaySegment(resolved);
  }

  /**
   * One students read plus one schedules read for a whole batch, returning a
   * (studentCc, date) -> intermediate time lookup.
   *
   * Resolution has to stay per-day rather than per-student: schedules carry an
   * effective_from, so a rebuild spanning a timings change must decide each day
   * with the schedule that was live on it.
   */
  private async loadIntermediateResolver(
    studentCcs: number[],
    dates: Date[],
  ): Promise<(studentCc: number, date: Date) => Date | null> {
    if (studentCcs.length === 0 || dates.length === 0) return () => null;

    const maxDate = new Date(Math.max(...dates.map((d) => d.getTime())));
    const students = await this.prisma.students.findMany({
      where: { cc: { in: studentCcs } },
      select: { cc: true, campus_id: true, class_id: true },
    });
    const byCc = new Map(students.map((s) => [s.cc, s]));

    const campusIds = [...new Set(students.map((s) => s.campus_id).filter((v): v is number => v != null))];
    const classIds = [...new Set(students.map((s) => s.class_id).filter((v): v is number => v != null))];
    if (campusIds.length === 0 || classIds.length === 0) return () => null;

    // Over-fetches slightly (every campus x class combination in the batch),
    // but it is one query and resolveStudentCheckInPolicyFromCache matches the
    // exact pairing in memory.
    const schedules = await this.prisma.class_check_in_schedules.findMany({
      where: {
        campus_id: { in: campusIds },
        class_id: { in: classIds },
        effective_from: { lte: maxDate },
      },
      orderBy: { effective_from: 'desc' },
      include: SCHEDULE_WITH_DAYS_INCLUDE,
    });
    if (schedules.length === 0) return () => null;

    const memo = new Map<string, Date | null>();
    return (studentCc: number, date: Date): Date | null => {
      const key = `${studentCc}|${date.getTime()}`;
      const hit = memo.get(key);
      if (hit !== undefined) return hit;

      const student = byCc.get(studentCc);
      const policy = this.policyResolver.resolveStudentCheckInPolicyFromCache(
        student?.class_id ?? null,
        student?.campus_id ?? null,
        date,
        schedules,
        [], // no policy-set fallback: hr_policy_sets has no intermediate time
      );
      memo.set(key, policy.intermediateTime);
      return policy.intermediateTime;
    };
  }

  /**
   * Bulk equivalent of recomputeDayDuplicates + recomputeDaySequence over many
   * person-days at once.
   *
   * Done one day at a time this is the whole cost of a rebuild: each day pays a
   * findMany plus a transaction of individual per-scan updates, so a remap of
   * ~120 scans across ~23 days ran to several hundred round trips against a
   * remote database. Here every scan is read in one query and every write is
   * grouped by its target value, so the work collapses to a handful of
   * updateMany calls regardless of how many days are involved.
   *
   * Returns the DaySegment per person-day, keyed the same way as `dayKey`.
   */
  async prepareDaySegments(
    entries: Array<{
      personType: DevicePersonType;
      employeeId: number | null;
      studentCc: number | null;
      date: Date;
    }>,
  ): Promise<Map<string, DaySegment>> {
    const out = new Map<string, DaySegment>();
    if (entries.length === 0) return out;

    for (const e of entries) {
      assertPersonId(e.personType, e.employeeId, e.studentCc);
      out.set(segmentKey(e.personType, e.employeeId, e.studentCc, e.date), { ...EMPTY_DAY_SEGMENT });
    }

    const staffIds = [...new Set(entries.map((e) => e.employeeId).filter((v): v is number => v != null))];
    const studentCcs = [...new Set(entries.map((e) => e.studentCc).filter((v): v is number => v != null))];
    const dates = [...new Set(entries.map((e) => e.date.getTime()))].map((t) => new Date(t));

    const or: Prisma.zk_attendance_scansWhereInput[] = [];
    if (staffIds.length) {
      or.push({ person_type: DevicePersonType.STAFF, employee_id: { in: staffIds }, attendance_date: { in: dates } });
    }
    if (studentCcs.length) {
      or.push({ person_type: DevicePersonType.STUDENT, student_cc: { in: studentCcs }, attendance_date: { in: dates } });
    }
    if (or.length === 0) return out;

    const scans = await this.prisma.zk_attendance_scans.findMany({
      where: { OR: or },
      select: {
        id: true,
        person_type: true,
        employee_id: true,
        student_cc: true,
        attendance_date: true,
        scan_time: true,
        is_duplicate: true,
        sequence_no: true,
        direction: true,
      },
      orderBy: { scan_time: 'asc' },
    });

    // The id×date query above is a cross product, so bucket only the person-days
    // that were actually requested — a rebuild must never renumber a day nobody
    // asked about.
    const byDay = new Map<string, typeof scans>();
    for (const s of scans) {
      const key = segmentKey(s.person_type!, s.employee_id, s.student_cc, s.attendance_date);
      if (!out.has(key)) continue;
      const bucket = byDay.get(key);
      if (bucket) bucket.push(s);
      else byDay.set(key, [s]);
    }

    // The whole point of this method is that a rebuild collapses to a handful
    // of queries, so the students' intermediate times are loaded in bulk too —
    // one students read and one schedules read for the entire batch, then
    // resolved per day in memory.
    const intermediateFor = await this.loadIntermediateResolver(studentCcs, dates);

    const dupFlips = { true: [] as number[], false: [] as number[] };
    const seqGroups = new Map<string, { sequence_no: number; direction: ScanDirection; ids: number[] }>();

    for (const [key, dayScans] of byDay) {
      // Duplicate flags were decided against whoever owned the scan at ingest,
      // so re-attribution can leave them wrong on both sides. Re-derive first —
      // sequencing only counts non-duplicates.
      const accepted: typeof dayScans = [];
      let lastAccepted: Date | null = null;
      for (const s of dayScans) {
        const isDup = lastAccepted != null && s.scan_time.getTime() - lastAccepted.getTime() < DEDUP_WINDOW_MS;
        if (!isDup) {
          lastAccepted = s.scan_time;
          accepted.push(s);
        }
        if (s.is_duplicate !== isDup) dupFlips[isDup ? 'true' : 'false'].push(s.id);
      }

      if (accepted.length === 0) continue;

      const first = accepted[0];
      const intermediate =
        first.person_type === DevicePersonType.STUDENT && first.student_cc != null
          ? intermediateFor(first.student_cc, first.attendance_date)
          : null;
      const resolved = resolveStudentDayPunches(accepted, intermediate);

      accepted.forEach((s, idx) => {
        const direction = resolved.directions[idx];
        if (s.sequence_no === idx && s.direction === direction) return;
        const gk = `${idx}|${direction}`;
        const group = seqGroups.get(gk);
        if (group) group.ids.push(s.id);
        else seqGroups.set(gk, { sequence_no: idx, direction, ids: [s.id] });
      });

      out.set(key, toDaySegment(resolved));
    }

    const writes: Prisma.PrismaPromise<unknown>[] = [];
    for (const flag of [true, false] as const) {
      const ids = dupFlips[flag ? 'true' : 'false'];
      if (ids.length) {
        writes.push(
          this.prisma.zk_attendance_scans.updateMany({ where: { id: { in: ids } }, data: { is_duplicate: flag } }),
        );
      }
    }
    for (const g of seqGroups.values()) {
      writes.push(
        this.prisma.zk_attendance_scans.updateMany({
          where: { id: { in: g.ids } },
          data: { sequence_no: g.sequence_no, direction: g.direction },
        }),
      );
    }
    if (writes.length) await this.prisma.$transaction(writes);

    return out;
  }

  /**
   * Makes one person's daily row match their scans for that day — including the
   * zero-scan case, which upsertStaffDaily/upsertStudentDaily deliberately bail
   * on (they only ever write). Without the clear path, a person who loses their
   * scans to a mapping correction keeps a phantom PRESENT row forever.
   *
   * This is the primitive re-resolution drives; ingest keeps using the upserts
   * directly, so the hot path is untouched.
   */
  async recomputePersonDay(
    personType: DevicePersonType,
    employeeId: number | null,
    studentCc: number | null,
    date: Date,
    opts: { actor?: string; recomputeDuplicates?: boolean; segment?: DaySegment } = {},
  ): Promise<DayRecomputeOutcome> {
    assertPersonId(personType, employeeId, studentCc);
    const actor = opts.actor ?? 'scan-resolution';
    const isStaff = personType === DevicePersonType.STAFF;

    const existing = isStaff
      ? await this.prisma.attendance_staff_daily.findUnique({
          where: { employee_id_date: { employee_id: employeeId!, date } },
        })
      : await this.prisma.attendance_student_daily.findUnique({
          where: { student_cc_date: { student_cc: studentCc!, date } },
        });

    const base = {
      personType,
      employeeId,
      studentCc,
      date,
      statusBefore: existing?.status ?? null,
    };

    // prepareDaySegments already re-derived duplicates and sequence numbers for
    // the whole run; re-doing them per day is the bulk of a rebuild's cost.
    let seg: DaySegment;
    if (opts.segment) {
      seg = opts.segment;
    } else {
      // Duplicate flags were decided against whoever owned the scan at ingest, so
      // re-attribution can leave them wrong on both sides. Re-derive before sequencing.
      if (opts.recomputeDuplicates !== false) {
        await this.recomputeDayDuplicates(personType, employeeId, studentCc, date);
      }
      seg = await this.recomputeDaySequence(personType, employeeId, studentCc, date);
    }

    if (seg.scanCount === 0) {
      const action = isStaff
        ? await this.clearBiometricStaffDaily(employeeId!, date, actor)
        : await this.clearBiometricStudentDaily(studentCc!, date, actor);
      return { ...base, scanCountBefore: 0, scanCountAfter: 0, statusAfter: action === 'CLEARED' ? null : base.statusBefore, action };
    }

    // Mirror the upserts' own refusal to overwrite a human/system decision, so
    // the caller gets an honest action instead of a silent no-op.
    const protectedStaff =
      existing?.source === AttendanceSource.MANUAL ||
      existing?.source === AttendanceSource.SYSTEM ||
      existing?.source === AttendanceSource.LEAVE;
    const protectedStudent =
      existing?.source === AttendanceSource.MANUAL || existing?.source === AttendanceSource.SYSTEM;
    if (isStaff ? protectedStaff : protectedStudent) {
      return { ...base, scanCountBefore: seg.scanCount, scanCountAfter: seg.scanCount, statusAfter: base.statusBefore, action: 'SKIPPED_PROTECTED_SOURCE' };
    }

    if (isStaff) {
      await this.upsertStaffDaily(employeeId!, date, seg);
    } else {
      await this.upsertStudentDaily(studentCc!, date, seg, actor);
    }

    let after = isStaff
      ? await this.prisma.attendance_staff_daily.findUnique({
          where: { employee_id_date: { employee_id: employeeId!, date } },
        })
      : await this.prisma.attendance_student_daily.findUnique({
          where: { student_cc_date: { student_cc: studentCc!, date } },
        });

    // Re-attribution changes WHO owns a day, not whether they were late. While
    // STUDENT_LATE_MARKING_ENABLED is false every recompute classifies PRESENT,
    // so rebuilding a day would silently erase a LATE recorded when the switch
    // was on. Restore the stored classification in exactly that case.
    if (
      !isStaff &&
      !STUDENT_LATE_MARKING_ENABLED &&
      existing?.status === RollRecordStatus.LATE &&
      after?.status === RollRecordStatus.PRESENT
    ) {
      after = await this.prisma.attendance_student_daily.update({
        where: { student_cc_date: { student_cc: studentCc!, date } },
        data: { status: RollRecordStatus.LATE },
      });
    }

    // The upserts also bail on missing campus / non-working day; if nothing
    // landed, report that rather than claiming an upsert happened.
    const action: DayAction = after ? 'UPSERTED' : existing ? 'NOOP' : 'SKIPPED_NON_WORKING_DAY';
    return { ...base, scanCountBefore: seg.scanCount, scanCountAfter: seg.scanCount, statusAfter: after?.status ?? null, action };
  }

  /**
   * Read-only preview of recomputePersonDay — writes nothing, not even sequence_no.
   *
   * `projectedScanCount` must be supplied when previewing a re-attribution:
   * the day's *current* scan count is pre-move and would predict the wrong
   * outcome (e.g. reporting UPSERTED for a person who is about to lose their
   * last scan and should be CLEARED).
   */
  async projectPersonDay(
    personType: DevicePersonType,
    employeeId: number | null,
    studentCc: number | null,
    date: Date,
    projectedScanCount?: number,
  ): Promise<DayRecomputeOutcome> {
    assertPersonId(personType, employeeId, studentCc);
    const isStaff = personType === DevicePersonType.STAFF;

    const existing = isStaff
      ? await this.prisma.attendance_staff_daily.findUnique({
          where: { employee_id_date: { employee_id: employeeId!, date } },
        })
      : await this.prisma.attendance_student_daily.findUnique({
          where: { student_cc_date: { student_cc: studentCc!, date } },
        });

    const currentCount = await this.countPersonDayScans(personType, employeeId, studentCc, date);
    const scanCount = projectedScanCount ?? currentCount;

    let action: DayAction;
    if (scanCount === 0) {
      if (!existing) action = 'NOOP';
      else if (existing.source !== AttendanceSource.BIOMETRIC) action = 'SKIPPED_PROTECTED_SOURCE';
      else action = 'CLEARED';
    } else {
      const isProtected = isStaff
        ? existing?.source === AttendanceSource.MANUAL ||
          existing?.source === AttendanceSource.SYSTEM ||
          existing?.source === AttendanceSource.LEAVE
        : existing?.source === AttendanceSource.MANUAL || existing?.source === AttendanceSource.SYSTEM;
      action = isProtected ? 'SKIPPED_PROTECTED_SOURCE' : 'UPSERTED';
    }

    return {
      personType,
      employeeId,
      studentCc,
      date,
      scanCountBefore: currentCount,
      scanCountAfter: scanCount,
      statusBefore: existing?.status ?? null,
      statusAfter: action === 'CLEARED' ? null : (existing?.status ?? null),
      action,
    };
  }

  private async countPersonDayScans(
    personType: DevicePersonType,
    employeeId: number | null,
    studentCc: number | null,
    date: Date,
  ): Promise<number> {
    assertPersonId(personType, employeeId, studentCc);
    return this.prisma.zk_attendance_scans.count({
      where: {
        person_type: personType,
        ...(personType === DevicePersonType.STAFF ? { employee_id: employeeId } : { student_cc: studentCc }),
        attendance_date: date,
        is_duplicate: false,
      },
    });
  }

  /** Deletes a biometric-derived daily row that no longer has any backing scans. */
  private async clearBiometricStaffDaily(employeeId: number, date: Date, actor: string): Promise<DayAction> {
    const existing = await this.prisma.attendance_staff_daily.findUnique({
      where: { employee_id_date: { employee_id: employeeId, date } },
    });
    if (!existing) return 'NOOP';
    if (existing.source !== AttendanceSource.BIOMETRIC) return 'SKIPPED_PROTECTED_SOURCE';

    const identity = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { full_name: true, employee_code: true },
    });
    const empName = identity?.full_name?.trim();
    const empCode = identity?.employee_code?.trim();
    const empRef = empName
      ? `${empName}${empCode ? ` (${empCode})` : ''}`
      : `employee #${employeeId}${empCode ? ` (${empCode})` : ''}`;
    const dateKey = date.toISOString().slice(0, 10);

    await this.prisma.attendance_staff_daily.delete({
      where: { employee_id_date: { employee_id: employeeId, date } },
    });
    void this.auditLogs.log({
      entity_type: 'STAFF_ATTENDANCE',
      entity_id: String(employeeId),
      action: 'DELETED',
      section: 'attendance',
      field: 'status',
      old_value: existing.status,
      new_value: null,
      note: `Biometric attendance removed for ${empRef} on ${dateKey} — no backing scans after mapping re-resolution.`,
      changed_by: actor,
    });
    return 'CLEARED';
  }

  private async clearBiometricStudentDaily(studentCc: number, date: Date, actor: string): Promise<DayAction> {
    const existing = await this.prisma.attendance_student_daily.findUnique({
      where: { student_cc_date: { student_cc: studentCc, date } },
    });
    if (!existing) return 'NOOP';
    if (existing.source !== AttendanceSource.BIOMETRIC) return 'SKIPPED_PROTECTED_SOURCE';

    await this.prisma.attendance_student_daily.delete({
      where: { student_cc_date: { student_cc: studentCc, date } },
    });
    void this.auditLogs.log({
      entity_type: 'STUDENT_ATTENDANCE',
      entity_id: String(studentCc),
      action: 'DELETED',
      section: 'attendance',
      field: 'status',
      old_value: existing.status,
      new_value: null,
      student_id: studentCc,
      note: `Biometric attendance removed for student #${studentCc} on ${date.toISOString().slice(0, 10)} — no backing scans after mapping re-resolution.`,
      changed_by: actor,
    });
    return 'CLEARED';
  }

  /**
   * Re-derives is_duplicate across one person's scans for a day.
   *
   * Deliberately narrower than the ingest-time check (processOneScan compares
   * against the person's globally latest scan): for a rebuild, day-scoped is the
   * correct window, and it makes the result independent of processing order.
   */
  private async recomputeDayDuplicates(
    personType: DevicePersonType,
    employeeId: number | null,
    studentCc: number | null,
    date: Date,
  ): Promise<number> {
    assertPersonId(personType, employeeId, studentCc);
    const scans = await this.prisma.zk_attendance_scans.findMany({
      where: {
        person_type: personType,
        ...(personType === DevicePersonType.STAFF ? { employee_id: employeeId } : { student_cc: studentCc }),
        attendance_date: date,
      },
      select: { id: true, scan_time: true, is_duplicate: true },
      orderBy: { scan_time: 'asc' },
    });

    const flips: { id: number; is_duplicate: boolean }[] = [];
    let lastAccepted: Date | null = null;
    for (const s of scans) {
      const isDup = lastAccepted != null && s.scan_time.getTime() - lastAccepted.getTime() < DEDUP_WINDOW_MS;
      if (!isDup) lastAccepted = s.scan_time;
      if (s.is_duplicate !== isDup) flips.push({ id: s.id, is_duplicate: isDup });
    }

    if (flips.length > 0) {
      await this.prisma.$transaction(
        flips.map((f) =>
          this.prisma.zk_attendance_scans.update({ where: { id: f.id }, data: { is_duplicate: f.is_duplicate } }),
        ),
      );
    }
    return flips.length;
  }

  // Never overwrites a row whose source = MANUAL — admins marking e.g. EXCUSED
  // for approved leave won't get silently flipped back by a later scan.
  async upsertStaffDaily(
    employeeId: number,
    date: Date,
    seg: DaySegment,
    forceRecompute = false,
  ): Promise<void> {
    if (!seg.checkInAt) return;

    const employee = await this.loadStaffRecord(employeeId);
    if (!employee?.campus_id) return;

    const resolved = await this.calendarResolver.resolveStaffDay(employeeId, employee.campus_id, date);
    if (!resolved.isWorkingDay) return;

    const existing = await this.prisma.attendance_staff_daily.findUnique({
      where: { employee_id_date: { employee_id: employeeId, date } },
    });
    if (
      existing?.source === AttendanceSource.MANUAL ||
      existing?.source === AttendanceSource.SYSTEM ||
      existing?.source === AttendanceSource.LEAVE
    ) return;

    // Once a day's expected check-in has been snapshotted, reuse it instead
    // of re-deriving from EmployeeExpectedTimesService — a timetable edit or
    // teaching-group reassignment made after the fact must not silently
    // change what "on time" meant for a day that's already happened. Same-day
    // re-scans (no snapshot yet on the first scan) still resolve live, so
    // intraday behavior is unchanged. forceRecompute is the deliberate
    // admin-triggered override (see recompute-late-status).
    let expectedCheckIn: Date | null;
    let expectedCheckOut: Date | null;
    let graceMinutes: number;
    let expectedSource: ExpectedTimeSource | null;

    if (existing?.expected_check_in_snapshot && !forceRecompute) {
      expectedCheckIn = existing.expected_check_in_snapshot;
      expectedCheckOut = existing.expected_check_out_snapshot;
      graceMinutes = existing.expected_grace_minutes_snapshot ?? 0;
      expectedSource = existing.expected_time_source_snapshot;
    } else {
      const policy = await this.policyResolver.resolveStaffCheckInPolicy(
        employeeId,
        employee.campus_id,
        date,
      );
      expectedCheckIn = policy.expectedCheckIn;
      expectedCheckOut = policy.expectedCheckOut;
      graceMinutes = policy.graceMinutes;
      expectedSource = policy.source as ExpectedTimeSource;
    }

    const status = this.computeStaffStatus(seg.checkInAt, expectedCheckIn, graceMinutes);

    await this.prisma.attendance_staff_daily.upsert({
      where: { employee_id_date: { employee_id: employeeId, date } },
      create: {
        employee_id: employeeId,
        campus_id: employee.campus_id,
        date,
        status,
        source: AttendanceSource.BIOMETRIC,
        check_in_at: seg.checkInAt,
        check_out_at: seg.checkOutAt,
        last_scan_at: seg.lastScanAt,
        expected_check_in_snapshot: expectedCheckIn,
        expected_check_out_snapshot: expectedCheckOut,
        expected_grace_minutes_snapshot: graceMinutes,
        expected_time_source_snapshot: expectedSource,
      },
      update: {
        status,
        source: AttendanceSource.BIOMETRIC,
        check_in_at: seg.checkInAt,
        check_out_at: seg.checkOutAt,
        last_scan_at: seg.lastScanAt,
        expected_check_in_snapshot: expectedCheckIn,
        expected_check_out_snapshot: expectedCheckOut,
        expected_grace_minutes_snapshot: graceMinutes,
        expected_time_source_snapshot: expectedSource,
      },
    });

    const dateKey = date.toISOString().slice(0, 10);
    const isCreate = !existing;
    const changed =
      isCreate ||
      existing.status !== status ||
      existing.check_in_at?.getTime() !== seg.checkInAt.getTime() ||
      existing.check_out_at?.getTime() !== (seg.checkOutAt?.getTime() ?? undefined) ||
      existing.last_scan_at?.getTime() !== (seg.lastScanAt?.getTime() ?? undefined);

    if (changed) {
      const empName = employee?.full_name?.trim();
      const personName = empName || `Employee #${employeeId}`;

      const note = buildAttendanceActivityNote({
        personName,
        date,
        status,
        checkInAt: seg.checkInAt,
        checkOutAt: seg.checkOutAt,
        lastScanAt: seg.lastScanAt,
        scanCount: seg.scanCount,
        expectedCheckIn,
        previousStatus: existing?.status ?? null,
        previousCheckInAt: existing?.check_in_at ?? null,
        previousCheckOutAt: existing?.check_out_at ?? null,
        changedBy: 'zk-device',
      });

      void this.auditLogs.log({
        entity_type: 'STAFF_ATTENDANCE',
        entity_id: String(employeeId),
        action: isCreate ? 'CREATED' : 'UPDATED',
        section: 'attendance',
        field: 'status',
        old_value: existing?.status ?? null,
        new_value: status,
        note,
        changed_by: 'zk-device',
      });
    }
  }

  private computeStaffStatus(
    checkInAt: Date,
    reportingTime: Date | null,
    lateRelaxationMinutes: number | null,
  ): StaffAttendanceStatus {
    if (!reportingTime) return StaffAttendanceStatus.PRESENT;
    const reportingMinutes = reportingTime.getUTCHours() * 60 + reportingTime.getUTCMinutes();
    const checkInMinutes = checkInAt.getUTCHours() * 60 + checkInAt.getUTCMinutes();
    const relaxation = lateRelaxationMinutes ?? 0;
    return checkInMinutes > reportingMinutes + relaxation ? StaffAttendanceStatus.LATE : StaffAttendanceStatus.PRESENT;
  }

  // Returns this scan's own direction (for the live-notification decision), or
  // null if nothing should be notified (manual override or no campus on record).
  async upsertStudentDaily(
    studentCc: number,
    date: Date,
    seg: DaySegment,
    changedBy = 'zk-device',
  ): Promise<ScanDirection | null> {
    if (!seg.lastScanAt) return null;

    const student = await this.loadStudentRecord(studentCc);
    if (!student?.campus_id) return null;

    const resolved = await this.calendarResolver.resolveStudentDay(
      student.campus_id,
      student.class_id,
      student.section_id,
      date,
    );
    if (!resolved.isWorkingDay) return null;

    const existing = await this.prisma.attendance_student_daily.findUnique({
      where: { student_cc_date: { student_cc: studentCc, date } },
    });
    if (isDailyRecordPunchProtected(existing)) return null;

    const policy = await this.policyResolver.resolveStudentCheckInPolicy(
      student.class_id,
      student.campus_id,
      date,
    );
    // checkInAt is genuinely null on a check-out-only day (rule 2): the child
    // was here — they punched on the way out — so the day is PRESENT, there is
    // just no arrival to measure lateness against.
    const status = this.computeStudentStatus(seg.checkInAt, policy.expectedCheckIn);

    await this.prisma.attendance_student_daily.upsert({
      where: { student_cc_date: { student_cc: studentCc, date } },
      create: {
        student_cc: studentCc,
        campus_id: student.campus_id,
        date,
        status,
        source: AttendanceSource.BIOMETRIC,
        check_in_at: seg.checkInAt,
        check_out_at: seg.checkOutAt,
        last_scan_at: seg.lastScanAt,
      },
      update: {
        status,
        source: AttendanceSource.BIOMETRIC,
        check_in_at: seg.checkInAt,
        check_out_at: seg.checkOutAt,
        last_scan_at: seg.lastScanAt,
      },
    });

    const dateKey = date.toISOString().slice(0, 10);
    const isCreate = !existing;
    const changed =
      isCreate ||
      existing.status !== status ||
      existing.check_in_at?.getTime() !== (seg.checkInAt?.getTime() ?? undefined) ||
      existing.check_out_at?.getTime() !== (seg.checkOutAt?.getTime() ?? undefined) ||
      existing.last_scan_at?.getTime() !== (seg.lastScanAt?.getTime() ?? undefined);

    if (changed) {
      const studentName = student?.full_name?.trim() || `CC ${studentCc}`;

      const note = buildAttendanceActivityNote({
        personName: studentName,
        date,
        status,
        checkInAt: seg.checkInAt,
        checkOutAt: seg.checkOutAt,
        lastScanAt: seg.lastScanAt,
        scanCount: seg.scanCount,
        expectedCheckIn: policy.expectedCheckIn,
        previousStatus: existing?.status ?? null,
        previousCheckInAt: existing?.check_in_at ?? null,
        previousCheckOutAt: existing?.check_out_at ?? null,
        changedBy,
      });

      void this.auditLogs.log({
        entity_type: 'STUDENT_ATTENDANCE',
        entity_id: String(studentCc),
        action: isCreate ? 'CREATED' : 'UPDATED',
        section: 'attendance',
        field: 'status',
        old_value: existing?.status ?? null,
        new_value: status,
        note,
        changed_by: changedBy,
        student_id: studentCc,
      });
    }

    return seg.lastDirection;
  }

  /** No grace parameter: students have no tolerance window, unlike staff. */
  private computeStudentStatus(
    checkInAt: Date | null,
    expectedCheckIn: Date | null,
  ): RollRecordStatus {
    // Student LATE marking is paused campus-wide — see STUDENT_LATE_MARKING_ENABLED.
    if (!STUDENT_LATE_MARKING_ENABLED || !expectedCheckIn || !checkInAt) return RollRecordStatus.PRESENT;
    const expectedMinutes = expectedCheckIn.getUTCHours() * 60 + expectedCheckIn.getUTCMinutes();
    const checkInMinutes = checkInAt.getUTCHours() * 60 + checkInAt.getUTCMinutes();
    return checkInMinutes > expectedMinutes ? RollRecordStatus.LATE : RollRecordStatus.PRESENT;
  }

  /**
   * "Now", expressed in the same naive-local (Asia/Karachi wall-clock stored via
   * Date.UTC) convention every scan_time uses.
   */
  nowAsDeviceTime(): Date {
    return new Date(this.toNaiveLocalMs(new Date()));
  }

  /**
   * Current state of a student's day, for the gate-desk panel: what the next
   * punch would be, and the times already recorded.
   */
  async getStudentDayState(studentCc: number, date?: Date, at?: Date) {
    const now = this.nowAsDeviceTime();
    const attendanceDate = date ?? this.startOfUTCDay(now);

    const [scans, daily] = await Promise.all([
      this.prisma.zk_attendance_scans.findMany({
        where: {
          person_type: DevicePersonType.STUDENT,
          student_cc: studentCc,
          attendance_date: attendanceDate,
          is_duplicate: false,
        },
        orderBy: { scan_time: 'asc' },
        select: { id: true, scan_time: true, direction: true, device_sn: true },
      }),
      this.prisma.attendance_student_daily.findUnique({
        where: { student_cc_date: { student_cc: studentCc, date: attendanceDate } },
      }),
    ]);

    // Not a parity question any more: with an intermediate time configured the
    // next punch is an arrival all morning however many times the child has
    // already tapped, and a departure from the threshold on even if they never
    // tapped at all. The gate desk has to be told the same thing the device
    // pipeline would decide, or its conflict check rejects legitimate punches.
    const intermediate = await this.resolveStudentIntermediate(studentCc, attendanceDate);

    return {
      attendance_date: attendanceDate,
      next_direction: nextStudentDirection(scans, intermediate, at ?? now),
      /** Whether a cut-off time governs this pairing, for the gate desk's wording. */
      has_cutoff: intermediate != null,
      scan_count: scans.length,
      scans,
      record: daily,
    };
  }

  /**
   * Gate-desk punch: the operator picks IN or OUT explicitly, unlike device
   * scans where direction is inferred from scan order. The chosen direction must
   * match what the next scan of the day would be anyway — otherwise the day's
   * IN/OUT pairing would be corrupted, so we reject rather than silently flip it.
   *
   * The caller is responsible for authorization, campus scope, and the
   * working-day check before getting here.
   */
  async recordManualStudentScan(
    studentCc: number,
    direction: ScanDirection,
    actor: string,
  ): Promise<{
    scan: zk_attendance_scans;
    record: attendance_student_daily | null;
    direction: ScanDirection;
    notified: boolean;
  }> {
    const scanTime = this.nowAsDeviceTime();
    const attendanceDate = this.startOfUTCDay(scanTime);

    const state = await this.getStudentDayState(studentCc, attendanceDate, scanTime);
    if (state.next_direction !== direction) {
      // Two different reasons to reject, and the operator needs to know which:
      // under a cut-off the clock decides, without one the day's pairing does.
      if (state.has_cutoff) {
        throw new ConflictException(
          direction === ScanDirection.IN
            ? "It is past this class's cut-off time — the next punch can only be a check-out."
            : "It is before this class's cut-off time — the next punch can only be a check-in.",
        );
      }
      throw new ConflictException(
        direction === ScanDirection.IN
          ? 'This student is already checked in — record a check-out first.'
          : 'This student is not checked in — record a check-in first.',
      );
    }
    // resolveAttendance / holiday sync own the day once they've written it;
    // a punch here would insert a scan that never reaches the daily record.
    if (isDailyRecordPunchProtected(state.record)) {
      throw new ConflictException(
        `Today's attendance for this student was already set manually (${state.record!.status}). Edit it from the student's attendance page instead.`,
      );
    }

    let scanRow: zk_attendance_scans;
    try {
      scanRow = await this.prisma.zk_attendance_scans.create({
        data: {
          device_sn: MANUAL_DEVICE_SN,
          device_pin: String(studentCc),
          person_type: DevicePersonType.STUDENT,
          student_cc: studentCc,
          scan_time: scanTime,
          attendance_date: attendanceDate,
          verify_mode: 'MANUAL',
          is_duplicate: false,
          is_live: true,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('A punch for this student was just recorded — please wait a moment.');
      }
      throw err;
    }

    const seg = await this.recomputeDaySequence(
      DevicePersonType.STUDENT,
      null,
      studentCc,
      attendanceDate,
    );
    await this.upsertStudentDaily(studentCc, attendanceDate, seg, actor);

    // Same rule as device ingest: a repeat check-in before the cut-off is
    // recorded but not re-announced.
    const notified = seg.announceLast && (await this.sendScanNotification(studentCc, scanRow, direction));
    if (notified) {
      await this.prisma.zk_attendance_scans.update({
        where: { id: scanRow.id },
        data: { notified_at: new Date() },
      });
    }

    const record = await this.prisma.attendance_student_daily.findUnique({
      where: { student_cc_date: { student_cc: studentCc, date: attendanceDate } },
    });

    void this.auditLogs.log({
      entity_type: 'STUDENT_ATTENDANCE',
      entity_id: String(studentCc),
      action: 'CREATED',
      section: 'attendance',
      field: direction === ScanDirection.IN ? 'check_in_at' : 'check_out_at',
      new_value: scanTime.toISOString(),
      note: `Manual ${direction === ScanDirection.IN ? 'check-in' : 'check-out'} recorded for CC ${studentCc} at ${formatPunchTime(scanTime)}.`,
      changed_by: actor,
      student_id: studentCc,
    });

    return { scan: scanRow, record, direction, notified };
  }

  private async sendScanNotification(
    studentCc: number,
    scanRow: { scan_time: Date },
    direction: ScanDirection,
  ): Promise<boolean> {
    const student = await this.prisma.students.findUnique({
      where: { cc: studentCc },
      select: { full_name: true, family_id: true, status: true },
    });
    if (!student?.family_id) return false;
    // TAFSD-758: no arrival / departure push for a child who left, was expelled
    // or graduated. Staff still get the non-enrolled scan flag.
    if (isDepartureStatus(student.status)) return false;

    const time = scanRow.scan_time.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    });

    const attendanceDate = new Date(scanRow.scan_time);
    attendanceDate.setUTCHours(0, 0, 0, 0);

    const dailyRow = await this.prisma.attendance_student_daily.findUnique({
      where: {
        student_cc_date: {
          student_cc: studentCc,
          date: attendanceDate,
        },
      },
    });

    const isLate = direction === ScanDirection.IN && dailyRow?.status === RollRecordStatus.LATE;
    const vars = { student_name: student.full_name, time };

    let title: string;
    let body: string;
    let templateTitleKey: string;
    if (direction === ScanDirection.IN && isLate) {
      templateTitleKey = 'notif_attend_late_title';
    } else if (direction === ScanDirection.IN) {
      templateTitleKey = 'notif_attend_arrived_title';
    } else {
      templateTitleKey = 'notif_attend_left_title';
    }

    if (await isTemplateDisabled(this.prisma, templateTitleKey)) return false;

    if (direction === ScanDirection.IN && isLate) {
      title = await resolveTemplate(this.prisma, 'notif_attend_late_title', 'Arrived Late', vars);
      body = await resolveTemplate(this.prisma, 'notif_attend_late_body', '{student_name} has arrived late at TAFS at {time}', vars);
    } else if (direction === ScanDirection.IN) {
      title = await resolveTemplate(this.prisma, 'notif_attend_arrived_title', 'Arrived at School', vars);
      body = await resolveTemplate(this.prisma, 'notif_attend_arrived_body', '{student_name} has arrived at TAFS at {time}', vars);
    } else {
      title = await resolveTemplate(this.prisma, 'notif_attend_left_title', 'Left School', vars);
      body = await resolveTemplate(this.prisma, 'notif_attend_left_body', '{student_name} has left TAFS at {time}', vars);
    }

    const row = await this.prisma.attendance_notifications.create({
      data: {
        family_id: student.family_id,
        student_cc: studentCc,
        direction,
        scan_time: scanRow.scan_time,
        title,
        body,
      },
    });

    const scanTimeIso = scanRow.scan_time.toISOString();
    this.chatGateway.broadcastAttendanceAlert(student.family_id, {
      id: row.id,
      student_cc: studentCc,
      direction,
      scan_time: scanTimeIso,
      title,
      body,
      created_at: row.created_at,
    });

    await this.fcmService.sendToFamily(student.family_id, title, body, {
      type: 'biometric_attendance',
      notification_id: String(row.id),
      student_cc: String(studentCc),
      direction,
      scan_time: scanTimeIso,
      title,
      body,
    });

    return true;
  }

  // Posts to the employee's own Notices feed (employee_notice_posts,
  // employee_id-scoped) and pushes via FCM — mirrors sendScanNotification's
  // arrived/late/left template selection, but self-addressed rather than
  // family-addressed since staff don't have a family_id.
  private async sendStaffScanNotification(
    employeeId: number,
    scanRow: { scan_time: Date },
    direction: ScanDirection,
  ): Promise<boolean> {
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { user_id: true },
    });
    if (!employee?.user_id) return false;

    const time = scanRow.scan_time.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    });

    const attendanceDate = new Date(scanRow.scan_time);
    attendanceDate.setUTCHours(0, 0, 0, 0);

    const dailyRow = await this.prisma.attendance_staff_daily.findUnique({
      where: { employee_id_date: { employee_id: employeeId, date: attendanceDate } },
    });

    const isLate = direction === ScanDirection.IN && dailyRow?.status === StaffAttendanceStatus.LATE;
    const vars = { time };

    let templateTitleKey: string;
    if (direction === ScanDirection.IN && isLate) {
      templateTitleKey = 'notif_staff_attend_late_title';
    } else if (direction === ScanDirection.IN) {
      templateTitleKey = 'notif_staff_attend_arrived_title';
    } else {
      templateTitleKey = 'notif_staff_attend_left_title';
    }

    if (await isTemplateDisabled(this.prisma, templateTitleKey)) return false;

    let title: string;
    let body: string;
    if (direction === ScanDirection.IN && isLate) {
      title = await resolveTemplate(this.prisma, 'notif_staff_attend_late_title', 'Checked In Late', vars);
      body = await resolveTemplate(this.prisma, 'notif_staff_attend_late_body', 'You checked in late at {time}', vars);
    } else if (direction === ScanDirection.IN) {
      title = await resolveTemplate(this.prisma, 'notif_staff_attend_arrived_title', 'Checked In', vars);
      body = await resolveTemplate(this.prisma, 'notif_staff_attend_arrived_body', 'You checked in at {time}', vars);
    } else {
      title = await resolveTemplate(this.prisma, 'notif_staff_attend_left_title', 'Checked Out', vars);
      body = await resolveTemplate(this.prisma, 'notif_staff_attend_left_body', 'You checked out at {time}', vars);
    }

    await this.employeeNoticeBoard.createAttendanceNotice(employeeId, employee.user_id, title, body);
    return true;
  }
}
