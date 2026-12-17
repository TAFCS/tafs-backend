import { Injectable, NotFoundException, ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { EmployeeProgressionService, EmployeeProgressionSnapshot, progressionSnapshotFromRow } from './employee-progression.service';
import { hhmm, parseHhmm, timingsSnapshotFrom, WEEKDAY_SHORT } from './employee-day-timings.util';
import { CheckInSource, EmployeeStatus, EmploymentSubtype, Prisma, StaffRole } from '@prisma/client';
import { assertMayChangeRecordOf } from '../../../common/auth/super-admin';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../../prisma/prisma.service';
import {
  IsOptional, IsString, IsNumber, IsInt, IsArray, IsBoolean, IsEnum, IsEmail, IsDateString,
  ValidateNested, Min, Max, MinLength, MaxLength, Matches, ValidateIf, ArrayMinSize, ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import {
  composeEmployeeCode,
  employeeCodePatternsFromDigits,
  parseEmployeeCode,
  resolveEmployeeCodeFields,
  resolveEmployeeCampusPrefix,
} from './employee-code.util';
import { buildMasterEmployeesExcelBuffer } from './master-employee-excel.util';
import { permanenceFields } from './employment-permanence.util';
import {
  ASSIGNMENT_SUBJECTS_INCLUDE,
  ClassSectionAssignmentInput,
  DuplicateClassSectionError,
  MissingCampusError,
  ResolvedClassSectionAssignment,
  replaceClassSectionAssignments,
  resolveClassSectionAssignments,
} from './class-section-assignments.util';
import { encryptSecret, decryptSecret } from '../../../common/utils/reversible-secret.util';
import { isLegacyTafsEmailUsername } from '../../../common/utils/account-credentials.util';
import { CaslAbilityFactory } from '../../auth/casl/casl-ability.factory';
import { Action } from '../../auth/casl/actions';
import { v4 as uuidv4 } from 'uuid';
import { ScopeService } from '../../../common/scope/scope.service';
import { SegmentsService } from '../segments/segments.service';
import {
  EMPLOYEE_DIRECTORY_TILE_ID,
  EMPLOYEE_FIELD_ACTION_OVERRIDES,
  EMPLOYEE_FIELD_TAB_MAP,
  EMPLOYEE_ACCESS_GRANT_FIELDS,
} from './employee-field-tabs';
import { AccessService } from '../../access/access.service';
import { EMPLOYEE_SELF_SERVICE_PACK } from '../../access/tiles.manifest';

/**
 * Inactive system user that scripts and migrations attribute automated grants
 * to (scripts/grant-employee-self-service.ts creates it). Used only when an
 * employee is saved without a caller.
 */
const SEED_ACTOR_ID = '00000000-0000-0000-0000-000000000001';
import { TileGrantDto } from '../../access/dto/access.dto';
import { pktDateKey } from '../../../common/utils/pkt-time.util';
import { currentAcademicYear } from '../../../common/utils/academic-labels';

/** Largest value a Postgres INT4 column can hold. */
const INT4_MAX = 2_147_483_647;

/** Roles a non-super-admin may give a login it creates while registering staff. */
const DELEGABLE_LOGIN_ROLES: StaffRole[] = [StaffRole.EMPLOYEE, StaffRole.TEACHER];

const REPORTING_MANAGER_MOVED =
  'Reporting managers are set on the Reporting Hierarchy page, by a super admin.';

export class ClassSectionAssignmentDto {
  /**
   * TAFSD-777: the campus this class/section is taught at. Omitted (or null) =
   * the campus the link already has, or the employee's home campus for a new one.
   */
  @IsOptional()
  @IsInt()
  campus_id?: number | null;

  @IsInt()
  class_id: number;

  @IsInt()
  section_id: number;

  /**
   * TAFSD-777: the subjects taught in this class/section. [] = "All subjects".
   * Omitted (or null) = keep what this (class, section) already has, so older
   * clients never reset a teacher to "All subjects".
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  subject_ids?: number[] | null;
}

/** Portal login to create together with the employee profile, in one transaction. */
export class CreateEmployeePortalAccountDto {
  @IsString()
  @MinLength(3)
  username: string;

  @IsString()
  @MinLength(6)
  password: string;

  @IsOptional()
  @IsEnum(StaffRole)
  role?: StaffRole;

  @IsOptional() @IsInt()
  campus_id?: number;
}

export class ExportEmployeesDto {
  @IsOptional()
  @IsString()
  columns?: string;

  @IsOptional()
  @IsString()
  ids?: string;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  campus_id?: string;

  @IsOptional()
  @IsString()
  department_id?: string;

  @IsOptional()
  @IsString()
  staff_category_id?: string;

  @IsOptional()
  @IsString()
  status?: string;
}

export class CreateEmployeeDto {
  /**
   * Create the portal login as part of this request. Preferred over creating the
   * user first via POST /users: a failure here rolls the account back instead of
   * leaving an orphan that makes the retry collide on "Username already taken".
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => CreateEmployeePortalAccountDto)
  portal_account?: CreateEmployeePortalAccountDto;

  @IsOptional() @IsString()
  user_id?: string;

  @IsOptional() @IsString()
  cnic?: string;

  @IsOptional() @IsString()
  join_date?: string;

  @IsOptional() @IsString()
  employment_type?: string;

  @IsOptional()
  @IsEnum(EmployeeStatus)
  employment_status?: EmployeeStatus;

  // TAFSD-275: sub-status under ACTIVE. Null for LEFT / TERMINATED.
  @IsOptional()
  @IsEnum(EmploymentSubtype)
  employment_subtype?: EmploymentSubtype;

  @IsOptional() @IsInt()
  department_id?: number;

  @IsOptional() @IsInt()
  reporting_manager_id?: number;

  @IsOptional() @IsString()
  employee_code?: string;

  @IsOptional() @IsString()
  employee_code_dep?: string;

  @IsOptional() @IsString()
  employee_code_number?: string;

  @IsOptional() @IsString()
  full_name?: string;

  @IsOptional() @IsString()
  father_name?: string;

  @IsOptional() @IsString()
  mother_name?: string;

  @IsOptional() @IsString()
  date_of_birth?: string;

  @IsOptional() @IsString()
  address?: string;

  @IsOptional() @IsString()
  personal_phone?: string;

  @IsOptional() @IsString()
  secondary_phone?: string;

  @IsOptional() @IsString()
  personal_email?: string;

  @IsOptional() @IsString() @MaxLength(100)
  job_title?: string;

  @IsOptional() @IsInt()
  staff_category_id?: number | null;

  @IsOptional() @IsInt()
  segment_id?: number | null;

  @IsOptional() @IsString()
  job_description?: string;

  @IsOptional() @IsString()
  notes?: string;

  @IsOptional() @IsString()
  reporting_time?: string;

  @IsOptional() @IsString()
  leaving_time?: string;

  @IsOptional() @IsEnum(CheckInSource)
  check_in_source?: CheckInSource;

  @IsOptional() @IsInt() @Min(0)
  late_relaxation_minutes?: number;

  @IsOptional() @IsNumber()
  monthly_pay?: number;

  @IsOptional() @IsBoolean()
  payroll_enabled?: boolean;

  /** TAFSD-278: legally exempt from EOBI — payroll skips it entirely. */
  @IsOptional() @IsBoolean()
  eobi_exempt?: boolean;

  /** TAFSD-278: legally exempt from SESSI — payroll skips it entirely. */
  @IsOptional() @IsBoolean()
  sessi_exempt?: boolean;

  /** TAFSD-437: payroll makes no attendance deductions for this employee. */
  @IsOptional() @IsBoolean()
  always_full_pay?: boolean;

  @IsOptional() @IsInt()
  campus_id?: number;

  @IsOptional() @IsInt()
  days_per_week?: number;

  @IsOptional() @IsString()
  photo_url?: string | null;

  @IsOptional() @IsString()
  father_photo_url?: string | null;

  @IsOptional() @IsString()
  father_cnic?: string | null;

  @IsOptional() @IsString()
  mother_photo_url?: string | null;

  @IsOptional() @IsString()
  mother_cnic?: string | null;

  @IsOptional() @IsString()
  spouse_name?: string | null;

  @IsOptional() @IsString()
  spouse_cnic?: string | null;

  @IsOptional() @IsString()
  spouse_photo_url?: string | null;

  @IsOptional() @IsString()
  account_number?: string;

  @IsOptional() @IsString()
  bank_name?: string;

  @IsOptional() @IsString()
  emergency_contact_name?: string;

  @IsOptional() @IsString()
  emergency_contact_phone?: string;

  @IsOptional() @IsString()
  emergency_contact_relationship?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ClassSectionAssignmentDto)
  class_section_assignments?: ClassSectionAssignmentDto[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  packIds?: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TileGrantDto)
  tileGrants?: TileGrantDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PreviousEmployerDto)
  previous_employers?: PreviousEmployerDto[];

  /**
   * TAFSD-377: a custom working-day pattern and per-weekday timings, saved
   * with the new employee so the ONBOARDED period carries them. Create only;
   * an existing employee changes these through their own endpoints.
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => WorkScheduleDayDto)
  work_schedule?: WorkScheduleDayDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DayTimingDto)
  day_timings?: DayTimingDto[];
}

export class UpdateEmployeeDto extends CreateEmployeeDto { }

export class UpdateEmployeeStatusDto {
  @IsEnum(EmployeeStatus)
  status: EmployeeStatus;

  /** Optional reason stored on the progression period (e.g. Mark as Left note). */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;

  /**
   * Last day the employee worked (YYYY-MM-DD). Only meaningful for LEFT /
   * TERMINATED; defaults to today when omitted. Payroll pays the cycle from its
   * start up to and including this date.
   */
  @IsOptional()
  @IsDateString()
  date_of_leaving?: string;

  /**
   * Date of rejoining (YYYY-MM-DD). Only meaningful when a LEFT / TERMINATED
   * employee is brought back: it replaces their date of joining. Omitted, the
   * original date of joining is kept.
   */
  @IsOptional()
  @IsDateString()
  join_date?: string;

  /** Subtype when bringing someone back to ACTIVE. Defaults to NON_PERMANENT. */
  @IsOptional()
  @IsEnum(EmploymentSubtype)
  employment_subtype?: EmploymentSubtype;
}

export class UpdateEmployeeLeavingDateDto {
  @IsDateString()
  date_of_leaving: string;
}

export class PreviousEmployerDto {
  @IsOptional()
  @IsInt()
  id?: number;

  @IsString()
  @MaxLength(100)
  employer_name: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  location?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  job_title?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  employed_from?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  employed_to?: string | null;

  @IsOptional()
  @IsString()
  reason_for_leaving?: string | null;
}

export class WorkScheduleDayDto {
  @IsInt()
  day_of_week: number;

  @IsOptional()
  @IsBoolean()
  is_working?: boolean;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

/** TAFSD-363: one weekday's own timings. A null side uses the normal time. */
export class DayTimingDto {
  @IsInt()
  @Min(0)
  @Max(6)
  day_of_week: number;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Matches(HHMM, { message: 'reporting_time must be HH:MM' })
  reporting_time?: string | null;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Matches(HHMM, { message: 'leaving_time must be HH:MM' })
  leaving_time?: string | null;
}

/** Replaces all of the employee's per-weekday timings. An empty list clears them. */
export class UpdateDayTimingsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DayTimingDto)
  days: DayTimingDto[];
}

/** Sets (or, with both times null, clears) one weekday's timings for many employees. */
export class BulkDayTimingDto extends DayTimingDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsInt({ each: true })
  employee_ids: number[];

  /** TAFSD-369: YYYY-MM-DD; defaults to today. A later date schedules the change. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from?: string;
  /** TAFSD-439: apply even when the timings changed again later (see EmployeeTimingsService). */
  @IsOptional()
  @IsBoolean()
  override_later_changes?: boolean;
}

/** TAFSD-372: monthly pay effective from a date (null clears it). */
export class PayChangeDto {
  @ValidateIf((_o, v) => v !== null)
  @IsNumber()
  @Min(0)
  monthly_pay: number | null;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string | null;
}

/** TAFSD-369: change timings / working days effective from a date. Omitted fields keep their value. */
export class TimingsChangeDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from?: string;

  @IsOptional()
  @IsEnum(CheckInSource)
  check_in_source?: 'FIXED' | 'TIMETABLE';

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Matches(HHMM, { message: 'reporting_time must be HH:MM' })
  reporting_time?: string | null;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Matches(HHMM, { message: 'leaving_time must be HH:MM' })
  leaving_time?: string | null;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(240)
  late_relaxation_minutes?: number | null;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsArray()
  @IsInt({ each: true })
  working_days?: number[] | null;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsInt()
  @Min(1)
  @Max(7)
  days_per_week?: number | null;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DayTimingDto)
  day_timings?: DayTimingDto[];

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string | null;

  /** TAFSD-439: apply even when the timings changed again later (see EmployeeTimingsService). */
  @IsOptional()
  @IsBoolean()
  override_later_changes?: boolean;
}

