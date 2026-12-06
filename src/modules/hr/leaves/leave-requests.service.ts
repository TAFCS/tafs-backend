import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EmploymentSubtype, LeaveRequestStatus, Prisma, StaffRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { FcmService } from '../../../common/fcm/fcm.service';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { auditActorLabel } from '../../../common/utils/audit-actor.util';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { StaffNotificationsService } from '../../staff-notifications/staff-notifications.service';
import { clause, renderNotification } from '../../../utils/notification-templates.util';
import { EmployeeProfileResolverService } from '../employee-profile-resolver.service';
import {
  CreateLeaveRequestDto,
  ListLeaveRequestsQueryDto,
  MarkLeaveDto,
  ReviewLeaveRequestDto,
  RevokeLeaveRequestDto,
} from './dto/leave-requests.dto';
import { LeaveAttendanceSyncService } from './leave-attendance-sync.service';
import { ScopeService } from '../../../common/scope/scope.service';
import { isPermanentForLeave, monthsUntilPermanent } from '../employees/employment-permanence.util';
import { leaveTypeRules, payCycleOf, payCyclesBetween, type LeaveTypeRules, type PayCycle } from './leave-type-rules';
import { assertMayChangeEmployee } from '../../../common/auth/super-admin';
import { cycleLabel } from '../installment-cycles.util';

/**
 * TAFSD-461: leave types no longer offered. Existing requests and attendance
 * days of these types stay as they are; new requests are refused and the
 * staff app is not offered them.
 */
const RETIRED_LEAVE_CODES = new Set(['ANNUAL']);

/** What leave policy reads to decide permanence (TAFSD-321). */
type PermanenceProfile = {
  is_permanent_employee: boolean;
  employment_subtype: EmploymentSubtype | null;
  join_date: Date | null;
  departments: { name: string } | null;
};

const LEAVE_INCLUDE = {
  leave_types: { select: { id: true, code: true, name: true, is_paid: true } },
  employee_profiles: {
    select: {
      id: true,
      full_name: true,
      employee_code: true,
      campus_id: true,
      segment_id: true,
      department_id: true,
      staff_category_id: true,
      is_permanent_employee: true,
      employment_subtype: true,
      join_date: true,
      departments: { select: { name: true } },
      campuses: { select: { id: true, campus_name: true } },
    },
  },
  reviewer: { select: { id: true, full_name: true } },
  // TAFSD-624: who entered it, when HR put the employee on leave themselves.
  enterer: { select: { id: true, full_name: true } },
} satisfies Prisma.leave_requestsInclude;

/** TAFSD-624: the order leave types are offered in. */
const LEAVE_TYPE_ORDER = ['SICK', 'CASUAL', 'UNPAID'];
const byLeaveTypeOrder = (a: { code: string }, b: { code: string }) =>
  (LEAVE_TYPE_ORDER.indexOf(a.code) === -1 ? 99 : LEAVE_TYPE_ORDER.indexOf(a.code)) -
  (LEAVE_TYPE_ORDER.indexOf(b.code) === -1 ? 99 : LEAVE_TYPE_ORDER.indexOf(b.code));

/** "Casual Leave" or "Casual" → "Casual Leave", never "Casual Leave leave". */
const leaveLabel = (name: string) => (/\bleave$/i.test(name.trim()) ? name.trim() : `${name.trim()} leave`);

/** TAFSD-624: the longest range HR can mark in one go. */
const MAX_MARK_DAYS = 366;