export class UpdateWorkScheduleDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => WorkScheduleDayDto)
  days: WorkScheduleDayDto[];
}

export class UpdateEmployeeAccountDto {
  @IsOptional() @IsEmail()
  email?: string;

  @IsOptional()
  @IsEnum(StaffRole)
  role?: StaffRole;

  @IsOptional() @IsInt()
  campus_id?: number | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  allowed_class_ids?: number[];
}

export class ResetEmployeePasswordDto {
  @IsString()
  @MinLength(8)
  password: string;
}

export class ChangeEmployeeUsernameDto {
  @IsString()
  @MinLength(3)
  username: string;
}

const nullIfEmpty = (value?: string | null) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

const upperOrNull = (value?: string | null) => {
  const normalized = nullIfEmpty(value);
  return normalized ? normalized.toUpperCase() : normalized;
};

const includeRelations = {
  users: {
    select: {
      id: true,
      username: true,
      full_name: true,
      role: true,
      email: true,
      is_active: true,
      campus_id: true,
      allowed_class_ids: true,
    },
  },
  departments: true,
  staff_categories: true,
  segments: true,
  campuses: true,
  reporting_manager: {
    include: { users: { select: { full_name: true } } }
  },
  employee_class_section_assignments: {
    include: {
      classes: { include: { segments: true } },
      sections: true,
      ...ASSIGNMENT_SUBJECTS_INCLUDE,
    },
  },
  device_user_mappings: true,
  employee_previous_employers: {
    orderBy: { id: 'desc' as const },
  },
  // TAFSD-363: the timings snapshot on progression periods reads these.
  employee_work_schedules: { select: { day_of_week: true, is_working: true } },
  employee_day_timings: {
    select: { day_of_week: true, reporting_time: true, leaving_time: true },
    orderBy: { day_of_week: 'asc' as const },
  },
};

/**
 * Lean projection for the directory list: only the fields the employee cards and
 * their filters/audits read. The detail panel re-fetches the full record via
 * findOne when a card is opened, so the heavy relations (class/section
 * assignments, work schedules, reporting-manager join, full user row) are left
 * out of the list payload.
 */
const listSelect = {
  id: true,
  full_name: true,
  cnic: true,
  join_date: true,
  monthly_pay: true,
  photo_url: true,
  employee_code: true,
  employment_status: true,
  employment_subtype: true,
  // TAFSD-458: the payroll generate picker shows who a run can't pay.
  payroll_enabled: true,
  date_of_leaving: true,
  job_title: true,
  personal_phone: true,
  campus_id: true,
  department_id: true,
  staff_category_id: true,
  segment_id: true,
  check_in_source: true,
  reporting_time: true,
  leaving_time: true,
  users: { select: { full_name: true } },
  campuses: { select: { id: true, campus_name: true } },
  departments: { select: { id: true, name: true } },
  // department_id feeds the Directory's Category filter, which only offers the
  // picked departments' categories (TAFSD-276/368).
  staff_categories: { select: { id: true, name: true, code: true, department_id: true } },
  segments: { select: { id: true, name: true } },
  device_user_mappings: { select: { device_sn: true, is_active: true } },
};

/** Accepts HH:MM or HH:MM:SS. Throws BadRequestException for unparseable values. */
const TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Monday-first, matching how HR reads a week.
const WEEKDAY_LOG_ORDER = [1, 2, 3, 4, 5, 6, 0];

/** Working days as a readable list for audit logs, e.g. "Tue, Thu (2 days/week)". */
function describeWorkingDays(working: Set<number>): string {
  const days = WEEKDAY_LOG_ORDER.filter((d) => working.has(d)).map((d) => WEEKDAY_LABELS[d]);
  if (days.length === 0) return 'no working days';
  return `${days.join(', ')} (${days.length} day${days.length === 1 ? '' : 's'}/week)`;
}

/** The weekday set the attendance/payroll fallback assumes from days_per_week alone. */
function defaultWorkingDays(daysPerWeek: number | null): Set<number> {
  const n = daysPerWeek ?? 5;
  const set = new Set([1, 2, 3, 4, 5]);
  if (n >= 6) set.add(6);
  if (n >= 7) set.add(0);
  return set;
}

/** Normalises a stored TIME column or an "HH:MM[:SS]" input to "HH:MM" so diffs compare like with like. */
function timeForLog(value: unknown): string {
  if (value == null || value === '') return '';
  if (value instanceof Date) return value.toISOString().slice(11, 16);
  return String(value).slice(0, 5);
}

function toTime(value?: string | null, fieldLabel = 'time'): Date | null {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const match = raw.match(TIME_RE);
  if (!match) {
    throw new BadRequestException(`Invalid ${fieldLabel} "${raw}". Use HH:MM (e.g. 07:30).`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] != null ? Number(match[3]) : 0;
  if (hours > 23 || minutes > 59 || seconds > 59) {
    throw new BadRequestException(`Invalid ${fieldLabel} "${raw}". Use HH:MM (e.g. 07:30).`);
  }

  const iso =
    `1970-01-01T${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')}Z`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`Invalid ${fieldLabel} "${raw}". Use HH:MM (e.g. 07:30).`);
  }
  return parsed;
}