@Injectable()
export class LeaveRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly profileResolver: EmployeeProfileResolverService,
    private readonly attendanceSync: LeaveAttendanceSyncService,
    private readonly fcmService: FcmService,
    private readonly auditLogs: AuditLogsService,
    private readonly scope: ScopeService,
    private readonly staffNotifications: StaffNotificationsService,
  ) {}

  async create(userId: string, dto: CreateLeaveRequestDto, changedBy?: string) {
    const profile = await this.prisma.employee_profiles.findUnique({
      where: { user_id: userId },
      select: {
        id: true,
        full_name: true,
        campus_id: true,
        is_permanent_employee: true,
        employment_subtype: true,
        join_date: true,
        departments: { select: { name: true } },
      },
    });
    if (!profile) {
      throw new ForbiddenException('No employee profile is linked to this account');
    }

    const leaveType = await this.prisma.leave_types.findUnique({
      where: { code: dto.leaveTypeCode.toUpperCase() },
    });
    if (!leaveType) throw new BadRequestException('Invalid leave type');
    if (!leaveType.code) throw new BadRequestException('Leave type is not configured');
    if (RETIRED_LEAVE_CODES.has(leaveType.code)) {
      throw new BadRequestException(`${leaveType.name} leave is no longer offered`);
    }

    this.validateTypeRules(leaveType.code, dto, profile);
    this.validateAttachmentUrl(dto.attachmentUrl, profile.id);

    const startDate = this.parseDate(dto.startDate);
    const endDate = this.parseDate(dto.endDate);
    if (endDate < startDate) {
      throw new BadRequestException('End date must be on or after start date');
    }

    await this.assertTypeLimits(
      { id: leaveType.id, code: leaveType.code, name: leaveType.name },
      profile,
      startDate,
      endDate,
      { stage: 'create' },
    );
    await this.assertNoOverlap(profile.id, startDate, endDate);

    const request = await this.prisma.leave_requests.create({
      data: {
        employee_id: profile.id,
        leave_type_id: leaveType.id,
        start_date: startDate,
        end_date: endDate,
        reason: dto.reason?.trim() || null,
        attachment_url: dto.attachmentUrl?.trim() || null,
        attachment_type: dto.attachmentType?.trim() || null,
      },
      include: LEAVE_INCLUDE,
    });

    void this.auditLogs.log({
      entity_type: 'LEAVE_REQUEST',
      entity_id: String(request.id),
      action: 'CREATED',
      field: 'status',
      new_value: 'PENDING',
      changed_by: changedBy ?? userId,
      note: `${profile.full_name ?? 'Employee'} submitted ${leaveType.name} leave ${dto.startDate} → ${dto.endDate}.`,
    });

    void this.notifyApprovers(profile.full_name ?? 'Employee', leaveType.name, startDate, profile.campus_id);
    return request;
  }

  async listMine(userId: string) {
    const profile = await this.profileResolver.requireByUserId(userId);
    return this.prisma.leave_requests.findMany({
      where: { employee_id: profile.id },
      include: LEAVE_INCLUDE,
      orderBy: { created_at: 'desc' },
    });
  }

  async getSelfContext(userId: string) {
    const profile = await this.prisma.employee_profiles.findUnique({
      where: { user_id: userId },
      select: {
        id: true,
        is_permanent_employee: true,
        employment_subtype: true,
        join_date: true,
        full_name: true,
        departments: { select: { name: true } },
      },
    });
    if (!profile) {
      throw new ForbiddenException('No employee profile is linked to this account');
    }
    const isPermanentEmployee = this.isPermanentEmployee(profile);
    // TAFSD-461: only what this employee can apply for — Casual is for
    // permanent staff only, and retired types are never offered.
    // TAFSD-621: each type carries its rules (leave-type-rules.ts) so the app
    // can follow them, plus the pay cycles already at their limit.
    const offered = (
      await this.prisma.leave_types.findMany({
        select: { id: true, code: true, name: true, is_paid: true },
      })
    ).filter((t) => {
      const rules = leaveTypeRules(t.code);
      return !RETIRED_LEAVE_CODES.has(t.code) && !!rules && (!rules.permanentOnly || isPermanentEmployee);
    });
    const leaveTypes = await Promise.all(
      offered.map(async (t) => {
        const rules = leaveTypeRules(t.code)!;
        return {
          ...t,
          single_day: rules.singleDay,
          max_per_pay_cycle: rules.maxPerPayCycle,
          permanent_only: rules.permanentOnly,
          pay_cycles_at_limit: rules.maxPerPayCycle
            ? await this.payCyclesAtLimit(profile.id, t.id, rules.maxPerPayCycle)
            : [],
        };
      }),
    );
    leaveTypes.sort(byLeaveTypeOrder);
    return {
      employeeId: profile.id,
      isPermanentEmployee,
      leaveTypes,
    };
  }

  async cancelMine(userId: string, id: number) {
    const profile = await this.profileResolver.requireByUserId(userId);
    const request = await this.prisma.leave_requests.findFirst({
      where: { id, employee_id: profile.id },
    });
    if (!request) throw new NotFoundException('Leave request not found');
    if (request.status !== LeaveRequestStatus.PENDING) {
      throw new BadRequestException('Only pending requests can be cancelled');
    }

    await this.prisma.leave_requests.delete({ where: { id } });
    return { id };
  }

  async listForReview(query: ListLeaveRequestsQueryDto, user: IJwtStaffPayload) {
    this.assertApprovePermission(user);

    const campusIds = this.resolveCampusFilter(query.campusId, user);

    // campus_id is pulled out and intersected, not spread, so it never
    // silently overwrites (or gets overwritten by) the campusIds filter
    // below. See the scope-sweep handoff.
    const { campus_id: universalCampusFilter, ...restUniversalScope } =
      this.scope.whereForEmployees(user);
    const universalCampusIds = universalCampusFilter?.in;
    const effectiveCampusIds = universalCampusIds
      ? campusIds?.length
        ? campusIds.filter((id) => universalCampusIds.includes(id))
        : universalCampusIds
      : campusIds;

    const where: Prisma.leave_requestsWhereInput = {
      ...(query.status?.length ? { status: { in: query.status } } : {}),
      ...(query.leaveTypeCode?.length
        ? { leave_types: { code: { in: query.leaveTypeCode.map((c) => c.toUpperCase()) } } }
        : {}),
      employee_profiles: {
        ...(effectiveCampusIds !== undefined ? { campus_id: { in: effectiveCampusIds } } : {}),
        ...restUniversalScope,
      },
      ...(query.fromDate || query.toDate
        ? {
            AND: [
              query.toDate ? { start_date: { lte: this.parseDate(query.toDate) } } : {},
              query.fromDate ? { end_date: { gte: this.parseDate(query.fromDate) } } : {},
            ],
          }
        : {}),
    };

    const rows = await this.prisma.leave_requests.findMany({
      where,
      include: LEAVE_INCLUDE,
      orderBy: [{ status: 'asc' }, { created_at: 'desc' }],
    });
    return this.withRuleIssues(rows);
  }

  /** getById for the review screen: adds rule_issues (TAFSD-621). */
  async getForReview(id: number, user: IJwtStaffPayload) {
    const row = await this.getById(id, user);
    return (await this.withRuleIssues([row]))[0];
  }

  /**
   * TAFSD-621: for each PENDING request, the leave-type rules it breaks
   * (requests made before the rules existed can), so HR sees why approving
   * it will be refused. Other rows get an empty list.
   */
  async withRuleIssues<T extends Prisma.leave_requestsGetPayload<{ include: typeof LEAVE_INCLUDE }>>(
    rows: T[],
  ): Promise<(T & { rule_issues: string[] })[]> {
    const pending = rows.filter(
      (r) => r.status === LeaveRequestStatus.PENDING && leaveTypeRules(r.leave_types.code)?.maxPerPayCycle,
    );
    let others: { id: number; employee_id: number; leave_type_id: number; start_date: Date; end_date: Date; status: LeaveRequestStatus }[] = [];
    if (pending.length) {
      const min = new Date(Math.min(...pending.map((r) => r.start_date.getTime())));
      const max = new Date(Math.max(...pending.map((r) => r.end_date.getTime())));
      others = await this.prisma.leave_requests.findMany({
        where: {
          employee_id: { in: [...new Set(pending.map((r) => r.employee_id))] },
          leave_type_id: { in: [...new Set(pending.map((r) => r.leave_type_id))] },
          status: { in: [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED] },
          start_date: { lte: payCycleOf(max).end },
          end_date: { gte: payCycleOf(min).start },
        },
        select: { id: true, employee_id: true, leave_type_id: true, start_date: true, end_date: true, status: true },
        orderBy: { start_date: 'asc' },
      });
    }

    return rows.map((r) => {
      const rules = leaveTypeRules(r.leave_types.code);
      const issues: string[] = [];
      if (rules && r.status === LeaveRequestStatus.PENDING) {
        const name = `${r.leave_types.name} leave`;
        if (rules.permanentOnly && !this.isPermanentEmployee(r.employee_profiles)) {
          issues.push(`${name} is only for permanent staff, and this employee is not marked permanent.`);
        }
        if (rules.singleDay && r.start_date.getTime() !== r.end_date.getTime()) {
          issues.push(`${name} is for one day only; this request covers several days.`);
        }
        if (rules.maxPerPayCycle) {
          const cycles = new Set(payCyclesBetween(r.start_date, r.end_date).map((c) => c.key));
          const clash = others.filter(
            (o) =>
              o.id !== r.id &&
              o.employee_id === r.employee_id &&
              o.leave_type_id === r.leave_type_id &&
              payCyclesBetween(o.start_date, o.end_date).some((c) => cycles.has(c.key)),
          );
          if (clash.length >= rules.maxPerPayCycle) {
            const list = clash
              .map((o) => `${this.formatDate(o.start_date)} (${o.status.toLowerCase()})`)
              .join(', ');
            issues.push(
              `${name} is limited to ${rules.maxPerPayCycle === 1 ? 'once' : `${rules.maxPerPayCycle} times`} per pay cycle (26th to 25th); this employee also has ${list} in the same cycle.`,
            );
          }
        }
      }
      return { ...r, rule_issues: issues };
    });
  }

  async getById(id: number, user: IJwtStaffPayload) {
    this.assertApprovePermission(user);
    const request = await this.prisma.leave_requests.findUnique({
      where: { id },
      include: LEAVE_INCLUDE,
    });
    if (!request) throw new NotFoundException('Leave request not found');
    this.assertCampusAccess(user, request.employee_profiles.campus_id);
    // Covers segment/department/category, which the legacy campus-only check never did.
    this.scope.assertEmployee(user, request.employee_profiles);
    return request;
  }

  async review(id: number, dto: ReviewLeaveRequestDto, user: IJwtStaffPayload) {
    this.assertApprovePermission(user);

    if (dto.status !== LeaveRequestStatus.APPROVED && dto.status !== LeaveRequestStatus.REJECTED) {
      throw new BadRequestException('Review status must be APPROVED or REJECTED');
    }
    if (dto.status === LeaveRequestStatus.REJECTED && !dto.reviewReason?.trim()) {
      throw new BadRequestException('Rejection reason is required');
    }

    const existing = await this.getById(id, user);
    // Nobody decides their own leave, and only a super admin decides a super admin's.
    await assertMayChangeEmployee(this.prisma, user, existing.employee_id, 'leave request');
    if (existing.status !== LeaveRequestStatus.PENDING) {
      throw new BadRequestException('Only pending requests can be reviewed');
    }

    // TAFSD-462: sick leave is paid or unpaid by the approver's choice;
    // every other type by its leave type.
    const isSick = existing.leave_types.code === 'SICK';
    if (dto.status === LeaveRequestStatus.APPROVED && isSick && dto.isPaid === undefined) {
      throw new BadRequestException('Choose Paid or Unpaid to approve sick leave');
    }
    const isPaid =
      dto.status === LeaveRequestStatus.APPROVED
        ? isSick
          ? dto.isPaid!
          : existing.leave_types.is_paid
        : null;

    if (dto.status === LeaveRequestStatus.APPROVED) {
      if (!existing.employee_profiles.campus_id) {
        throw new BadRequestException('Employee has no campus assigned — cannot sync attendance');
      }
      // TAFSD-621: requests made before the rules existed (or a status change
      // since) are checked again here, against approved requests only.
      await this.assertTypeLimits(
        existing.leave_types,
        existing.employee_profiles,
        existing.start_date,
        existing.end_date,
        { stage: 'approve', excludeId: id },
      );
      await this.assertNoOverlap(
        existing.employee_id,
        existing.start_date,
        existing.end_date,
        id,
      );
    }

    const updated = await this.prisma.leave_requests.update({
      where: { id },
      data: {
        status: dto.status,
        is_paid: isPaid,
        review_reason: dto.reviewReason?.trim() || null,
        reviewed_by: user.sub,
        reviewed_at: new Date(),
      },
      include: LEAVE_INCLUDE,
    });

    if (dto.status === LeaveRequestStatus.APPROVED) {
      try {
        await this.attendanceSync.syncApprovedLeaveToAttendance(id);
      } catch (err) {
        await this.prisma.leave_requests.update({
          where: { id },
          data: {
            status: LeaveRequestStatus.PENDING,
            is_paid: null,
            review_reason: null,
            reviewed_by: null,
            reviewed_at: null,
          },
        });
        throw err;
      }
    }

    void this.auditLogs.log({
      entity_type: 'LEAVE_REQUEST',
      entity_id: String(id),
      action: dto.status === LeaveRequestStatus.APPROVED ? 'APPROVED' : 'REJECTED',
      field: 'status',
      old_value: 'PENDING',
      new_value: dto.status,
      changed_by: auditActorLabel(user),
      note: [
        this.leaveRequestNote(existing, dto.reviewReason?.trim()),
        isSick && isPaid !== null ? `Approved as ${isPaid ? 'paid' : 'unpaid'}.` : null,
      ]
        .filter(Boolean)
        .join(' '),
    });

    void this.notifyEmployeeReview(
      existing,
      dto.status === LeaveRequestStatus.APPROVED ? 'approved' : 'rejected',
      id,
      dto.reviewReason,
      isSick && isPaid !== null ? `approved (${isPaid ? 'paid' : 'unpaid'})` : undefined,
    );
    return updated;
  }

  async revoke(id: number, dto: RevokeLeaveRequestDto, user: IJwtStaffPayload) {
    this.assertApprovePermission(user);

    const reason = dto.reviewReason?.trim();
    if (!reason) {
      throw new BadRequestException('Revocation reason is required');
    }

    const existing = await this.getById(id, user);
    await assertMayChangeEmployee(this.prisma, user, existing.employee_id, 'leave request');
    if (existing.status !== LeaveRequestStatus.APPROVED) {
      throw new BadRequestException('Only approved requests can be revoked');
    }

    await this.attendanceSync.revertLeaveAttendance(id);

    const updated = await this.prisma.leave_requests.update({
      where: { id },
      data: {
        status: LeaveRequestStatus.REJECTED,
        is_paid: null,
        review_reason: reason,
        reviewed_by: user.sub,
        reviewed_at: new Date(),
      },
      include: LEAVE_INCLUDE,
    });

    void this.auditLogs.log({
      entity_type: 'LEAVE_REQUEST',
      entity_id: String(id),
      action: 'REVOKED',
      field: 'status',
      old_value: 'APPROVED',
      new_value: 'REJECTED',
      changed_by: auditActorLabel(user),
      note: this.leaveRequestNote(existing, reason),
    });

    void this.notifyEmployeeReview(existing, 'revoked', id, reason);
    return updated;
  }

  // ── TAFSD-624: HR puts an employee on leave without a request ──────────

  /** Every leave type HR can mark: all but the retired ones, with their rules for the form. */
  async markableLeaveTypes() {
    const types = await this.prisma.leave_types.findMany({
      select: { id: true, code: true, name: true, is_paid: true },
    });
    return types
      .filter((t) => !RETIRED_LEAVE_CODES.has(t.code))
      .map((t) => {
        const rules = leaveTypeRules(t.code);
        return {
          ...t,
          // Sick leave is paid or unpaid by HR's choice (TAFSD-462).
          paid_choice: t.code === 'SICK',
          single_day: rules?.singleDay ?? false,
          max_per_pay_cycle: rules?.maxPerPayCycle ?? null,
          permanent_only: rules?.permanentOnly ?? false,
        };
      })
      .sort(byLeaveTypeOrder);
  }

  /** What marking this leave would do, and what stands in its way. Saves nothing. */
  async checkMarkLeave(dto: MarkLeaveDto, user: IJwtStaffPayload) {
    const plan = await this.planMarkLeave(dto, user);
    return {
      employee: {
        id: plan.employee.id,
        full_name: plan.employee.full_name,
        employee_code: plan.employee.employee_code,
      },
      leave_type: { code: plan.leaveType.code, name: plan.leaveType.name },
      start_date: this.formatDate(plan.start),
      end_date: this.formatDate(plan.end),
      is_paid: plan.isPaid,
      working_days: plan.days.working,
      manual_days: plan.days.manual,
      /** Refused outright: nothing HR ticks gets past these. */
      blocking: plan.blocking,
      /** Leave-type rules it breaks: HR may enter it anyway with overrideRules. */
      rule_issues: plan.ruleIssues,
    };
  }

  /**
   * Saves the leave already approved, with HR recorded as who entered and
   * approved it, then writes attendance exactly as approving a request does.
   * The employee is notified, and HR can revoke it like any approved leave.
   */
  async markLeave(dto: MarkLeaveDto, user: IJwtStaffPayload) {
    const plan = await this.planMarkLeave(dto, user);
    const reason = dto.reason?.trim();
    if (!reason) throw new BadRequestException('Reason is required');
    if (plan.blocking.length) throw new BadRequestException(plan.blocking.join(' '));
    if (plan.isPaid === null) {
      throw new BadRequestException('Choose Paid or Unpaid for sick leave');
    }
    if (plan.ruleIssues.length && dto.overrideRules !== true) {
      throw new BadRequestException(
        `${plan.ruleIssues.join(' ')} Confirm the override to enter it anyway.`,
      );
    }

    const now = new Date();
    const created = await this.prisma.leave_requests.create({
      data: {
        employee_id: plan.employee.id,
        leave_type_id: plan.leaveType.id,
        start_date: plan.start,
        end_date: plan.end,
        reason,
        status: LeaveRequestStatus.APPROVED,
        is_paid: plan.isPaid,
        reviewed_by: user.sub,
        reviewed_at: now,
        entered_by: user.sub,
      },
      include: LEAVE_INCLUDE,
    });

    let attendanceDays: number;
    try {
      attendanceDays = await this.attendanceSync.syncApprovedLeaveToAttendance(created.id);
    } catch (err) {
      // Undo any day already written, then the leave itself.
      await this.attendanceSync.revertLeaveAttendance(created.id);
      await this.prisma.leave_requests.delete({ where: { id: created.id } });
      throw err;
    }

    const overridden = plan.ruleIssues.length ? plan.ruleIssues : [];
    void this.auditLogs.log({
      entity_type: 'LEAVE_REQUEST',
      entity_id: String(created.id),
      action: 'CREATED',
      field: 'status',
      new_value: 'APPROVED',
      changed_by: auditActorLabel(user),
      note: [
        `Entered by HR: ${leaveLabel(plan.leaveType.name)} for ${this.employeeLabel(plan.employee)}, ${this.dateRangeLabel(plan.start, plan.end)}, ${plan.isPaid ? 'paid' : 'unpaid'}.`,
        `Reason: "${reason}".`,
        `${attendanceDays} working day${attendanceDays === 1 ? '' : 's'} marked in attendance.`,
        overridden.length ? `Rules overridden: ${overridden.join(' ')}` : null,
      ]
        .filter(Boolean)
        .join(' '),
    });

    void this.notifyEmployeeReview(
      created,
      'entered',
      created.id,
      reason,
      plan.leaveType.code === 'SICK' ? `${plan.isPaid ? 'paid' : 'unpaid'}` : undefined,
    );

    return { ...created, attendance_days: attendanceDays, overridden_rules: overridden };
  }

  private async planMarkLeave(dto: MarkLeaveDto, user: IJwtStaffPayload) {
    const employee = await this.prisma.employee_profiles.findUnique({
      where: { id: dto.employeeId },
      select: {
        id: true,
        full_name: true,
        employee_code: true,
        campus_id: true,
        segment_id: true,
        department_id: true,
        staff_category_id: true,
        is_permanent_employee: true,
        employment_subtype: true,
        join_date: true,
        departments: { select: { name: true } },
      },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    this.assertCampusAccess(user, employee.campus_id);
    this.scope.assertEmployee(user, employee);
    // Nobody marks their own leave, and only a super admin marks a super admin's.
    await assertMayChangeEmployee(this.prisma, user, employee.id, 'leave');

    const leaveType = await this.prisma.leave_types.findUnique({
      where: { code: dto.leaveTypeCode.trim().toUpperCase() },
      select: { id: true, code: true, name: true, is_paid: true },
    });
    if (!leaveType) throw new BadRequestException('Invalid leave type');
    if (RETIRED_LEAVE_CODES.has(leaveType.code)) {
      throw new BadRequestException(`${leaveType.name} leave is no longer offered`);
    }

    const start = this.parseDate(dto.startDate);
    const end = this.parseDate(dto.endDate);
    if (end < start) throw new BadRequestException('End date must be on or after start date');
    if ((end.getTime() - start.getTime()) / 86_400_000 + 1 > MAX_MARK_DAYS) {
      throw new BadRequestException(`A leave can cover at most ${MAX_MARK_DAYS} days`);
    }

    const isPaid =
      leaveType.code === 'SICK' ? (dto.isPaid === undefined ? null : dto.isPaid) : leaveType.is_paid;

    const blocking: string[] = [];
    if (!employee.campus_id) {
      blocking.push('This employee has no campus assigned, so attendance cannot be marked.');
    }

    const overlap = await this.prisma.leave_requests.findFirst({
      where: {
        employee_id: employee.id,
        status: { in: [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED] },
        start_date: { lte: end },
        end_date: { gte: start },
      },
      select: { start_date: true, end_date: true, status: true, leave_types: { select: { name: true } } },
      orderBy: { start_date: 'asc' },
    });
    if (overlap) {
      const range = this.dateRangeLabel(overlap.start_date, overlap.end_date);
      blocking.push(
        overlap.status === LeaveRequestStatus.PENDING
          ? `This employee has a pending ${leaveLabel(overlap.leave_types.name).toLowerCase()} request for ${range}. Approve or reject it instead.`
          : `This employee is already on ${leaveLabel(overlap.leave_types.name).toLowerCase()} for ${range}.`,
      );
    }

    // Past dates are fine until that cycle's payroll is finalised for this employee.
    const finalized = await this.prisma.payroll_run_lines.findFirst({
      where: {
        employee_id: employee.id,
        finalized_at: { not: null },
        payroll_runs: { is_test: false, period_start: { lte: end }, period_end: { gte: start } },
      },
      select: { payroll_runs: { select: { period_start: true } } },
      orderBy: { payroll_runs: { period_start: 'desc' } },
    });
    if (finalized) {
      blocking.push(
        `Payroll for the ${cycleLabel(finalized.payroll_runs.period_start)} cycle is already finalised for this employee. Un-finalise it first, or choose later dates.`,
      );
    }

    const days = employee.campus_id
      ? await this.attendanceSync.previewLeaveDays(employee.id, employee.campus_id, start, end)
      : { working: [], manual: [] };

    const ruleIssues = await this.markRuleIssues(leaveType, employee, start, end);
    return { employee, leaveType, start, end, isPaid, blocking, ruleIssues, days };
  }

  /**
   * TAFSD-624: the leave-type rules (leave-type-rules.ts) an HR-entered leave
   * breaks. HR may override them (Aawaiz, 6 Dec 2026), so they are listed for
   * a warning rather than thrown like assertTypeLimits does. Only approved
   * leaves count toward the pay-cycle limit, as on approval.
   */
  async markRuleIssues(
    leaveType: { id: number; code: string; name: string },
    employee: PermanenceProfile & { id: number },
    start: Date,
    end: Date,
  ): Promise<string[]> {
    const rules = leaveTypeRules(leaveType.code);
    if (!rules) return [];
    const name = leaveLabel(leaveType.name);
    const issues: string[] = [];

    if (rules.permanentOnly && !this.isPermanentEmployee(employee)) {
      issues.push(
        employee.employment_subtype === EmploymentSubtype.CONTRACTUAL
          ? `${name} is only for permanent staff, and this employee is on contract.`
          : `${name} is only for permanent staff, and this employee is not marked permanent.`,
      );
    }
    if (rules.singleDay && start.getTime() !== end.getTime()) {
      issues.push(`${name} is for one day only; this covers ${this.dateRangeLabel(start, end)}.`);
    }
    if (rules.maxPerPayCycle) {
      for (const cycle of payCyclesBetween(start, end)) {
        const taken = await this.prisma.leave_requests.findMany({
          where: {
            employee_id: employee.id,
            leave_type_id: leaveType.id,
            status: LeaveRequestStatus.APPROVED,
            start_date: { lte: cycle.end },
            end_date: { gte: cycle.start },
          },
          select: { start_date: true },
          orderBy: { start_date: 'asc' },
          take: rules.maxPerPayCycle,
        });
        if (taken.length >= rules.maxPerPayCycle) {
          const limit = rules.maxPerPayCycle === 1 ? 'once' : `${rules.maxPerPayCycle} times`;
          issues.push(
            `${name} is limited to ${limit} per pay cycle (26th to 25th); this employee already has an approved ${name.toLowerCase()} on ${this.formatDate(taken[0].start_date)} in the ${cycle.label} cycle.`,
          );
        }
      }
    }
    return issues;
  }

  private dateRangeLabel(start: Date, end: Date): string {
    return start.getTime() === end.getTime()
      ? this.formatDate(start)
      : `${this.formatDate(start)} to ${this.formatDate(end)}`;
  }

  private validateTypeRules(
    code: string,
    dto: CreateLeaveRequestDto,
    profile: PermanenceProfile,
  ) {
    switch (code) {
      case 'CASUAL':
        // Permanence, one day and once per pay cycle: assertTypeLimits.
        break;
      case 'SICK':
        if (!dto.attachmentUrl?.trim() || !dto.attachmentType?.trim()) {
          throw new BadRequestException('Sick leave requires an attachment');
        }
        if (dto.attachmentType !== 'image' && dto.attachmentType !== 'document') {
          throw new BadRequestException('Attachment type must be image or document');
        }
        break;
      case 'UNPAID':
        if (!dto.reason?.trim()) {
          throw new BadRequestException('Reason is required for this leave type');
        }
        break;
      default:
        throw new BadRequestException('Unsupported leave type');
    }
  }

  private validateAttachmentUrl(url: string | undefined, employeeId: number) {
    if (!url?.trim()) return;
    const normalized = url.trim();
    const expectedSegment = `/employees/${employeeId}/leave-`;
    if (!normalized.includes(expectedSegment)) {
      throw new BadRequestException('Attachment must be uploaded for this employee');
    }
  }

  /**
   * TAFSD-621: the rules in leave-type-rules.ts that depend on who and when —
   * permanent staff only, one day, a per-pay-cycle limit. Shared by create and
   * approve, and written to be reused by any HR path that puts someone on
   * leave (TAFSD-624).
   *
   * - create: PENDING and APPROVED requests count toward the pay-cycle limit
   *   (26th to 25th), so a second request in the cycle is refused while the
   *   first is waiting.
   * - approve: only APPROVED ones count, so two old pending requests in one
   *   cycle don't block each other; approving one then blocks the other.
   * Rejected, revoked and cancelled requests never count.
   */
  async assertTypeLimits(
    leaveType: { id: number; code: string; name: string },
    employee: PermanenceProfile & { id: number },
    start: Date,
    end: Date,
    opts: { stage: 'create' | 'approve'; excludeId?: number },
  ) {
    const rules = leaveTypeRules(leaveType.code);
    if (!rules) return;
    const self = opts.stage === 'create';
    const name = `${leaveType.name} leave`;

    if (rules.permanentOnly && !this.isPermanentEmployee(employee)) {
      const who = self ? 'You are' : 'This employee is';
      const tail =
        employee.employment_subtype === EmploymentSubtype.CONTRACTUAL
          ? `${who} on contract.`
          : `${who} not marked permanent (staff become permanent after ${monthsUntilPermanent(employee.departments?.name)} months of service).`;
      throw new BadRequestException(`${name} is only for permanent staff. ${tail}`);
    }

    if (rules.singleDay && start.getTime() !== end.getTime()) {
      throw new BadRequestException(
        `${name} is for one day only. Choose a single date.`,
      );
    }

    if (rules.maxPerPayCycle) {
      await this.assertPayCycleLimit(leaveType, employee.id, start, end, rules, opts);
    }
  }

  private async assertPayCycleLimit(
    leaveType: { id: number; name: string },
    employeeId: number,
    start: Date,
    end: Date,
    rules: LeaveTypeRules,
    opts: { stage: 'create' | 'approve'; excludeId?: number },
  ) {
    const statuses =
      opts.stage === 'create'
        ? [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED]
        : [LeaveRequestStatus.APPROVED];
    // A single-day type falls in one cycle; a range is checked cycle by cycle.
    for (const cycle of payCyclesBetween(start, end)) {
      const taken = await this.prisma.leave_requests.findMany({
        where: {
          employee_id: employeeId,
          leave_type_id: leaveType.id,
          status: { in: statuses },
          start_date: { lte: cycle.end },
          end_date: { gte: cycle.start },
          ...(opts.excludeId != null ? { id: { not: opts.excludeId } } : {}),
        },
        select: { start_date: true, status: true },
        orderBy: { start_date: 'asc' },
        take: rules.maxPerPayCycle!,
      });
      if (taken.length >= rules.maxPerPayCycle!) {
        const first = taken[0];
        const limit = rules.maxPerPayCycle === 1 ? 'once' : `${rules.maxPerPayCycle} times`;
        const whose = opts.stage === 'create' ? 'You already have' : 'This employee already has';
        throw new BadRequestException(
          `${leaveType.name} leave can be taken ${limit} per pay cycle (26th to 25th). ${whose} ${first.status === LeaveRequestStatus.PENDING ? 'a pending' : 'an approved'} ${leaveType.name.toLowerCase()} leave on ${this.formatDate(first.start_date)}, in the ${cycle.label} cycle.`,
        );
      }
    }
  }

  /**
   * Pay cycles, from the current one's predecessor on, where the employee is
   * already at the limit (pending + approved), as dates the app can compare
   * a picked day against.
   */
  private async payCyclesAtLimit(
    employeeId: number,
    leaveTypeId: number,
    max: number,
  ): Promise<{ start: string; end: string; label: string }[]> {
    const current = payCycleOf(new Date());
    const from = payCycleOf(new Date(current.start.getTime() - 86_400_000)).start;
    const rows = await this.prisma.leave_requests.findMany({
      where: {
        employee_id: employeeId,
        leave_type_id: leaveTypeId,
        status: { in: [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED] },
        end_date: { gte: from },
      },
      select: { start_date: true, end_date: true },
    });
    const counts = new Map<string, { n: number; cycle: PayCycle }>();
    for (const r of rows) {
      for (const c of payCyclesBetween(r.start_date, r.end_date)) {
        counts.set(c.key, { n: (counts.get(c.key)?.n ?? 0) + 1, cycle: c });
      }
    }
    return [...counts.values()]
      .filter((v) => v.n >= max)
      .map((v) => v.cycle)
      .sort((a, b) => a.start.getTime() - b.start.getTime())
      .map((c) => ({ start: this.formatDate(c.start), end: this.formatDate(c.end), label: c.label }));
  }

  private isPermanentEmployee(profile: PermanenceProfile): boolean {
    return isPermanentForLeave(profile);
  }


  private async assertNoOverlap(
    employeeId: number,
    start: Date,
    end: Date,
    excludeId?: number,
  ) {
    const overlap = await this.prisma.leave_requests.findFirst({
      where: {
        employee_id: employeeId,
        status: { in: [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED] },
        start_date: { lte: end },
        end_date: { gte: start },
        ...(excludeId != null ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });
    if (overlap) {
      throw new BadRequestException('Leave dates overlap an existing pending or approved request');
    }
  }

  private parseDate(dateStr: string): Date {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) throw new BadRequestException('Invalid date');
    d.setUTCHours(0, 0, 0, 0);
    return d;
  }

  private resolveCampusFilter(
    queryCampusIds: number[] | undefined,
    user: IJwtStaffPayload,
  ): number[] | undefined {
    return this.scope.campusIdsFor(user, queryCampusIds);
  }

  private assertCampusAccess(user: IJwtStaffPayload, employeeCampusId: number | null) {
    if (user.role === StaffRole.SUPER_ADMIN) return;
    this.scope.assertCampus(user, employeeCampusId);
  }

  private employeeLabel(profile: { full_name: string | null; employee_code: string | null }): string {
    return profile.full_name
      ? `${profile.full_name}${profile.employee_code ? ` (${profile.employee_code})` : ''}`
      : profile.employee_code ?? 'Unknown employee';
  }

  private formatDate(d: Date): string {
    return d.toISOString().slice(0, 10);
  }

  private leaveRequestNote(
    existing: Prisma.leave_requestsGetPayload<{ include: typeof LEAVE_INCLUDE }>,
    decisionNote?: string,
  ): string {
    const dateRange =
      existing.start_date.getTime() === existing.end_date.getTime()
        ? this.formatDate(existing.start_date)
        : `${this.formatDate(existing.start_date)} to ${this.formatDate(existing.end_date)}`;
    const parts = [
      `${existing.leave_types.name} leave for ${this.employeeLabel(existing.employee_profiles)}, ${dateRange}.`,
      `Applied ${this.formatDate(existing.created_at)}${existing.reason ? ` — "${existing.reason}"` : ''}.`,
    ];
    if (decisionNote) parts.push(`Decision: ${decisionNote}`);
    return parts.join(' ');
  }

  private assertApprovePermission(user: IJwtStaffPayload) {
    if (user.role === StaffRole.SUPER_ADMIN) return;
    if (user.permissions?.includes('hr.leave.approve')) return;
    throw new ForbiddenException('Your account does not have permission: hr.leave.approve');
  }

  /**
   * TAFSD-513 (item 68): the decision lands in the staff app's notice inbox
   * with a push (StaffNotificationsService), not just a bare push, and its
   * text comes from the Notification Templates page.
   */
  private async notifyEmployeeReview(
    existing: Prisma.leave_requestsGetPayload<{ include: typeof LEAVE_INCLUDE }>,
    outcome: 'approved' | 'rejected' | 'revoked' | 'entered',
    id: number,
    reason?: string | null,
    decisionLabel?: string,
  ) {
    const employeeUser = await this.prisma.employee_profiles.findUnique({
      where: { id: existing.employee_id },
      select: { user_id: true },
    });
    if (!employeeUser?.user_id) return;

    const fallback = {
      approved: { title: 'Leave request approved', body: 'Your {leave_type} request for {dates} was {decision}.' },
      rejected: { title: 'Leave request rejected', body: 'Your {leave_type} request for {dates} was rejected.{reason_clause}' },
      revoked: { title: 'Leave request revoked', body: 'Your approved {leave_type} for {dates} was revoked.{reason_clause}' },
      // TAFSD-624: HR put the employee on leave without a request from them.
      // {decision} is "paid" / "unpaid" for sick leave, else "entered".
      entered: { title: 'Leave marked by HR', body: 'HR marked {leave_type} for you for {dates}.{reason_clause}' },
    }[outcome];
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const start = day(existing.start_date);
    const end = day(existing.end_date);
    const text = await renderNotification(this.prisma, `notif_staff_leave_${outcome}`, fallback, {
      leave_type: existing.leave_types.name,
      dates: start === end ? start : `${start} to ${end}`,
      decision: decisionLabel ?? outcome,
      reason: reason?.trim() ?? '',
      reason_clause: clause('Reason', reason),
    });
    if (!text) return;
    await this.staffNotifications.notify(employeeUser.user_id, {
      kind: `LEAVE_${outcome.toUpperCase()}`,
      title: text.title,
      body: text.body,
      link: '/hr/leaves',
      entityType: 'LEAVE_REQUEST',
      entityId: String(id),
      pushData: { leave_request_id: String(id), status: outcome.toUpperCase() },
    });
  }

  private async notifyApprovers(
    employeeName: string,
    leaveTypeName: string,
    startDate: Date,
    campusId: number | null,
  ) {
    const perm = await this.prisma.permissions.findUnique({
      where: { key: 'hr.leave.approve' },
    });
    if (!perm) return;

    const roleRows = await this.prisma.role_permissions.findMany({
      where: { permission_id: perm.id },
      select: { role: true },
    });
    const rolesWithPerm = roleRows.map((r) => r.role);

    const users = await this.prisma.users.findMany({
      where: {
        is_active: true,
        deleted_at: null,
        AND: [
          {
            OR: [
              { role: StaffRole.SUPER_ADMIN },
              ...(rolesWithPerm.length > 0 ? [{ role: { in: rolesWithPerm } }] : []),
              { user_permissions: { some: { permission_id: perm.id } } },
            ],
          },
          ...(campusId != null
            ? [
                {
                  OR: [
                    { role: StaffRole.SUPER_ADMIN },
                    { campus_id: campusId },
                  ],
                },
              ]
            : []),
        ],
      },
      select: { id: true },
    });

    const userIds = [...new Set(users.map((u) => u.id))];
    if (userIds.length === 0) return;

    const dateLabel = startDate.toISOString().slice(0, 10);
    // TAFSD-514: text from the Notification Templates page.
    const text = await renderNotification(
      this.prisma,
      'notif_staff_leave_new',
      { title: 'New leave request', body: '{employee_name} submitted {leave_type} starting {date}' },
      { employee_name: employeeName, leave_type: leaveTypeName, date: dateLabel },
    );
    if (!text) return;
    await this.fcmService.sendToUsers(userIds, text.title, text.body, { type: 'leave_request', date: dateLabel });
  }
}