@Injectable()
export class EmployeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    private readonly caslAbilityFactory: CaslAbilityFactory,
    private readonly accessService: AccessService,
    private readonly employeeProgression: EmployeeProgressionService,
    private readonly scope: ScopeService,
    private readonly segments: SegmentsService,
  ) { }

  /**
   * Columns that decide whether an employee is inside a caller's scope.
   * Employees are scoped by campus / segment / department / staff category --
   * NOT by class or section, because an employee's link to a class is an
   * assignment, not an attribute (see common/scope/scope.types.ts).
   */
  private static readonly SCOPE_SELECT = {
    user_id: true,
    campus_id: true,
    segment_id: true,
    department_id: true,
    staff_category_id: true,
  } as const;

  /**
   * Gives a freshly linked employee login the Staff App tabs every employee
   * gets (attendance, timetable, payroll, leave) via the "Employee
   * self-service" system pack — the same pack migration 20260916130000
   * backfilled onto every existing employee login.
   *
   * Only on a NEW link, never on an ordinary edit: an admin who took the pack
   * away from someone must not see it come back because the record was saved.
   *
   * Never allowed to fail the employee save. It runs inside the caller's
   * transaction, where any error would abort everything, so each thing that
   * could fail is checked first and the grant is skipped instead.
   */
  private async grantStaffAppSelfService(
    tx: Prisma.TransactionClient,
    userId: string,
    caller?: IJwtStaffPayload,
  ) {
    const pack = await tx.access_packs.findUnique({
      where: { name: EMPLOYEE_SELF_SERVICE_PACK },
      select: { id: true },
    });
    if (!pack) return;

    const actorId = caller?.sub ?? SEED_ACTOR_ID;
    const actor = await tx.users.findUnique({ where: { id: actorId }, select: { id: true } });
    if (!actor) return;

    await tx.user_access_packs.upsert({
      where: { user_id_pack_id: { user_id: userId, pack_id: pack.id } },
      update: {},
      create: { user_id: userId, pack_id: pack.id, assigned_by: actor.id },
    });
  }

  /**
   * Loads an employee and confirms the caller may touch it.
   *
   * Throws NotFound -- never Forbidden -- when out of scope, so the directory
   * cannot be used to enumerate employees at other campuses by probing ids.
   */
  /** Scope check for callers outside this service (TAFSD-369 timings endpoints). */
  async assertCanEdit(id: number, caller?: IJwtStaffPayload) {
    await this.assertCanTouch(id, caller);
  }

  private async assertCanTouch(id: number, caller?: IJwtStaffPayload) {
    const row = await this.prisma.employee_profiles.findUnique({
      where: { id },
      select: EmployeesService.SCOPE_SELECT,
    });
    if (!row || (caller && !this.scope.canSeeEmployee(caller, row))) {
      throw new NotFoundException(`Employee profile with ID ${id} not found`);
    }
    return row;
  }

  /** Linking a login to a record: never your own login, never a SUPER_ADMIN's. */
  private async assertMayLinkLogin(userId: string, caller?: IJwtStaffPayload) {
    if (!caller || caller.role === StaffRole.SUPER_ADMIN) return;
    const login = await this.prisma.users.findUnique({ where: { id: userId }, select: { id: true, role: true } });
    if (login) this.accessService.assertMayManageUser(caller, login);
  }

  private async portalLogin(userId: string) {
    const login = await this.prisma.users.findUnique({ where: { id: userId }, select: { id: true, role: true } });
    if (!login) throw new BadRequestException('This employee has no linked portal account.');
    return login;
  }

  /** Revealing a password or renaming a login: never one above the caller (TAFSD-365). */
  private async assertCredentialsReachable(employeeId: number, caller?: IJwtStaffPayload) {
    const row = await this.prisma.employee_profiles.findUnique({ where: { id: employeeId }, select: { user_id: true } });
    if (row?.user_id) await this.accessService.assertNotAbove(caller, await this.portalLogin(row.user_id));
  }

  /**
   * assertCanTouch for writes: in scope, and not the caller's own record or a
   * SUPER_ADMIN's (see assertMayChangeRecordOf). Every route that changes an
   * employee goes through here, so a delegate cannot raise their own pay,
   * close their own file, or offboard the account that administers them.
   */
  private async assertCanChange(id: number, caller?: IJwtStaffPayload) {
    const row = await this.assertCanTouch(id, caller);
    if (caller && caller.role !== StaffRole.SUPER_ADMIN) {
      const link = await this.prisma.employee_profiles.findUnique({
        where: { id },
        select: { user_id: true, users: { select: { role: true } } },
      });
      assertMayChangeRecordOf(caller, { userId: link?.user_id, userRole: link?.users?.role }, 'employee record');
    }
    return row;
  }

  /**
   * Authorises an edit field by field against `<tab>.edit`.
   *
   * A caller whose session predates sub-permissions (no `actions`) is left
   * alone: the coarse CASL check already gated them, and failing closed here
   * would lock out every open session for 90 days until their token rotates.
   * The route-level @RequireAction is the boundary that does fail closed.
   */
  private assertFieldsEditable(dto: object, caller?: IJwtStaffPayload, opts?: { registering?: boolean }) {
    if (!caller || caller.role === StaffRole.SUPER_ADMIN) return;

    const sent = Object.entries(dto)
      .filter(([, v]) => v !== undefined)
      .map(([field]) => field);
    // Access grants belong to People & Access. An empty list grants nothing.
    const grants = sent.filter((f) => {
      if (!EMPLOYEE_ACCESS_GRANT_FIELDS.includes(f)) return false;
      const v = (dto as Record<string, unknown>)[f];
      return !(Array.isArray(v) && v.length === 0);
    });
    if (grants.length > 0 && !(caller.actions ?? []).includes('system.people_access#access.edit')) {
      throw new ForbiddenException(`You do not have permission to give access: ${grants.join(', ')}.`);
    }

    // The Register Employee tile fills the whole intake form by design; its
    // `create` action is the grant. Tab partitioning is for the Directory.
    if (opts?.registering) return;
    if (caller.actions === undefined) return;

    const held = new Set(caller.actions);
    const denied = sent.filter((field) => {
      const override = EMPLOYEE_FIELD_ACTION_OVERRIDES[field];
      const actionId = override ?? (EMPLOYEE_FIELD_TAB_MAP[field]
        ? `${EMPLOYEE_FIELD_TAB_MAP[field]}.edit`
        : null);
      if (!actionId) return false;
      return !held.has(`${EMPLOYEE_DIRECTORY_TILE_ID}#${actionId}`);
    });

    if (denied.length > 0) {
      throw new ForbiddenException(
        `You do not have permission to edit: ${denied.join(', ')}.`,
      );
    }
  }


  /**
   * Confirms the caller may place an employee at this destination, so a scoped
   * user cannot create or move someone outside their own reach.
   */
  private assertDestinationInScope(
    caller: IJwtStaffPayload | undefined,
    dest: {
      campus_id?: number | null;
      segment_id?: number | null;
      department_id?: number | null;
      staff_category_id?: number | null;
    },
  ) {
    if (!caller) return;
    if (dest.campus_id !== undefined) this.scope.assertCampus(caller, dest.campus_id);
    if (dest.segment_id !== undefined) this.scope.assertSegment(caller, dest.segment_id);
    if (dest.department_id !== undefined) this.scope.assertDepartment(caller, dest.department_id);
    if (dest.staff_category_id !== undefined) {
      this.scope.assertStaffCategory(caller, dest.staff_category_id);
    }
  }

  /**
   * TAFSD-777: resolve the class/section links a save will write (campus and
   * subjects, against what the employee has now) and check them up front, so a
   * bad payload is a 400, not a unique / foreign-key failure inside the save:
   * a (campus, class, section) once per employee, every campus and subject
   * real, and a new link at a campus the caller can reach.
   */
  private async resolveAssignmentsForSave(
    employeeId: number | null,
    assignments: ClassSectionAssignmentInput[] | null | undefined,
    homeCampusId: number | null,
    caller?: IJwtStaffPayload,
  ): Promise<ResolvedClassSectionAssignment[]> {
    if (!assignments?.length) return [];
    const existing = employeeId
      ? await this.prisma.employee_class_section_assignments.findMany({
        where: { employee_id: employeeId },
        select: { campus_id: true, class_id: true, section_id: true, subjects: { select: { subject_id: true } } },
      })
      : [];
    let resolved: ResolvedClassSectionAssignment[];
    try {
      resolved = resolveClassSectionAssignments(existing, assignments, homeCampusId);
    } catch (err) {
      if (err instanceof DuplicateClassSectionError) {
        throw new BadRequestException(
          `A class/section is listed twice at the same campus (campus ${err.campusId}, class ${err.classId}, section ${err.sectionId}). Put each section in one row.`,
        );
      }
      if (err instanceof MissingCampusError) {
        throw new BadRequestException('Set the employee\'s campus, or give each class/section a campus.');
      }
      throw err;
    }

    const campusIds = [...new Set(resolved.map((a) => a.campus_id))];
    const campuses = await this.prisma.campuses.findMany({ where: { id: { in: campusIds } }, select: { id: true } });
    if (campuses.length !== campusIds.length) {
      const known = new Set(campuses.map((c) => c.id));
      throw new BadRequestException(`Unknown campus id(s): ${campusIds.filter((c) => !known.has(c)).join(', ')}.`);
    }
    if (caller) {
      const saved = new Set(existing.map((e) => `${e.campus_id}:${e.class_id}:${e.section_id}`));
      for (const a of resolved) {
        if (!saved.has(`${a.campus_id}:${a.class_id}:${a.section_id}`)) this.scope.assertCampus(caller, a.campus_id);
      }
    }

    const subjectIds = [...new Set(resolved.flatMap((a) => a.subject_ids))];
    if (subjectIds.length) {
      const found = await this.prisma.subjects.findMany({ where: { id: { in: subjectIds } }, select: { id: true } });
      if (found.length !== subjectIds.length) {
        const known = new Set(found.map((f) => f.id));
        const missing = subjectIds.filter((sid) => !known.has(sid));
        throw new BadRequestException(`Unknown subject id(s): ${missing.join(', ')}.`);
      }
    }
    return resolved;
  }

  /** Snapshot the tracked employment state of an employee_profiles row (with relations loaded). */
  private progressionSnapshotFrom(row: any): EmployeeProgressionSnapshot {
    return {
      ...progressionSnapshotFromRow(row),
      // Only when the row carries the schedule relations; otherwise the open
      // period's timings carry forward rather than reading as "all cleared".
      timings:
        row.employee_work_schedules !== undefined && row.employee_day_timings !== undefined
          ? timingsSnapshotFrom(row)
          : undefined,
    };
  }

  /**
   * TAFSD-363: after a timings write outside updateEmployee (working days,
   * per-weekday timings), record it on the progression timeline. A no-op
   * when nothing tracked actually changed.
   */
  private async recordTimingProgression(employeeId: number, changedBy: string | null) {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.employee_profiles.findUnique({ where: { id: employeeId }, include: includeRelations });
      if (!row) return;
      await this.employeeProgression.recordProgressionChange(tx, {
        employeeId,
        ...this.progressionSnapshotFrom(row),
        changeType: 'TIMING_CHANGED',
        changedBy,
      });
    });
  }

  /** Full employment-history timeline for one employee, newest-relevant fields resolved. */
  async getProgressionPeriods(id: number, caller?: IJwtStaffPayload) {
    await this.assertCanTouch(id, caller);
    const periods = await this.prisma.employee_progression_periods.findMany({
      where: { employee_id: id },
      orderBy: { valid_from: 'asc' },
      include: {
        campuses: { select: { campus_name: true } },
        segments: { select: { name: true, code: true } },
        departments: { select: { name: true } },
        staff_categories: { select: { name: true, code: true } },
      },
    });

    const managerIds = [
      ...new Set(
        periods
          .map((p) => p.reporting_manager_id)
          .filter((mid): mid is number => mid != null),
      ),
    ];
    const managers =
      managerIds.length === 0
        ? []
        : await this.prisma.employee_profiles.findMany({
          where: { id: { in: managerIds } },
          select: { id: true, full_name: true },
        });
    const managerNameById = new Map(managers.map((m) => [m.id, m.full_name]));

    return periods.map((p) => ({
      ...p,
      reporting_manager: p.reporting_manager_id
        ? {
          id: p.reporting_manager_id,
          full_name: managerNameById.get(p.reporting_manager_id) ?? null,
        }
        : null,
    }));
  }

  async exportExcel(query: ExportEmployeesDto = {}, caller?: IJwtStaffPayload): Promise<Buffer> {
    // Scope is applied to the export as well -- otherwise it is a trivial way
    // to read every employee a scoped user cannot see in the directory.
    const where: Prisma.employee_profilesWhereInput = caller
      ? { ...this.scope.whereForEmployees(caller) }
      : {};

    if (query.ids) {
      const idList = query.ids
        .split(',')
        .map((id) => Number(id.trim()))
        .filter((n) => !isNaN(n) && n > 0);
      if (idList.length > 0) {
        where.id = { in: idList };
      }
    } else {
      if (query.campus_id) {
        const campusIds = query.campus_id.split(',').map((n) => Number(n.trim())).filter((n) => !isNaN(n));
        if (campusIds.length > 0) where.campus_id = { in: campusIds };
      }
      if (query.department_id) {
        const deptIds = query.department_id.split(',').map((n) => Number(n.trim())).filter((n) => !isNaN(n));
        if (deptIds.length > 0) where.department_id = { in: deptIds };
      }
      if (query.staff_category_id) {
        const catIds = query.staff_category_id.split(',').map((n) => Number(n.trim())).filter((n) => !isNaN(n));
        if (catIds.length > 0) where.staff_category_id = { in: catIds };
      }
      if (query.status) {
        const statuses = query.status.split(',').map((s) => s.trim()) as EmployeeStatus[];
        if (statuses.length > 0) where.employment_status = { in: statuses };
      }
      if (query.search) {
        const q = query.search.trim();
        where.OR = [
          { full_name: { contains: q, mode: 'insensitive' } },
          { employee_code: { contains: q, mode: 'insensitive' } },
          { cnic: { contains: q, mode: 'insensitive' } },
          { job_title: { contains: q, mode: 'insensitive' } },
        ];
      }
    }

    const employees = await this.prisma.employee_profiles.findMany({
      where,
      include: includeRelations,
      orderBy: { id: 'asc' },
    });

    const columns = query.columns
      ? query.columns.split(',').map((c) => c.trim()).filter(Boolean)
      : undefined;

    return buildMasterEmployeesExcelBuffer(employees as any, columns);
  }

  async exportMasterExcel(query: ExportEmployeesDto = {}, caller?: IJwtStaffPayload): Promise<Buffer> {
    return this.exportExcel(query, caller);
  }

  /** Ensure staff category belongs to the employee's department. */
  private async assertCategoryMatchesDepartment(
    departmentId: number | null | undefined,
    staffCategoryId: number | null | undefined,
  ) {
    if (staffCategoryId == null) return;
    const category = await this.prisma.staff_categories.findUnique({
      where: { id: staffCategoryId },
      select: { id: true, department_id: true, name: true },
    });
    if (!category) {
      throw new BadRequestException(`Staff category ${staffCategoryId} not found`);
    }
    if (departmentId == null) {
      throw new BadRequestException('department_id is required when assigning a staff category');
    }
    if (category.department_id !== departmentId) {
      throw new BadRequestException(
        `Staff category "${category.name}" does not belong to the selected department`,
      );
    }
  }

  /** Throws ConflictException if the CNIC already belongs to another employee profile */
  private async assertCnicAvailable(cnic: string, excludeId?: number) {
    const existing = await this.prisma.employee_profiles.findFirst({
      where: {
        cnic: { equals: cnic, mode: 'insensitive' },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true, full_name: true, employee_code: true },
    });
    if (existing) {
      const who = existing.full_name || existing.employee_code || `profile #${existing.id}`;
      throw new ConflictException(
        `CNIC "${cnic}" already belongs to ${who}. Open that profile instead of creating a second one.`,
      );
    }
  }

  /** Turns a raw unique-constraint violation into a message naming the field the admin typed. */
  private conflictFromUniqueViolation(err: unknown): ConflictException | null {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return null;
    const target = (err.meta as { target?: unknown } | undefined)?.target;
    const fields = (Array.isArray(target) ? target : [target]).map((f) => String(f ?? ''));
    const hits = (name: string) => fields.some((f) => f.includes(name));
    if (hits('cnic')) return new ConflictException('That CNIC is already on another employee profile.');
    if (hits('employee_code')) return new ConflictException('That employee code is already assigned to another employee.');
    if (hits('username')) return new ConflictException('Username already taken.');
    if (hits('user_id')) return new ConflictException('That portal account is already linked to another employee profile.');
    if (hits('one_open_per_employee') || hits('employee_progression')) {
      return new ConflictException(
        'Could not record employment history for this employee (open progression period already exists). Retry or contact an admin.',
      );
    }
    return new ConflictException('A conflicting employee record already exists. Refresh and try again.');
  }

  /**
   * Maps common Prisma failures to HttpExceptions so the webapp does not show a
   * bare "Internal server error" for fixable data/schema problems.
   */
  private httpExceptionFromDbError(err: unknown): Error | null {
    const conflict = this.conflictFromUniqueViolation(err);
    if (conflict) return conflict;

    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      const meta = (err.meta ?? {}) as Record<string, unknown>;
      if (err.code === 'P2000') {
        const col = String(meta.column_name ?? meta.column ?? 'a field');
        return new BadRequestException(`Value too long for ${col}. Shorten it and try again.`);
      }
      if (err.code === 'P2003') {
        return new BadRequestException(
          'Invalid reference (campus, department, category, segment, manager, or class assignment). Check selections and try again.',
        );
      }
      if (err.code === 'P2021' || err.code === 'P2022') {
        return new BadRequestException(
          'Database schema is out of date (missing table or column). Ask an admin to run pending migrations, then retry.',
        );
      }
    }

    if (err instanceof Prisma.PrismaClientValidationError) {
      if (/Invalid.*Date|Provided Date object is invalid/i.test(err.message)) {
        return new BadRequestException(
          'Invalid date or time value. Check join date, date of birth, and check-in/out times.',
        );
      }
      return new BadRequestException('Invalid employee data. Check required fields and try again.');
    }

    return null;
  }

  /** Employee HR prefix — never student G.R. (KF-A / A-N on campuses.campus_prefix). */
  private async resolveCampusPrefix(campusId: number | null | undefined): Promise<string | null> {
    if (campusId == null) return null;
    const campus = await this.prisma.campuses.findUnique({
      where: { id: campusId },
      select: { campus_prefix: true },
    });
    return resolveEmployeeCampusPrefix(campusId, campus?.campus_prefix);
  }

  /** Throws ConflictException if employee_code is already taken by another record */
  private async assertCodeAvailable(code: string, excludeId?: number) {
    const existing = await this.prisma.employee_profiles.findFirst({
      where: {
        employee_code: { equals: code, mode: 'insensitive' },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true, full_name: true },
    });
    if (existing) {
      const who = existing.full_name ? ` (${existing.full_name})` : '';
      throw new ConflictException(
        `Employee code "${code}" is already assigned to another employee${who}. Please choose a different code.`
      );
    }
  }

  async findAll(summary = false, caller?: IJwtStaffPayload) {
    // An unrestricted caller yields {} here, so the query is byte-identical to
    // what it was before scope existed.
    const where = caller ? this.scope.whereForEmployees(caller) : {};
    if (summary) {
      return this.prisma.employee_profiles.findMany({ where, select: listSelect });
    }
    return this.prisma.employee_profiles.findMany({
      where,
      include: includeRelations
    });
  }

  /**
   * Lean, safe-to-share employee list for pickers: no CNIC, pay, phone or
   * schedule. `has_monthly_pay` stands in for the amount (Payroll's test run
   * only needs to know whether pay is set).
   */
  async listPicker(caller: IJwtStaffPayload) {
    const rows = await this.prisma.employee_profiles.findMany({
      where: this.scope.whereForEmployees(caller),
      select: {
        id: true,
        full_name: true,
        employee_code: true,
        job_title: true,
        photo_url: true,
        employment_status: true,
        campus_id: true,
        department_id: true,
        staff_category_id: true,
        segment_id: true,
        monthly_pay: true,
        users: { select: { full_name: true } },
        campuses: { select: { id: true, campus_name: true } },
        departments: { select: { id: true, name: true } },
        staff_categories: { select: { id: true, name: true, code: true } },
        segments: { select: { id: true, code: true, name: true, display_order: true } },
        employee_class_section_assignments: {
          select: {
            id: true,
            class_id: true,
            section_id: true,
            classes: { select: { description: true, class_code: true, segment_id: true } },
            sections: { select: { description: true } },
          },
        },
      },
      orderBy: { full_name: 'asc' },
    });
    return rows.map(({ monthly_pay, ...rest }) => ({ ...rest, has_monthly_pay: monthly_pay != null }));
  }

  async findOne(id: number, caller?: IJwtStaffPayload) {
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id },
      include: includeRelations
    });
    // Out of scope is reported as "not found" so ids cannot be probed.
    if (!employee || (caller && !this.scope.canSeeEmployee(caller, employee))) {
      throw new NotFoundException(`Employee profile with ID ${id} not found`);
    }
    return employee;
  }

  async getMine(userId: string) {
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { user_id: userId },
      select: {
        id: true,
        employee_code: true,
        employee_code_dep: true,
        employee_code_number: true,
        full_name: true,
        job_title: true,
        staff_category_id: true,
        join_date: true,
        personal_phone: true,
        personal_email: true,
        photo_url: true,
        is_permanent_employee: true,
        employment_status: true,
        employment_subtype: true,
        campuses: { select: { id: true, campus_name: true } },
        departments: { select: { id: true, name: true } },
        staff_categories: { select: { id: true, code: true, name: true, department_id: true } },
        users: { select: { id: true, username: true, full_name: true, role: true } },
      },
    });
    if (!employee) {
      throw new ForbiddenException('No employee profile is linked to this account');
    }
    return employee;
  }

  async create(dto: CreateEmployeeDto, changedBy?: string, caller?: IJwtStaffPayload) {
    this.assertFieldsEditable(dto, caller, {
      registering: !!caller?.actions?.includes('hr.register_employee#create'),
    });
    if (dto.reporting_manager_id) throw new BadRequestException(REPORTING_MANAGER_MOVED);
    if (dto.user_id) await this.assertMayLinkLogin(dto.user_id, caller);
    // Checked BEFORE anything is written: refusing the packs/tiles only after
    // the employee and login were committed would leave a half-made person.
    if (caller && caller.role !== StaffRole.SUPER_ADMIN && (dto.packIds?.length || dto.tileGrants?.length)) {
      const role = dto.portal_account?.role ?? StaffRole.EMPLOYEE;
      const [before, after] = await Promise.all([
        this.accessService.effectiveWith(null, role),
        this.accessService.effectiveWith(null, role, {
          packIds: dto.packIds ?? [],
          grants: (dto.tileGrants ?? []).map((g) => ({ tileId: g.tileId, allow: g.allow })),
        }),
      ]);
      await this.accessService.assertNoLeak(caller, before, after);
    }
    this.assertDestinationInScope(caller, {
      campus_id: dto.campus_id ?? null,
      segment_id: dto.segment_id ?? null,
      department_id: dto.department_id ?? null,
      staff_category_id: dto.staff_category_id ?? null,
    });
    // A campus only runs some segments (campus_segments). The form narrows the
    // picker, but the rule has to hold for direct API callers too.
    await this.segments.assertSegmentAllowedAtCampus(
      dto.campus_id ?? null,
      dto.segment_id ?? null,
    );
    const {
      class_section_assignments,
      employment_status,
      portal_account,
      packIds,
      tileGrants,
      payroll_enabled,
      previous_employers,
      work_schedule,
      day_timings,
      ...rest
    } = dto;

    const timesOmitted = !rest.reporting_time || !rest.leaving_time;
    const effectiveCheckInSource =
      rest.check_in_source ?? (timesOmitted ? CheckInSource.TIMETABLE : CheckInSource.FIXED);
    if (effectiveCheckInSource === CheckInSource.FIXED && (!rest.reporting_time || !rest.leaving_time)) {
      throw new BadRequestException('Expected check-in and check-out times are required when payroll uses fixed times.');
    }

    const codeFields = resolveEmployeeCodeFields({
      ...rest,
      campusPrefix: await this.resolveCampusPrefix(rest.campus_id ?? null),
    });
    const scheduleDays = work_schedule?.length ? this.normaliseWorkSchedule(work_schedule) : [];
    const ownDayTimings =
      day_timings?.length && effectiveCheckInSource === CheckInSource.FIXED ? this.normaliseDayTimings(day_timings) : [];

    if (codeFields.employee_code) {
      await this.assertCodeAvailable(codeFields.employee_code);
    }
    if (rest.cnic) {
      await this.assertCnicAvailable(rest.cnic);
    }
    await this.assertCategoryMatchesDepartment(rest.department_id ?? null, rest.staff_category_id ?? null);
    // A new employee has nothing to keep: an omitted campus is the home campus,
    // an omitted subject_ids is "All subjects".
    const newAssignments = await this.resolveAssignmentsForSave(
      null,
      class_section_assignments,
      rest.campus_id ?? null,
      caller,
    );

    let status: EmployeeStatus = EmployeeStatus.ACTIVE;
    if (employment_status != null) {
      if (caller?.role !== StaffRole.SUPER_ADMIN) {
        throw new ForbiddenException('Only super admins can set employee status');
      }
      status = employment_status;
    }

    const account = await this.preparePortalAccount(portal_account, rest, caller);

    const reportingTime = toTime(rest.reporting_time, 'expected check-in time');
    const leavingTime = toTime(rest.leaving_time, 'expected check-out time');

    let record: any;
    try {
      record = await this.prisma.$transaction(async (tx) => {
        // The login is created inside the transaction so that any failure below —
        // a duplicate CNIC, a bad department — rolls the username back instead of
        // burning it and making the admin's retry collide.
        const userId = account
          ? (await tx.users.create({ data: account.data, select: { id: true } })).id
          : rest.user_id || null;

        const created = await tx.employee_profiles.create({
          data: {
            user_id: userId,
            cnic: rest.cnic || null,
            join_date: rest.join_date ? new Date(rest.join_date) : null,
            employment_type: rest.employment_type || null,
            employment_status: status,
            // TAFSD-376: a new joiner left unclassified starts NON_PERMANENT.
            ...permanenceFields(status, rest.employment_subtype ?? EmploymentSubtype.NON_PERMANENT),
            department_id: rest.department_id || null,
            employee_code: codeFields.employee_code,
            employee_code_dep: codeFields.employee_code_dep,
            employee_code_number: codeFields.employee_code_number,
            full_name: rest.full_name || null,
            father_name: rest.father_name || null,
            mother_name: rest.mother_name || null,
            date_of_birth: rest.date_of_birth ? new Date(rest.date_of_birth) : null,
            address: rest.address || null,
            personal_phone: rest.personal_phone || null,
            secondary_phone: rest.secondary_phone || null,
            personal_email: rest.personal_email || null,
            job_title: upperOrNull(rest.job_title),
            staff_category_id: rest.staff_category_id ?? null,
            segment_id: rest.segment_id ?? null,
            job_description: upperOrNull(rest.job_description),
            notes: rest.notes || null,
            reporting_time: reportingTime,
            leaving_time: leavingTime,
            check_in_source: effectiveCheckInSource,
            late_relaxation_minutes: rest.late_relaxation_minutes ?? null,
            monthly_pay: rest.monthly_pay ?? null,
            payroll_enabled: payroll_enabled ?? rest.monthly_pay != null,
            // TAFSD-445: settable at registration; the DTO always took them, create dropped them.
            eobi_exempt: rest.eobi_exempt ?? false,
            sessi_exempt: rest.sessi_exempt ?? false,
            always_full_pay: rest.always_full_pay ?? false,
            campus_id: rest.campus_id || null,
            days_per_week: rest.days_per_week ?? null,
            photo_url: rest.photo_url || null,
            father_photo_url: rest.father_photo_url || null,
            father_cnic: rest.father_cnic || null,
            mother_photo_url: rest.mother_photo_url || null,
            mother_cnic: rest.mother_cnic || null,
            spouse_name: rest.spouse_name || null,
            spouse_cnic: rest.spouse_cnic || null,
            spouse_photo_url: rest.spouse_photo_url || null,
            account_number: rest.account_number || null,
            bank_name: rest.bank_name || null,
            emergency_contact_name: rest.emergency_contact_name || null,
            emergency_contact_phone: rest.emergency_contact_phone || null,
            emergency_contact_relationship: rest.emergency_contact_relationship || null,
            employee_class_section_assignments: newAssignments.length
              ? {
                create: newAssignments.map((a) => ({
                  campus_id: a.campus_id,
                  class_id: a.class_id,
                  section_id: a.section_id,
                  subjects: a.subject_ids.length
                    ? { create: a.subject_ids.map((subject_id) => ({ subject_id })) }
                    : undefined,
                }))
              }
              : undefined,
            employee_previous_employers: previous_employers?.length
              ? {
                create: previous_employers
                  .filter((e) => e.employer_name?.trim())
                  .map((e) => ({
                    employer_name: e.employer_name.trim(),
                    location: e.location?.trim() || null,
                    job_title: e.job_title?.trim() || null,
                    employed_from: e.employed_from?.trim() || null,
                    employed_to: e.employed_to?.trim() || null,
                    reason_for_leaving: e.reason_for_leaving?.trim() || null,
                  })),
              }
              : undefined,
            employee_work_schedules: scheduleDays.length ? { create: scheduleDays } : undefined,
            employee_day_timings: ownDayTimings.length
              ? {
                create: ownDayTimings.map((d) => ({
                  day_of_week: d.day_of_week,
                  reporting_time: d.reporting_time ? parseHhmm(d.reporting_time) : null,
                  leaving_time: d.leaving_time ? parseHhmm(d.leaving_time) : null,
                })),
              }
              : undefined,
          },
          include: includeRelations,
        });

        if (userId) {
          await this.grantStaffAppSelfService(tx, userId, caller);
        }

        await this.employeeProgression.recordProgressionChange(tx, {
          employeeId: created.id,
          ...this.progressionSnapshotFrom(created),
          changeType: 'ONBOARDED',
          changedBy: changedBy ?? null,
          at: created.join_date ?? undefined,
        });

        return created;
      });
    } catch (err) {
      const mapped = this.httpExceptionFromDbError(err);
      if (mapped) throw mapped;
      throw err;
    }

    if (account) {
      this.auditLogs.log({
        entity_type: 'USER',
        entity_id: record.user_id,
        action: 'CREATED',
        section: 'system',
        new_value: `${account.data.username} (${account.data.role})`,
        changed_by: caller?.sub || changedBy || 'system',
        note: `Created user ${account.data.username} (#${record.user_id}) with role ${account.data.role}` +
          (account.data.campus_id ? `, campus #${account.data.campus_id}` : '') +
          (account.data.full_name ? `, name "${account.data.full_name}"` : '') +
          ' as part of employee registration.',
      });
    }
    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(record.id),
      action: 'CREATED',
      section: 'hr',
      new_value: record.full_name ?? record.employee_code ?? undefined,
      changed_by: changedBy ?? 'system',
    });

    if (record.user_id && ((packIds && packIds.length > 0) || (tileGrants && tileGrants.length > 0))) {
      if (!caller?.sub) {
        throw new BadRequestException('Cannot assign access packs without an authenticated actor');
      }
      await this.accessService.setUserAccess(
        record.user_id,
        { packIds: packIds ?? [], tileGrants: tileGrants ?? [] },
        caller.sub,
        caller.username || changedBy,
        caller,
      );
    }

    return record;
  }

  /**
   * Validates a requested portal login and returns the row to create, or null when
   * the caller did not ask for one. Everything that can be checked up front is
   * checked here so the transaction body stays a straight write.
   */
  private async preparePortalAccount(
    portalAccount: CreateEmployeePortalAccountDto | undefined,
    rest: Omit<CreateEmployeeDto, 'class_section_assignments' | 'employment_status' | 'portal_account'>,
    caller?: IJwtStaffPayload,
  ) {
    if (!portalAccount) return null;

    if (rest.user_id) {
      throw new BadRequestException(
        'Provide either an existing user_id to link or portal_account to create a new login — not both.',
      );
    }
    if (caller) {
      const ability = this.caslAbilityFactory.createForStaff(caller);
      if (!ability.can(Action.Create, 'User')) {
        throw new ForbiddenException('You do not have permission to create portal logins.');
      }
    }

    const username = portalAccount.username.trim();
    if (isLegacyTafsEmailUsername(username)) {
      throw new BadRequestException(
        'Usernames may no longer use the "@tafs.com" format — use a "name1.name2.name3" style username instead.',
      );
    }
    // Anyone registering staff may create the two base logins the form picks
    // on its own: EMPLOYEE (staff app self-service) and TEACHER (adds student
    // roll call and directory view; web tiles still need an explicit allow).
    // Any other role must carry nothing the caller lacks, and never
    // SUPER_ADMIN (AccessService.assertMayAssignRole, TAFSD-365).
    const role = portalAccount.role ?? StaffRole.EMPLOYEE;
    if (!DELEGABLE_LOGIN_ROLES.includes(role)) {
      await this.accessService.assertMayAssignRole(caller, role);
    }

    const taken = await this.prisma.users.findFirst({
      where: { username: { equals: username, mode: 'insensitive' } },
      select: { id: true, employee_profile: { select: { id: true, full_name: true } } },
    });
    if (taken) {
      const linked = taken.employee_profile;
      throw new ConflictException(
        linked
          ? `Username "${username}" already belongs to ${linked.full_name || `employee #${linked.id}`}. Choose a different username.`
          : `Username "${username}" is already taken by an account with no employee profile. Choose a different username, or link that account instead.`,
      );
    }

    const now = new Date();
    let password_hash: string;
    let password_reveal: string;
    try {
      password_hash = await bcrypt.hash(portalAccount.password, 10);
      password_reveal = encryptSecret(portalAccount.password);
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error && /JWT_SECRET/i.test(err.message)
          ? 'Server is missing JWT_SECRET — cannot store a recoverable portal password. Contact an admin.'
          : 'Could not prepare portal password. Contact an admin.',
      );
    }
    return {
      data: {
        id: uuidv4(),
        username,
        full_name: rest.full_name?.trim() || username,
        password_hash,
        password_reveal,
        role,
        campus_id: portalAccount.campus_id ?? rest.campus_id ?? null,
        allowed_class_ids: [],
        is_active: true,
        created_at: now,
        updated_at: now,
      },
    };
  }

  async update(id: number, dto: UpdateEmployeeDto, changedBy?: string, caller?: IJwtStaffPayload) {
    const touch = await this.assertCanChange(id, caller);
    // The Advanced form resends the linked login on every save. Resending the
    // same one is not a change, so only a different user_id needs SUPER_ADMIN.
    const { user_id: sentUserId, ...withoutLink } = dto;
    const linkChanged = sentUserId !== undefined && (sentUserId || null) !== (touch.user_id ?? null);
    // Same for the subtype (status.change, TAFSD-381): the form resends it on
    // every save, so only an actual change needs that action.
    const checked: Record<string, unknown> = { ...(linkChanged ? dto : withoutLink) };
    if (checked.employment_subtype !== undefined) {
      const stored = await this.prisma.employee_profiles.findUnique({
        where: { id },
        select: { employment_subtype: true },
      });
      if ((checked.employment_subtype ?? null) === (stored?.employment_subtype ?? null)) {
        delete checked.employment_subtype;
      }
    }
    this.assertFieldsEditable(checked, caller);
    if (linkChanged && sentUserId) await this.assertMayLinkLogin(sentUserId, caller);
    // Also check where it is being moved TO -- otherwise a scoped user could
    // reassign someone to a campus they cannot see and lose them.
    this.assertDestinationInScope(caller, {
      ...(dto.campus_id !== undefined ? { campus_id: dto.campus_id } : {}),
      ...(dto.segment_id !== undefined ? { segment_id: dto.segment_id } : {}),
      ...(dto.department_id !== undefined ? { department_id: dto.department_id } : {}),
      ...(dto.staff_category_id !== undefined ? { staff_category_id: dto.staff_category_id } : {}),
    });
    const existing = await this.findOne(id);

    // Check the pair the employee ends up with, not just the fields in the
    // patch: moving someone to a campus that does not run their current
    // segment is as wrong as picking a bad segment outright.
    if (dto.campus_id !== undefined || dto.segment_id !== undefined) {
      await this.segments.assertSegmentAllowedAtCampus(
        dto.campus_id !== undefined ? dto.campus_id : existing.campus_id,
        dto.segment_id !== undefined ? dto.segment_id : existing.segment_id,
      );
    }

    const {
      class_section_assignments,
      employment_status: _ignoredStatus,
      packIds: _packIds,
      tileGrants: _tileGrants,
      portal_account,
      previous_employers: _ignoredEmployers,
      work_schedule: _ignoredSchedule,
      day_timings: _ignoredDayTimings,
      ...rest
    } = dto;
    if (_ignoredStatus !== undefined) {
      throw new BadRequestException('Use PATCH /hr/employees/:id/status to change employment status');
    }
    if (portal_account && existing.user_id) {
      throw new BadRequestException('This employee already has a portal account.');
    }
    // TAFSD-327: reporting lines belong to the Reporting Hierarchy page
    // (SUPER_ADMIN only), which keeps reporting_manager_id in step with
    // employee_reporting_lines. Forms still echo the current value back.
    if (
      rest.reporting_manager_id !== undefined &&
      (rest.reporting_manager_id || null) !== (existing.reporting_manager_id ?? null)
    ) {
      throw new BadRequestException(REPORTING_MANAGER_MOVED);
    }
    const account = await this.preparePortalAccount(portal_account, rest, caller);

    // Only enforce fixed-time requirements when this patch touches schedule fields.
    // Otherwise Employment-tab saves get blocked by pre-existing incomplete schedules.
    const touchesSchedule =
      rest.check_in_source !== undefined ||
      rest.reporting_time !== undefined ||
      rest.leaving_time !== undefined;
    if (touchesSchedule) {
      const nextCheckInSource =
        rest.check_in_source !== undefined
          ? rest.check_in_source
          : (existing as any).check_in_source;
      if (nextCheckInSource === CheckInSource.FIXED) {
        const nextReportingTime =
          rest.reporting_time !== undefined
            ? rest.reporting_time
            : (existing as any).reporting_time;
        const nextLeavingTime =
          rest.leaving_time !== undefined
            ? rest.leaving_time
            : (existing as any).leaving_time;
        if (!nextReportingTime || !nextLeavingTime) {
          throw new BadRequestException(
            'Expected check-in and check-out times are required when payroll uses fixed times.',
          );
        }
      }
    }

    const nextCampusId = rest.campus_id !== undefined ? rest.campus_id : existing.campus_id;
    const hasCodeInput =
      rest.employee_code !== undefined ||
      rest.employee_code_dep !== undefined ||
      rest.employee_code_number !== undefined;
    // If campus changes but code fields weren't touched, still recompose with the new prefix
    const campusChanged =
      rest.campus_id !== undefined && rest.campus_id !== existing.campus_id;
    const shouldResolveCode = hasCodeInput || campusChanged;
    const codeFields = shouldResolveCode
      ? resolveEmployeeCodeFields({
        employee_code: hasCodeInput ? rest.employee_code : existing.employee_code,
        employee_code_dep: hasCodeInput
          ? rest.employee_code_dep
          : existing.employee_code_dep,
        employee_code_number: hasCodeInput
          ? rest.employee_code_number
          : existing.employee_code_number,
        campusPrefix: await this.resolveCampusPrefix(nextCampusId),
      })
      : null;

    if (codeFields?.employee_code) {
      await this.assertCodeAvailable(codeFields.employee_code, id);
    }

    const nextDepartmentId =
      rest.department_id !== undefined ? rest.department_id : existing.department_id;
    const nextCategoryId =
      rest.staff_category_id !== undefined ? rest.staff_category_id : existing.staff_category_id;
    await this.assertCategoryMatchesDepartment(nextDepartmentId, nextCategoryId);
    if (class_section_assignments !== undefined) {
      // Validated here; the transaction re-resolves against the same rows.
      await this.resolveAssignmentsForSave(id, class_section_assignments, nextCampusId ?? null, caller);
    }

    let result: any;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        if (class_section_assignments !== undefined) {
          // TAFSD-777: campus and subjects are recreated with their
          // assignment; a link sent without them keeps the ones it had, and a
          // new link without a campus takes the (next) home campus.
          await replaceClassSectionAssignments(tx, id, class_section_assignments, nextCampusId ?? null);
        }

        const userId = account
          ? (await tx.users.create({ data: account.data, select: { id: true } })).id
          : rest.user_id !== undefined
            ? rest.user_id
            : undefined;

        const updated = await tx.employee_profiles.update({
          where: { id },
          data: {
            user_id: userId,
            cnic: rest.cnic !== undefined ? rest.cnic : undefined,
            join_date: rest.join_date !== undefined ? (rest.join_date ? new Date(rest.join_date) : null) : undefined,
            employment_type: rest.employment_type !== undefined ? rest.employment_type : undefined,
            // Subtype edits keep is_permanent_employee in step (TAFSD-275).
            ...(rest.employment_subtype !== undefined
              ? permanenceFields(existing.employment_status, rest.employment_subtype)
              : {}),
            department_id: rest.department_id !== undefined ? rest.department_id : undefined,
            employee_code: codeFields
              ? codeFields.employee_code
              : rest.employee_code !== undefined
                ? nullIfEmpty(rest.employee_code)
                : undefined,
            employee_code_dep: codeFields ? codeFields.employee_code_dep : undefined,
            employee_code_number: codeFields ? codeFields.employee_code_number : undefined,
            full_name: rest.full_name !== undefined ? nullIfEmpty(rest.full_name) : undefined,
            father_name: rest.father_name !== undefined ? nullIfEmpty(rest.father_name) : undefined,
            mother_name: rest.mother_name !== undefined ? nullIfEmpty(rest.mother_name) : undefined,
            date_of_birth:
              rest.date_of_birth !== undefined ? (rest.date_of_birth ? new Date(rest.date_of_birth) : null) : undefined,
            address: rest.address !== undefined ? nullIfEmpty(rest.address) : undefined,
            personal_phone: rest.personal_phone !== undefined ? nullIfEmpty(rest.personal_phone) : undefined,
            secondary_phone: rest.secondary_phone !== undefined ? nullIfEmpty(rest.secondary_phone) : undefined,
            personal_email: rest.personal_email !== undefined ? nullIfEmpty(rest.personal_email) : undefined,
            job_title: rest.job_title !== undefined ? upperOrNull(rest.job_title) : undefined,
            staff_category_id: rest.staff_category_id !== undefined ? rest.staff_category_id : undefined,
            segment_id: rest.segment_id !== undefined ? rest.segment_id : undefined,
            job_description: rest.job_description !== undefined ? upperOrNull(rest.job_description) : undefined,
            notes: rest.notes !== undefined ? nullIfEmpty(rest.notes) : undefined,
            reporting_time: rest.reporting_time !== undefined ? toTime(rest.reporting_time ?? undefined, 'expected check-in time') : undefined,
            leaving_time: rest.leaving_time !== undefined ? toTime(rest.leaving_time ?? undefined, 'expected check-out time') : undefined,
            check_in_source: rest.check_in_source !== undefined ? rest.check_in_source : undefined,
            late_relaxation_minutes: rest.late_relaxation_minutes !== undefined ? rest.late_relaxation_minutes : undefined,
            monthly_pay: rest.monthly_pay !== undefined ? rest.monthly_pay : undefined,
            payroll_enabled: rest.payroll_enabled !== undefined ? rest.payroll_enabled : undefined,
            eobi_exempt: rest.eobi_exempt !== undefined ? rest.eobi_exempt : undefined,
            sessi_exempt: rest.sessi_exempt !== undefined ? rest.sessi_exempt : undefined,
            always_full_pay: rest.always_full_pay !== undefined ? rest.always_full_pay : undefined,
            campus_id: rest.campus_id !== undefined ? rest.campus_id : undefined,
            days_per_week: rest.days_per_week !== undefined ? rest.days_per_week : undefined,
            photo_url: rest.photo_url !== undefined ? rest.photo_url : undefined,
            father_photo_url: rest.father_photo_url !== undefined ? rest.father_photo_url : undefined,
            father_cnic: rest.father_cnic !== undefined ? nullIfEmpty(rest.father_cnic) : undefined,
            mother_photo_url: rest.mother_photo_url !== undefined ? rest.mother_photo_url : undefined,
            mother_cnic: rest.mother_cnic !== undefined ? nullIfEmpty(rest.mother_cnic) : undefined,
            spouse_name: rest.spouse_name !== undefined ? nullIfEmpty(rest.spouse_name) : undefined,
            spouse_cnic: rest.spouse_cnic !== undefined ? nullIfEmpty(rest.spouse_cnic) : undefined,
            spouse_photo_url: rest.spouse_photo_url !== undefined ? rest.spouse_photo_url : undefined,
            account_number: rest.account_number !== undefined ? nullIfEmpty(rest.account_number) : undefined,
            bank_name: rest.bank_name !== undefined ? nullIfEmpty(rest.bank_name) : undefined,
            emergency_contact_name: rest.emergency_contact_name !== undefined ? nullIfEmpty(rest.emergency_contact_name) : undefined,
            emergency_contact_phone: rest.emergency_contact_phone !== undefined ? nullIfEmpty(rest.emergency_contact_phone) : undefined,
            emergency_contact_relationship:
              rest.emergency_contact_relationship !== undefined ? nullIfEmpty(rest.emergency_contact_relationship) : undefined,
          },
          include: includeRelations
        });

        if (userId && userId !== existing.user_id) {
          await this.grantStaffAppSelfService(tx, userId, caller);
        }

        const priorSnapshot = this.progressionSnapshotFrom(existing);
        const nextSnapshot = this.progressionSnapshotFrom(updated);
        await this.employeeProgression.recordProgressionChange(tx, {
          employeeId: id,
          ...nextSnapshot,
          changeType: this.employeeProgression.resolveChangeType({
            prior: priorSnapshot,
            next: nextSnapshot,
            defaultType: 'REASSIGNED',
          }),
          changedBy: changedBy ?? null,
        });

        return updated;
      });
    } catch (err) {
      const mapped = this.httpExceptionFromDbError(err);
      if (mapped) throw mapped;
      throw err;
    }

    if (account) {
      this.auditLogs.log({
        entity_type: 'USER',
        entity_id: result.user_id,
        action: 'CREATED',
        section: 'system',
        new_value: `${account.data.username} (${account.data.role})`,
        changed_by: caller?.sub || changedBy || 'system',
        note: `Created user ${account.data.username} (#${result.user_id}) with role ${account.data.role}` +
          (account.data.campus_id ? `, campus #${account.data.campus_id}` : '') +
          (account.data.full_name ? `, name "${account.data.full_name}"` : '') +
          ` and linked it to employee #${id}.`,
      });
    }

    const trackedFields: Array<{ key: keyof typeof rest | 'employee_code_dep' | 'employee_code_number'; label: string; oldKey?: string }> = [
      { key: 'full_name', label: 'Full Name' },
      { key: 'employee_code', label: 'Code' },
      { key: 'employee_code_dep', label: 'Code Dept', oldKey: 'employee_code_dep' },
      { key: 'employee_code_number', label: 'Code Number', oldKey: 'employee_code_number' },
      { key: 'cnic', label: 'CNIC' },
      { key: 'job_title', label: 'Job Title' },
      { key: 'employment_type', label: 'Employment Type' },
      { key: 'department_id', label: 'Department' },
      { key: 'campus_id', label: 'Campus' },
      { key: 'personal_phone', label: 'Phone' },
      { key: 'secondary_phone', label: 'Secondary Phone' },
      { key: 'personal_email', label: 'Email' },
      { key: 'monthly_pay', label: 'Monthly Pay' },
      { key: 'payroll_enabled', label: 'On Payroll' },
      { key: 'employment_subtype', label: 'Employment Subtype' },
      { key: 'eobi_exempt', label: 'EOBI Exempt' },
      { key: 'sessi_exempt', label: 'SESSI Exempt' },
      { key: 'always_full_pay', label: 'Always Full Pay' },
      { key: 'days_per_week', label: 'Working Days / Week' },
      { key: 'check_in_source', label: 'Check-in Source' },
      { key: 'reporting_time', label: 'Expected Check-in' },
      { key: 'leaving_time', label: 'Expected Check-out' },
      { key: 'late_relaxation_minutes', label: 'Late Relaxation (min)' },
      { key: 'account_number', label: 'Bank Account' },
      { key: 'bank_name', label: 'Bank Name' },
    ];
    const timeKeys = new Set(['reporting_time', 'leaving_time']);

    const changes: string[] = [];
    for (const { key, label, oldKey } of trackedFields) {
      const sourceKey = oldKey ?? key;
      if (codeFields && (key === 'employee_code' || key === 'employee_code_dep' || key === 'employee_code_number')) {
        const oldVal = String((existing as any)[sourceKey] ?? '');
        const newVal = String((codeFields as any)[sourceKey] ?? '');
        if (oldVal !== newVal) {
          changes.push(`${label}: ${oldVal || '—'} → ${newVal || '—'}`);
        }
        continue;
      }
      if (key in rest && rest[key as keyof typeof rest] !== undefined) {
        const isTime = timeKeys.has(sourceKey);
        const oldVal = isTime ? timeForLog((existing as any)[sourceKey]) : String((existing as any)[sourceKey] ?? '');
        const newVal = isTime ? timeForLog(rest[key as keyof typeof rest]) : String(rest[key as keyof typeof rest] ?? '');
        if (oldVal !== newVal) {
          changes.push(`${label}: ${oldVal || '—'} → ${newVal || '—'}`);
        }
      }
    }

    if (changes.length > 0) {
      this.auditLogs.log({
        entity_type: 'EMPLOYEE',
        entity_id: String(id),
        action: 'UPDATED',
        section: 'hr',
        note: `${(existing as any).full_name ?? `#${id}`} — ${changes.join(' | ')}`,
        changed_by: changedBy ?? 'system',
      });
    }

    return result;
  }

  /**
   * Soft-offboard by default (TERMINATED + deactivate portal + progression row).
   * Pass `purge: true` for a hard delete (mistaken/duplicate profiles only) —
   * that cascades progression history away.
   */
  async remove(
    id: number,
    changedBy?: string,
    opts?: { purge?: boolean; caller?: IJwtStaffPayload },
  ) {
    await this.assertCanChange(id, opts?.caller);
    const existing = await this.findOne(id, opts?.caller);

    if (opts?.purge) {
      if (opts.caller?.role !== StaffRole.SUPER_ADMIN) {
        throw new ForbiddenException('Only super admins can permanently purge employee profiles');
      }
      const record = await this.prisma.$transaction(async (tx) => {
        if (existing.user_id) {
          await tx.users.update({
            where: { id: existing.user_id },
            data: { is_active: false },
          });
        }
        return tx.employee_profiles.delete({
          where: { id },
        });
      });
      this.auditLogs.log({
        entity_type: 'EMPLOYEE',
        entity_id: String(id),
        action: 'DELETED',
        section: 'hr',
        old_value: (existing as any).full_name ?? (existing as any).employee_code ?? undefined,
        note: 'Hard purge',
        changed_by: changedBy ?? 'system',
      });
      return record;
    }

    if (
      existing.employment_status === EmployeeStatus.TERMINATED ||
      existing.employment_status === EmployeeStatus.LEFT
    ) {
      // Already offboarded — just ensure portal is off and return current row.
      if (existing.user_id && (existing as any).users?.is_active !== false) {
        await this.prisma.users.update({
          where: { id: existing.user_id },
          data: { is_active: false },
        });
      }
      return this.findOne(id);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (existing.user_id) {
        await tx.users.update({
          where: { id: existing.user_id },
          data: { is_active: false },
        });
      }
      const row = await tx.employee_profiles.update({
        where: { id },
        data: {
          employment_status: EmployeeStatus.TERMINATED,
          is_permanent_employee: false,
          employment_subtype: null,
        },
        include: includeRelations,
      });

      await this.employeeProgression.recordProgressionChange(tx, {
        employeeId: id,
        ...this.progressionSnapshotFrom(row),
        changeType: EmployeeStatus.TERMINATED,
        changedBy: changedBy ?? 'system',
        notes: 'Soft offboard (delete action)',
      });

      return row;
    });

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(id),
      action: 'UPDATED',
      section: 'hr',
      field: 'Employment Status',
      old_value: existing.employment_status,
      new_value: EmployeeStatus.TERMINATED,
      note: 'Soft offboard (delete action)',
      changed_by: changedBy ?? 'system',
    });

    return updated;
  }

  async findUnlinkedUsers() {
    // Find all active staff users who do not have an employee profile linked
    return this.prisma.users.findMany({
      where: {
        is_active: true,
        employee_profile: null,
      },
      select: {
        id: true,
        full_name: true,
        email: true,
        role: true,
      }
    });
  }

  async searchSimple(query: string, caller?: IJwtStaffPayload) {
    const trimmed = (query || '').trim();
    if (!trimmed) return [];
    const scopeWhere = caller ? this.scope.whereForEmployees(caller) : {};

    const isNumeric = /^\d+$/.test(trimmed);
    const results: { id: number; full_name: string | null; employee_code: string | null }[] = [];

    // Code patterns from raw PIN digits (e.g. 40050117 -> '04-0050117', 300648 -> '03-00648', 30049 -> '03-0049')
    const codePatterns = employeeCodePatternsFromDigits(trimmed);

    // An id past INT4 can't exist, and Prisma throws (500) binding it (TAFSD-326).
    if (isNumeric && Number(trimmed) <= INT4_MAX) {
      const exact = await this.prisma.employee_profiles.findFirst({
        where: { id: Number(trimmed), ...scopeWhere },
        select: { id: true, full_name: true, employee_code: true },
      });
      if (exact) results.push(exact);
    }

    const orConditions: any[] = [
      { full_name: { contains: trimmed, mode: 'insensitive' } },
      { employee_code: { contains: trimmed, mode: 'insensitive' } },
    ];

    for (const pat of codePatterns) {
      orConditions.push({ employee_code: { contains: pat, mode: 'insensitive' } });
    }

    const others = await this.prisma.employee_profiles.findMany({
      where: {
        OR: orConditions,
        ...scopeWhere,
        ...(results.length ? { NOT: { id: results[0].id } } : {}),
      },
      select: { id: true, full_name: true, employee_code: true },
      orderBy: { full_name: 'asc' },
      take: 10 - results.length,
    });

    return [...results, ...others];
  }

  /**
   * TAFSD-777: the Subjects choices for each class in the employee form's
   * class/section assignments: the top-level taught subjects of the class's
   * subject tree for the year, or the whole catalogue when the class has no
   * tree that year.
   */
  async assignmentSubjectOptions(classIds: number[], year?: string) {
    const academicYear = year && /^\d{4}-\d{4}$/.test(year) ? year : currentAcademicYear();
    const ids = [...new Set(classIds.filter((n) => Number.isInteger(n) && n > 0))];
    const subjectSelect = { id: true, name: true, code: true, is_active: true } as const;
    const [catalogue, trees] = await Promise.all([
      this.prisma.subjects.findMany({ where: { is_active: true }, select: subjectSelect, orderBy: { name: 'asc' } }),
      this.prisma.subject_trees.findMany({
        where: { academic_year: academicYear, kind: 'CLASS', class_id: { in: ids } },
        select: {
          class_id: true,
          nodes: {
            where: { parent_id: null, is_removed: false, is_taught: true, subject_id: { not: null } },
            select: { subjects: { select: subjectSelect } },
            orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          },
        },
      }),
    ]);
    const treeByClass = new Map(trees.map((t) => [t.class_id!, t]));
    return {
      academic_year: academicYear,
      catalogue,
      classes: ids.map((classId) => {
        const tree = treeByClass.get(classId);
        if (!tree) return { class_id: classId, source: 'CATALOGUE' as const, subjects: catalogue };
        const seen = new Set<number>();
        const subjects = tree.nodes
          .map((n) => n.subjects!)
          .filter((sub) => sub && !seen.has(sub.id) && seen.add(sub.id));
        return { class_id: classId, source: 'TREE' as const, subjects };
      }),
    };
  }

  async getNextEmployeeCode(dep?: string): Promise<{ dep: string | null; number: string; code: string }> {
    const normalizedDep = dep?.trim();
    if (normalizedDep) {
      const depCode = normalizedDep.padStart(2, '0');
      const employees = await this.prisma.employee_profiles.findMany({
        select: { employee_code: true, employee_code_dep: true, employee_code_number: true },
        where: {
          OR: [
            { employee_code_dep: depCode },
            { employee_code: { startsWith: `${depCode}-`, mode: 'insensitive' } },
            { employee_code: { contains: `-${depCode}-`, mode: 'insensitive' } },
          ],
        },
      });

      let maxNum = 0;
      let padWidth = 4;
      for (const emp of employees) {
        const numberPart =
          emp.employee_code_number ??
          parseEmployeeCode(emp.employee_code ?? undefined)?.number ??
          null;
        if (!numberPart) continue;
        const digits = numberPart.replace(/\D/g, '');
        if (!digits) continue;
        const num = parseInt(digits, 10);
        if (!Number.isFinite(num)) continue;
        if (num > maxNum) {
          maxNum = num;
          padWidth = Math.max(padWidth, numberPart.length);
        }
      }

      const nextNumber = String(maxNum + 1).padStart(padWidth, '0');
      return {
        dep: depCode,
        number: nextNumber,
        code: composeEmployeeCode(depCode, nextNumber),
      };
    }

    // Legacy EMP-NNNN suggestion for non-prefixed codes
    const employees = await this.prisma.employee_profiles.findMany({
      select: { employee_code: true },
      where: { employee_code: { not: null } },
    });

    let maxNum = 0;
    for (const emp of employees) {
      if (!emp.employee_code) continue;
      const match = emp.employee_code.match(/^EMP-(\d+)$/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }

    const nextNum = maxNum + 1;
    const code = `EMP-${String(nextNum).padStart(4, '0')}`;
    return { dep: null, number: String(nextNum).padStart(4, '0'), code };
  }

  async getWorkSchedule(employeeId: number, caller?: IJwtStaffPayload) {
    await this.assertCanTouch(employeeId, caller);
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { id: true, days_per_week: true, employee_work_schedules: true },
    });
    if (!employee) throw new NotFoundException(`Employee with ID ${employeeId} not found`);

    return {
      employee_id: employee.id,
      days_per_week: employee.days_per_week,
      has_custom_schedule: employee.employee_work_schedules.length > 0,
      days: employee.employee_work_schedules.sort((a, b) => a.day_of_week - b.day_of_week),
    };
  }

  async updateStatus(id: number, dto: UpdateEmployeeStatusDto, caller: IJwtStaffPayload) {
    await this.assertCanChange(id, caller);
    if (caller.role !== StaffRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only super admins can change employee status');
    }

    const existing = await this.findOne(id);
    const nextStatus = dto.status;

    const leavingNow = nextStatus === EmployeeStatus.LEFT || nextStatus === EmployeeStatus.TERMINATED;
    const nextLeavingDate = leavingNow
      ? new Date(`${dto.date_of_leaving ?? pktDateKey()}T00:00:00.000Z`)
      : null;

    if (existing.employment_status === nextStatus) {
      // Same status re-submitted with a date: treat as an edit of the leaving date.
      if (leavingNow && dto.date_of_leaving) {
        return this.updateLeavingDate(id, { date_of_leaving: dto.date_of_leaving }, caller);
      }
      return existing;
    }

    const deactivatePortal =
      nextStatus === EmployeeStatus.TERMINATED || nextStatus === EmployeeStatus.LEFT;
    const wasOffboarded =
      existing.employment_status === EmployeeStatus.TERMINATED ||
      existing.employment_status === EmployeeStatus.LEFT;
    const reactivatePortal = wasOffboarded && nextStatus === EmployeeStatus.ACTIVE;

    // Rejoining: the date asked for on the status change becomes the new date
    // of joining. It can't fall on or before the day they left.
    const previousLeavingDate: Date | null = (existing as any).date_of_leaving ?? null;
    const rejoinDate =
      wasOffboarded && !leavingNow && dto.join_date
        ? new Date(`${dto.join_date.slice(0, 10)}T00:00:00.000Z`)
        : null;
    if (rejoinDate && previousLeavingDate && rejoinDate <= previousLeavingDate) {
      throw new BadRequestException(
        `Date of rejoining must be after the date of leaving (${previousLeavingDate.toISOString().slice(0, 10)}).`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // TAFSD-602: rejoining clears date_of_leaving, which is what keeps the
      // last day worked on roll (see computeTenureWindows). Move the leave's
      // progression boundary onto the day after that date first, so the cycle
      // it fell in still pays through it once the date is gone.
      if (wasOffboarded && !leavingNow && previousLeavingDate) {
        await this.employeeProgression.alignLeaveBoundary(tx, id, previousLeavingDate);
      }

      if (existing.user_id && deactivatePortal) {
        await tx.users.update({
          where: { id: existing.user_id },
          data: { is_active: false },
        });
      } else if (existing.user_id && reactivatePortal) {
        await tx.users.update({
          where: { id: existing.user_id },
          data: { is_active: true },
        });
      }

      const row = await tx.employee_profiles.update({
        where: { id },
        data: {
          employment_status: nextStatus,
          // Leaving clears the subtype; coming back sets it (default
          // NON_PERMANENT — the 14-month rule promotes them again). Was
          // `is_permanent_employee: nextStatus === PERMANENT`, which reset
          // every rejoiner's permanence (TAFSD-275).
          ...permanenceFields(
            nextStatus,
            nextStatus === EmployeeStatus.ACTIVE
              ? dto.employment_subtype ?? EmploymentSubtype.NON_PERMANENT
              : null,
          ),
          // Cleared again if the employee is brought back.
          date_of_leaving: nextLeavingDate,
          ...(rejoinDate ? { join_date: rejoinDate } : {}),
        },
        include: includeRelations,
      });

      await this.employeeProgression.recordProgressionChange(tx, {
        employeeId: id,
        ...this.progressionSnapshotFrom(row),
        changeType: nextStatus,
        changedBy: caller.username || caller.sub || 'system',
        notes: dto.notes ?? null,
      });

      return row;
    });

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(id),
      action: 'UPDATED',
      section: 'hr',
      field: 'Employment Status',
      old_value: existing.employment_status,
      new_value: nextStatus,
      note: dto.notes ?? undefined,
      changed_by: caller.username || caller.sub || 'system',
    });

    if (rejoinDate) {
      // The cleared date of leaving would otherwise be lost, so it rides along
      // on the joining-date entry.
      this.auditLogs.log({
        entity_type: 'EMPLOYEE',
        entity_id: String(id),
        action: 'UPDATED',
        section: 'hr',
        field: 'Date of Joining',
        old_value: (existing as any).join_date?.toISOString().slice(0, 10) ?? undefined,
        new_value: dto.join_date!.slice(0, 10),
        note: previousLeavingDate
          ? `Rejoined; previous date of leaving ${previousLeavingDate.toISOString().slice(0, 10)}`
          : 'Rejoined',
        changed_by: caller.username || caller.sub || 'system',
      });
    }

    return updated;
  }

  /** Edits the date of leaving of an employee who is already marked LEFT / TERMINATED. */
  async updateLeavingDate(id: number, dto: UpdateEmployeeLeavingDateDto, caller: IJwtStaffPayload) {
    await this.assertCanChange(id, caller);
    if (caller.role !== StaffRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only super admins can change the date of leaving');
    }
    const existing = await this.findOne(id);
    if (
      existing.employment_status !== EmployeeStatus.LEFT &&
      existing.employment_status !== EmployeeStatus.TERMINATED
    ) {
      throw new BadRequestException('Date of leaving can only be set on an employee marked as left or terminated.');
    }
    const next = new Date(`${dto.date_of_leaving}T00:00:00.000Z`);
    const updated = await this.prisma.employee_profiles.update({
      where: { id },
      data: { date_of_leaving: next },
      include: includeRelations,
    });
    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(id),
      action: 'UPDATED',
      section: 'hr',
      field: 'Date of Leaving',
      old_value: (existing as any).date_of_leaving?.toISOString().slice(0, 10) ?? undefined,
      new_value: dto.date_of_leaving,
      changed_by: caller.username || caller.sub || 'system',
    });
    return updated;
  }

  async updateWorkSchedule(employeeId: number, dto: UpdateWorkScheduleDto, caller?: IJwtStaffPayload) {
    await this.assertCanChange(employeeId, caller);
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { full_name: true, days_per_week: true, employee_work_schedules: true },
    });
    if (!employee) throw new NotFoundException(`Employee with ID ${employeeId} not found`);

    for (const day of dto.days) {
      if (day.day_of_week < 0 || day.day_of_week > 6) {
        throw new BadRequestException('day_of_week must be between 0 (Sunday) and 6 (Saturday)');
      }
    }

    const before = this.describeSchedule(employee.days_per_week, employee.employee_work_schedules);

    await this.prisma.$transaction([
      this.prisma.employee_work_schedules.deleteMany({ where: { employee_id: employeeId } }),
      ...dto.days.map((day) =>
        this.prisma.employee_work_schedules.create({
          data: {
            employee_id: employeeId,
            day_of_week: day.day_of_week,
            is_working: day.is_working ?? true,
          },
        }),
      ),
    ]);

    const after = this.describeSchedule(
      employee.days_per_week,
      dto.days.map((d) => ({ day_of_week: d.day_of_week, is_working: d.is_working ?? true })),
    );
    if (before !== after) {
      this.auditLogs.log({
        entity_type: 'EMPLOYEE',
        entity_id: String(employeeId),
        action: 'UPDATED',
        section: 'hr',
        field: 'Working Days',
        old_value: before,
        new_value: after,
        note: `${employee.full_name ?? `#${employeeId}`} — working days: ${before} → ${after}`,
        changed_by: caller?.username || caller?.sub || 'system',
      });
      await this.recordTimingProgression(employeeId, caller?.username || caller?.sub || 'system');
    }

    return this.getWorkSchedule(employeeId);
  }

  async clearWorkSchedule(employeeId: number, caller?: IJwtStaffPayload) {
    await this.assertCanChange(employeeId, caller);
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { full_name: true, days_per_week: true, employee_work_schedules: true },
    });
    if (!employee) throw new NotFoundException(`Employee with ID ${employeeId} not found`);

    // Nothing custom to clear: no write, no log entry.
    if (employee.employee_work_schedules.length === 0) return this.getWorkSchedule(employeeId);

    const before = this.describeSchedule(employee.days_per_week, employee.employee_work_schedules);
    await this.prisma.employee_work_schedules.deleteMany({ where: { employee_id: employeeId } });
    const after = this.describeSchedule(employee.days_per_week, []);

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(employeeId),
      action: 'UPDATED',
      section: 'hr',
      field: 'Working Days',
      old_value: before,
      new_value: after,
      note: `${employee.full_name ?? `#${employeeId}`} — working days: ${before} → ${after}`,
      changed_by: caller?.username || caller?.sub || 'system',
    });
    await this.recordTimingProgression(employeeId, caller?.username || caller?.sub || 'system');

    return this.getWorkSchedule(employeeId);
  }

  // ─── TAFSD-363: per-weekday timings ─────────────────────────────────────────

  /**
   * Current timings of every employee in the caller's scope, for the bulk
   * "Day timings" window. Kept off the shared picker, which must never carry
   * schedule (it serves single-tile users who can't see Schedule & Pay).
   */
  async listDayTimings(caller: IJwtStaffPayload) {
    const rows = await this.prisma.employee_profiles.findMany({
      where: this.scope.whereForEmployees(caller),
      select: {
        id: true,
        check_in_source: true,
        reporting_time: true,
        leaving_time: true,
        employee_day_timings: { select: { day_of_week: true, reporting_time: true, leaving_time: true } },
      },
    });
    return rows.map((r) => ({
      employee_id: r.id,
      check_in_source: r.check_in_source,
      reporting_time: hhmm(r.reporting_time),
      leaving_time: hhmm(r.leaving_time),
      days: r.employee_day_timings
        .map((d) => ({ day_of_week: d.day_of_week, reporting_time: hhmm(d.reporting_time), leaving_time: hhmm(d.leaving_time) }))
        .sort((a, b) => a.day_of_week - b.day_of_week),
    }));
  }

  async getDayTimings(employeeId: number, caller?: IJwtStaffPayload) {
    await this.assertCanTouch(employeeId, caller);
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: {
        id: true,
        reporting_time: true,
        leaving_time: true,
        employee_day_timings: { orderBy: { day_of_week: 'asc' } },
      },
    });
    if (!employee) throw new NotFoundException(`Employee with ID ${employeeId} not found`);
    return {
      employee_id: employee.id,
      reporting_time: hhmm(employee.reporting_time),
      leaving_time: hhmm(employee.leaving_time),
      days: employee.employee_day_timings.map((d) => ({
        day_of_week: d.day_of_week,
        reporting_time: hhmm(d.reporting_time),
        leaving_time: hhmm(d.leaving_time),
      })),
    };
  }

  async updateDayTimings(employeeId: number, dto: UpdateDayTimingsDto, caller?: IJwtStaffPayload) {
    await this.assertCanChange(employeeId, caller);
    const days = this.normaliseDayTimings(dto.days);
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: employeeId },
      select: { full_name: true, employee_day_timings: true },
    });
    if (!employee) throw new NotFoundException(`Employee with ID ${employeeId} not found`);

    const before = this.describeDayTimings(employee.employee_day_timings);
    await this.prisma.$transaction([
      this.prisma.employee_day_timings.deleteMany({ where: { employee_id: employeeId } }),
      ...days.map((d) =>
        this.prisma.employee_day_timings.create({
          data: {
            employee_id: employeeId,
            day_of_week: d.day_of_week,
            reporting_time: d.reporting_time ? parseHhmm(d.reporting_time) : null,
            leaving_time: d.leaving_time ? parseHhmm(d.leaving_time) : null,
          },
        }),
      ),
    ]);
    const after = this.describeDayTimings(
      days.map((d) => ({
        day_of_week: d.day_of_week,
        reporting_time: d.reporting_time ? parseHhmm(d.reporting_time) : null,
        leaving_time: d.leaving_time ? parseHhmm(d.leaving_time) : null,
      })),
    );
    if (before !== after) {
      const changedBy = caller?.username || caller?.sub || 'system';
      this.auditLogs.log({
        entity_type: 'EMPLOYEE',
        entity_id: String(employeeId),
        action: 'UPDATED',
        section: 'hr',
        field: 'Day Timings',
        old_value: before,
        new_value: after,
        note: `${employee.full_name ?? `#${employeeId}`} — day timings: ${before} → ${after}`,
        changed_by: changedBy,
      });
      await this.recordTimingProgression(employeeId, changedBy);
    }
    return this.getDayTimings(employeeId, caller);
  }

  /**
   * One weekday's timings for many employees at once (Friday hours are
   * usually school-wide). Both times null clears that day. Each employee is
   * scope-checked, audited and gets a progression entry.
   */
  async bulkSetDayTiming(dto: BulkDayTimingDto, caller?: IJwtStaffPayload) {
    const ids = [...new Set(dto.employee_ids)];
    for (const id of ids) await this.assertCanChange(id, caller);
    const [day] = this.normaliseDayTimings([dto]);
    let updated = 0;
    for (const id of ids) {
      const current = await this.prisma.employee_day_timings.findMany({ where: { employee_id: id } });
      const others = current
        .filter((d) => d.day_of_week !== dto.day_of_week)
        .map((d) => ({ day_of_week: d.day_of_week, reporting_time: hhmm(d.reporting_time), leaving_time: hhmm(d.leaving_time) }));
      await this.updateDayTimings(id, { days: day ? [...others, day] : others }, caller);
      updated++;
    }
    return { updated };
  }

  /** TAFSD-377: one row per weekday, 0 (Sunday) to 6 (Saturday). */
  private normaliseWorkSchedule(days: WorkScheduleDayDto[]) {
    const seen = new Set<number>();
    for (const d of days) {
      if (d.day_of_week < 0 || d.day_of_week > 6) {
        throw new BadRequestException('day_of_week must be between 0 (Sunday) and 6 (Saturday)');
      }
      if (seen.has(d.day_of_week)) throw new BadRequestException(`${WEEKDAY_SHORT[d.day_of_week]} is listed twice`);
      seen.add(d.day_of_week);
    }
    if (!days.some((d) => d.is_working ?? true)) throw new BadRequestException('Pick at least one working day');
    return days
      .map((d) => ({ day_of_week: d.day_of_week, is_working: d.is_working ?? true }))
      .sort((a, b) => a.day_of_week - b.day_of_week);
  }

  private normaliseDayTimings(days: DayTimingDto[]) {
    const seen = new Set<number>();
    const out: { day_of_week: number; reporting_time: string | null; leaving_time: string | null }[] = [];
    for (const d of days) {
      if (seen.has(d.day_of_week)) throw new BadRequestException(`${WEEKDAY_SHORT[d.day_of_week]} is listed twice`);
      seen.add(d.day_of_week);
      const reporting = d.reporting_time ? d.reporting_time.slice(0, 5) : null;
      const leaving = d.leaving_time ? d.leaving_time.slice(0, 5) : null;
      if (reporting && leaving && leaving <= reporting) {
        throw new BadRequestException(`${WEEKDAY_SHORT[d.day_of_week]}: leaving time must be after reporting time`);
      }
      // Both empty means "use the normal timings": no row.
      if (reporting || leaving) out.push({ day_of_week: d.day_of_week, reporting_time: reporting, leaving_time: leaving });
    }
    return out.sort((a, b) => a.day_of_week - b.day_of_week);
  }

  /** "Fri 07:30–12:00, Sat –13:00", or "none". */
  private describeDayTimings(rows: { day_of_week: number; reporting_time: Date | null; leaving_time: Date | null }[]) {
    const parts = [...rows]
      .filter((r) => r.reporting_time || r.leaving_time)
      .sort((a, b) => a.day_of_week - b.day_of_week)
      .map((r) => `${WEEKDAY_SHORT[r.day_of_week]} ${hhmm(r.reporting_time) ?? ''}–${hhmm(r.leaving_time) ?? ''}`);
    return parts.length ? parts.join(', ') : 'none';
  }

  /** Effective working days, the way attendance and payroll resolve them. */
  private describeSchedule(
    daysPerWeek: number | null,
    rows: { day_of_week: number; is_working: boolean }[],
  ): string {
    if (rows.length === 0) return describeWorkingDays(defaultWorkingDays(daysPerWeek));
    return describeWorkingDays(new Set(rows.filter((r) => r.is_working).map((r) => r.day_of_week)));
  }

  async updateAccount(employeeId: number, dto: UpdateEmployeeAccountDto, caller: IJwtStaffPayload) {
    await this.assertCanTouch(employeeId, caller);
    const employee = await this.findOne(employeeId);
    if (!employee.user_id) {
      throw new BadRequestException('This employee has no linked portal account.');
    }
    const login = await this.portalLogin(employee.user_id);
    this.accessService.assertMayManageUser(caller, login);
    if (dto.role !== undefined && dto.role !== login.role) {
      await this.accessService.assertMayAssignRole(caller, dto.role);
    }
    if (dto.campus_id !== undefined) {
      this.scope.assertCampus(caller, dto.campus_id ?? null);
    }

    const existingUser = await this.prisma.users.findUnique({
      where: { id: employee.user_id },
      select: {
        email: true,
        role: true,
        campus_id: true,
        is_active: true,
        allowed_class_ids: true,
      },
    });

    if (dto.email !== undefined) {
      const email = dto.email.trim();
      if (email) {
        const existing = await this.prisma.users.findFirst({
          where: { email, NOT: { id: employee.user_id } },
        });
        if (existing) {
          throw new ConflictException('Email is already in use by another account.');
        }
      }
    }

    const updated = await this.prisma.users.update({
      where: { id: employee.user_id },
      data: {
        email: dto.email !== undefined ? (dto.email.trim() || null) : undefined,
        role: dto.role !== undefined ? dto.role : undefined,
        campus_id: dto.campus_id !== undefined ? dto.campus_id : undefined,
        is_active: dto.is_active !== undefined ? dto.is_active : undefined,
        allowed_class_ids: dto.allowed_class_ids !== undefined ? dto.allowed_class_ids : undefined,
      },
      select: {
        id: true,
        username: true,
        full_name: true,
        role: true,
        email: true,
        is_active: true,
        campus_id: true,
        allowed_class_ids: true,
      },
    });
    this.accessService.invalidateLiveSession(employee.user_id);

    const changes: string[] = [];
    if (dto.email !== undefined && (existingUser?.email ?? null) !== (updated.email ?? null)) {
      changes.push(`email: ${existingUser?.email || '—'} → ${updated.email || '—'}`);
    }
    if (dto.role !== undefined && existingUser?.role !== updated.role) {
      changes.push(`role: ${existingUser?.role || '—'} → ${updated.role || '—'}`);
    }
    if (dto.campus_id !== undefined && (existingUser?.campus_id ?? null) !== (updated.campus_id ?? null)) {
      changes.push(`campus: ${existingUser?.campus_id ?? '—'} → ${updated.campus_id ?? '—'}`);
    }
    if (dto.is_active !== undefined && existingUser?.is_active !== updated.is_active) {
      changes.push(`active: ${existingUser?.is_active} → ${updated.is_active}`);
    }
    if (dto.allowed_class_ids !== undefined) {
      const oldBand = JSON.stringify(existingUser?.allowed_class_ids ?? []);
      const newBand = JSON.stringify(updated.allowed_class_ids ?? []);
      if (oldBand !== newBand) {
        changes.push(`class-band: ${oldBand} → ${newBand}`);
      }
    }

    if (changes.length > 0) {
      this.auditLogs.log({
        entity_type: 'EMPLOYEE',
        entity_id: String(employeeId),
        action: 'UPDATED',
        section: 'hr',
        note: `${(employee as any).full_name ?? `#${employeeId}`} account — ${changes.join(' | ')}`,
        changed_by: caller.username || caller.sub || 'system',
      });
    }

    return updated;
  }

  async resetAccountPassword(
    employeeId: number,
    dto: ResetEmployeePasswordDto,
    caller?: IJwtStaffPayload,
  ) {
    await this.assertCanTouch(employeeId, caller);
    const employee = await this.findOne(employeeId);
    if (!employee.user_id) {
      throw new BadRequestException('This employee has no linked portal account.');
    }
    await this.accessService.assertNotAbove(caller, await this.portalLogin(employee.user_id));
    if (!dto.password || dto.password.length < 8) {
      throw new BadRequestException('Password must be at least 8 characters.');
    }

    const password_hash = await bcrypt.hash(dto.password, 10);
    await this.prisma.users.update({
      where: { id: employee.user_id },
      data: { password_hash, password_reveal: encryptSecret(dto.password) },
    });

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(employeeId),
      action: 'UPDATED',
      section: 'hr',
      field: 'password',
      note: `${(employee as any).full_name ?? `#${employeeId}`} — portal password reset`,
      changed_by: caller?.username || caller?.sub || 'system',
    });

    return { success: true };
  }

  async revealAccountPassword(employeeId: number, caller?: IJwtStaffPayload) {
    await this.assertCanTouch(employeeId, caller);
    await this.assertCredentialsReachable(employeeId, caller);
    const employee = await this.findOne(employeeId);
    if (!employee.user_id) {
      throw new BadRequestException('This employee has no linked portal account.');
    }

    const user = await this.prisma.users.findUnique({
      where: { id: employee.user_id },
      select: { username: true, password_reveal: true },
    });
    if (!user) throw new NotFoundException('Linked portal account not found.');
    if (!user.password_reveal) {
      throw new BadRequestException('No recoverable password on file for this account — reset the password to set one.');
    }

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(employeeId),
      action: 'UPDATED',
      section: 'hr',
      field: 'password',
      note: `${(employee as any).full_name ?? `#${employeeId}`} — portal password revealed`,
      changed_by: caller?.username || caller?.sub || 'system',
    });

    return { username: user.username, password: decryptSecret(user.password_reveal) };
  }

  async changeAccountUsername(employeeId: number, dto: ChangeEmployeeUsernameDto, caller?: IJwtStaffPayload) {
    await this.assertCanTouch(employeeId, caller);
    await this.assertCredentialsReachable(employeeId, caller);
    const employee = await this.findOne(employeeId);
    if (!employee.user_id) {
      throw new BadRequestException('This employee has no linked portal account.');
    }

    const nextUsername = dto.username.trim();
    if (isLegacyTafsEmailUsername(nextUsername)) {
      throw new BadRequestException('Usernames may no longer use the "@tafs.com" format — use a "name1.name2.name3" style username instead.');
    }
    if (!/^[a-z0-9._-]+$/i.test(nextUsername)) {
      throw new BadRequestException('Username may only contain letters, numbers, dots, underscores and hyphens.');
    }

    const existingUser = await this.prisma.users.findUnique({
      where: { id: employee.user_id },
      select: { username: true },
    });

    const conflict = await this.prisma.users.findFirst({
      where: { username: nextUsername, NOT: { id: employee.user_id } },
    });
    if (conflict) throw new ConflictException('Username already taken.');

    const updated = await this.prisma.users.update({
      where: { id: employee.user_id },
      data: { username: nextUsername },
      select: { id: true, username: true },
    });

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(employeeId),
      action: 'UPDATED',
      section: 'hr',
      field: 'username',
      old_value: existingUser?.username,
      new_value: updated.username,
      note: `${(employee as any).full_name ?? `#${employeeId}`} — portal username changed from "${existingUser?.username}" to "${updated.username}"`,
      changed_by: caller?.username || caller?.sub || 'system',
    });

    return updated;
  }

  async upsertPreviousEmployer(
    employeeId: number,
    dto: PreviousEmployerDto,
    changedBy?: string,
    caller?: IJwtStaffPayload,
  ) {
    await this.assertCanChange(employeeId, caller);
    await this.findOne(employeeId);
    const name = dto.employer_name?.trim();
    if (!name) {
      throw new BadRequestException('employer_name is required');
    }

    const data = {
      employer_name: name,
      location: dto.location?.trim() || null,
      job_title: dto.job_title?.trim() || null,
      employed_from: dto.employed_from?.trim() || null,
      employed_to: dto.employed_to?.trim() || null,
      reason_for_leaving: dto.reason_for_leaving?.trim() || null,
    };

    let row;
    if (dto.id) {
      const existing = await this.prisma.employee_previous_employers.findFirst({
        where: { id: dto.id, employee_id: employeeId },
      });
      if (!existing) {
        throw new NotFoundException(`Previous employer #${dto.id} not found for this employee`);
      }
      row = await this.prisma.employee_previous_employers.update({
        where: { id: dto.id },
        data,
      });
    } else {
      row = await this.prisma.employee_previous_employers.create({
        data: { employee_id: employeeId, ...data },
      });
    }

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(employeeId),
      action: dto.id ? 'UPDATED' : 'CREATED',
      section: 'hr',
      field: 'previous_employer',
      new_value: name,
      changed_by: changedBy ?? 'system',
    });

    return row;
  }

  async deletePreviousEmployer(id: number, changedBy?: string, caller?: IJwtStaffPayload) {
    const existing = await this.prisma.employee_previous_employers.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Previous employer with ID ${id} not found`);
    }
    await this.assertCanChange(existing.employee_id, caller);

    await this.prisma.employee_previous_employers.delete({ where: { id } });

    this.auditLogs.log({
      entity_type: 'EMPLOYEE',
      entity_id: String(existing.employee_id),
      action: 'DELETED',
      section: 'hr',
      field: 'previous_employer',
      old_value: existing.employer_name ?? undefined,
      changed_by: changedBy ?? 'system',
    });

    return { id };
  }
}
