import { Injectable, NotFoundException } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  AUDIT_ACTOR_UUID_RE,
  AUDIT_SYSTEM_ACTOR_LABELS,
  resolveAuditActorDisplay,
} from '../../common/utils/audit-actor.util';
import { QueryAuditLogsDto } from './dto/query-audit-logs.dto';
import { ScopeService } from '../../common/scope/scope.service';
import { applyStudentScope } from '../../common/staff-scope';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';

const SECTION_ENTITY_TYPES: Record<string, string[]> = {
  student: ['STUDENT', 'GUARDIAN', 'FAMILY', 'TRANSFER', 'STUDENT_FLAG', 'STUDENT_DOCUMENT', 'EXAM_SCHEDULE', 'EXAM_DOCUMENT'],
  finance: [
    'VOUCHER',
    'DEPOSIT',
    'CLASS_FEE_SCHEDULE',
    'STUDENT_FEE_SCHEDULE',
    'BULK_VOUCHER',
    'CHEQUE',
    'DISCOUNT_PRESET',
    'SCHOLARSHIP_PRESET',
    'STUDENT_FEE_INSTALLMENT',
    'BUNDLE_NAME',
    'FAMILY_CREDIT',
    // TAFSD-605: extracurricular fees.
    'EC_FEE_HEAD',
    'EC_CLASS_FEE_SCHEDULE',
    'EC_STUDENT_CHARGE',
    'EC_VOUCHER',
    'EC_DEPOSIT',
  ],
  communication: ['NOTICE', 'EMPLOYEE_NOTICE', 'SUPPORT_TICKET', 'SUPPORT_TICKET_ROUTING', 'CHAT_CONVERSATION', 'CHAT_MESSAGE'],
  hr: [
    'EMPLOYEE',
    'DEPARTMENT',
    'STAFF_CATEGORY',
    'SEGMENT',
    'LEAVE_REQUEST',
    'PAYROLL_RUN',
    'HR_POLICY_SET',
    'HR_POLICY_RULE',
    'ACADEMIC_CALENDAR_DAY',
    'SATURDAY_SCHEDULE',
    'EMPLOYEE_SHIFT_OVERRIDE',
  ],
  attendance: [
    'STUDENT_ATTENDANCE',
    'STAFF_ATTENDANCE',
    'ATTENDANCE_OBJECTION',
    'CLASS_ATTENDANCE_MODE',
    'TIMETABLE',
    'TIMETABLE_SLOT',
    'SUBJECT',
    'ZK_ATTENDANCE_MAPPING',
    'CLASS_CHECK_IN_SCHEDULE',
    'ROLL_SESSION',
  ],
  'school-setup': ['CAMPUS', 'CLASS', 'SECTION', 'SEGMENT', 'FEE_TYPE', 'BANK'],
  'house-balancer': ['HOUSE'],
  system: ['USER', 'PERMISSION', 'BACKUP', 'MCP_TOKEN', 'MCP_TOOL', 'MCP_OAUTH'],
  'app-config': ['APP_CONFIG'],
  'parent-requests': ['PARENT_CHANGE_REQUEST'],
};

const HOUSE_BALANCER_STUDENT_NOTES = [
  'Reassigned via house balancer',
  'Reassigned via campus-wide house balancer',
] as const;

const SUPER_ADMIN_ONLY_ENTITY_TYPES = ['PARENT_CHANGE_REQUEST'];

/**
 * The activity feed counts at most this many matches (TAFSD-326). An exact
 * count read ~140k rows on every page load (0.4 s idle, up to 12 s under
 * load); past the cap the total is reported as a lower bound.
 */
const AUDIT_COUNT_CAP = 10_000;

/** entity_id on these rows is employee_profiles.id */
const EMPLOYEE_ENTITY_TYPES = new Set(['STAFF_ATTENDANCE', 'EMPLOYEE']);

export type AuditLogParams = {
  entity_type: string;
  entity_id: string;
  action: string;
  section?: string | null;
  field?: string | null;
  old_value?: string | null;
  new_value?: string | null;
  changed_by: string;
  student_id?: number | null;
  note?: string | null;
  parent_id?: number | null;
};

/**
 * `key:value` prefixes understood by the free-text search. Anything else is a
 * bare term and is matched against every searchable column at once.
 */
const SEARCH_KEYS = [
  'entity',
  'id',
  'action',
  'section',
  'field',
  'actor',
  'note',
  'value',
] as const;

type SearchTerm = { key: (typeof SEARCH_KEYS)[number] | null; value: string };

/** `a,b , c` -> ['a','b','c']; blank or undefined -> []. */
function splitCsv(raw?: string): string[] {
  return (raw ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Split a search string into terms, honouring quoted phrases so
 * `note:"marked as left"` and `"monthly pay"` behave as one term.
 */
export function parseSearchTerms(raw: string): SearchTerm[] {
  const terms: SearchTerm[] = [];
  const pattern = /(\w+):("[^"]*"|'[^']*'|\S+)|("[^"]*"|'[^']*'|\S+)/g;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(raw)) !== null) {
    const unquote = (v: string) => v.replace(/^["']|["']$/g, '').trim();
    if (match[1]) {
      const key = match[1].toLowerCase() as (typeof SEARCH_KEYS)[number];
      const value = unquote(match[2]);
      if (!value) continue;
      // An unknown prefix is not a filter -- treat the whole token as text,
      // so searching for `http://x` or `03-0049` does not silently match all.
      terms.push(
        SEARCH_KEYS.includes(key)
          ? { key, value }
          : { key: null, value: `${match[1]}:${value}` },
      );
    } else if (match[3]) {
      const value = unquote(match[3]);
      if (value) terms.push({ key: null, value });
    }
  }

  return terms;
}

export type AuditCategory = 'Profile' | 'Attendance' | 'Payroll' | 'Access' | 'Device';

export function resolveAuditCategory(log: {
  entity_type: string;
  action: string;
  section?: string | null;
  field?: string | null;
  note?: string | null;
}): AuditCategory {
  const entityType = log.entity_type?.toUpperCase() ?? '';
  const action = log.action?.toUpperCase() ?? '';
  const section = log.section?.toLowerCase() ?? '';
  const field = log.field?.toLowerCase() ?? '';
  const note = log.note?.toLowerCase() ?? '';

  // 1. Device: biometric mapping added or removed
  if (
    entityType === 'ZK_ATTENDANCE_MAPPING' ||
    action.includes('BIOMETRIC') ||
    action.includes('ZK') ||
    note.includes('biometric') ||
    note.includes('device mapping')
  ) {
    return 'Device';
  }

  // 2. Access: login account created, password reset, tiles & scope changes, impersonation
  if (
    entityType === 'USER' ||
    entityType === 'PERMISSION' ||
    section === 'system' ||
    action.includes('IMPERSONAT') ||
    action.includes('PASSWORD') ||
    action.includes('LOGIN') ||
    action.includes('TILE') ||
    action.includes('SCOPE') ||
    action.includes('ACCESS') ||
    field === 'password' ||
    field === 'password_hash' ||
    field === 'tiles' ||
    field === 'scope' ||
    note.includes('impersonat')
  ) {
    return 'Access';
  }

  // 3. Payroll: increments, loans, security deposits, payroll lines generated/regenerated
  if (
    entityType === 'PAYROLL_RUN' ||
    entityType === 'INCREMENT' ||
    entityType.startsWith('LOAN') ||
    entityType.startsWith('SECURITY_DEPOSIT') ||
    action.includes('PAYROLL') ||
    action.includes('LOAN') ||
    action.includes('INCREMENT') ||
    action.includes('SECURITY_DEPOSIT') ||
    note.includes('payroll') ||
    note.includes('loan') ||
    note.includes('increment') ||
    note.includes('security deposit')
  ) {
    return 'Payroll';
  }

  // 4. Attendance: overrides, objections & resolution, manual check-ins, shift overrides, recomputes
  if (
    entityType === 'STAFF_ATTENDANCE' ||
    entityType === 'EMPLOYEE_SHIFT_OVERRIDE' ||
    entityType === 'ATTENDANCE_OBJECTION' ||
    section === 'attendance' ||
    action.includes('ATTENDANCE') ||
    action.includes('OBJECTION') ||
    action.includes('RECOMPUTE') ||
    action.includes('SHIFT_OVERRIDE') ||
    action.includes('CHECK_IN') ||
    note.includes('attendance') ||
    note.includes('objection') ||
    note.includes('shift override') ||
    note.includes('recompute')
  ) {
    return 'Attendance';
  }

  // 5. Profile: edits from audit log with what changed (timings, working days, check-in source, pay, campus, job title, status, joining & leaving dates)
  return 'Profile';
}

@Injectable()
export class AuditLogsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
  ) {}

  /**
   * Whether the caller's data scope narrows anything at all, on any dimension.
   * SUPER_ADMIN and internal callers are never restricted.
   */
  private isScopeRestricted(user?: IJwtStaffPayload): boolean {
    if (!user || this.scope.isExempt(user)) return false;
    return !this.scope.isUnrestricted(user);
  }

  /**
   * Log an event. Fire-and-forget safe: failures are swallowed so user actions
   * are never blocked. Returns the new row id when successful (for grouping).
   */
  async log(params: AuditLogParams): Promise<number | null> {
    try {
      const section = params.section ?? this.deriveSectionFromEntityType(params.entity_type);
      const row = await this.prisma.audit_logs.create({
        data: {
          entity_type: params.entity_type,
          entity_id: params.entity_id,
          action: params.action,
          section,
          field: params.field || null,
          old_value: params.old_value || null,
          new_value: params.new_value || null,
          changed_by: params.changed_by,
          student_id: params.student_id || null,
          note: params.note || null,
          parent_id: params.parent_id ?? null,
        },
        select: { id: true },
      });
      return row.id;
    } catch (err) {
      console.error('[AuditLog] Failed to write log entry:', err);
      return null;
    }
  }

  /**
   * Log several independent events in one insert. Same fire-and-forget
   * contract as log(); use it instead of awaiting log() in a loop, which costs
   * one database round trip per row.
   */
  async logMany(entries: AuditLogParams[]): Promise<void> {
    if (entries.length === 0) return;
    try {
      await this.prisma.audit_logs.createMany({
        data: entries.map((params) => ({
          entity_type: params.entity_type,
          entity_id: params.entity_id,
          action: params.action,
          section: params.section ?? this.deriveSectionFromEntityType(params.entity_type),
          field: params.field || null,
          old_value: params.old_value || null,
          new_value: params.new_value || null,
          changed_by: params.changed_by,
          student_id: params.student_id || null,
          note: params.note || null,
          parent_id: params.parent_id ?? null,
        })),
      });
    } catch (err) {
      console.error('[AuditLog] Failed to write log entries:', err);
    }
  }

  /**
   * One user action → one parent row + optional child detail rows.
   * Children inherit changed_by from the parent when omitted.
   */
  async logGroup(
    parent: AuditLogParams,
    children: Array<Omit<AuditLogParams, 'changed_by'> & { changed_by?: string }> = [],
  ): Promise<number | null> {
    const parentId = await this.log(parent);
    if (parentId == null || children.length === 0) return parentId;

    await this.logMany(
      children.map((child) => ({
        ...child,
        changed_by: child.changed_by ?? parent.changed_by,
        parent_id: parentId,
      })),
    );
    return parentId;
  }

  private deriveSectionFromEntityType(entityType: string): string | null {
    for (const [section, types] of Object.entries(SECTION_ENTITY_TYPES)) {
      if (types.includes(entityType)) return section;
    }
    return null;
  }

  /**
   * The where-fragment for one section tab. A section matches either by the
   * stored `section` column or by the entity types that belong to it, because
   * rows written before `section` existed only carry `entity_type`.
   */
  private sectionClause(section: string): any {
    if (section === 'house-balancer') {
      return {
        OR: [
          { section: 'house-balancer' },
          {
            entity_type: 'HOUSE',
            action: { in: ['REBALANCED', 'CAMPUS_REBALANCED'] },
          },
        ],
      };
    }
    const sectionTypes = SECTION_ENTITY_TYPES[section] ?? [];
    if (sectionTypes.length > 0) {
      return { OR: [{ section }, { entity_type: { in: sectionTypes } }] };
    }
    return { section };
  }

  /**
   * Ways one term can identify the actor.
   *
   * `changed_by` holds a uuid, a username, or a system label, but people search
   * for the name they see in the Actor column -- which is resolved from
   * `users`. So the typed text is matched against usernames and full names and
   * the hits are folded back into `changed_by`.
   */
  private async actorClauses(value: string): Promise<any[]> {
    const like = { contains: value, mode: 'insensitive' as const };
    const clauses: any[] = [{ changed_by: like }];

    const users = await this.prisma.users.findMany({
      where: { OR: [{ username: like }, { full_name: like }] },
      select: { id: true, username: true },
      take: 200,
    });
    if (users.length > 0) {
      clauses.push({
        changed_by: { in: [...users.map((u) => u.id), ...users.map((u) => u.username)] },
      });
    }

    // System actors are labels, not users -- "scheduler", "system", etc.
    const systemHits = Object.entries(AUDIT_SYSTEM_ACTOR_LABELS)
      .filter(([actor, label]) =>
        actor.toLowerCase().includes(value.toLowerCase()) ||
        label.toLowerCase().includes(value.toLowerCase()),
      )
      .map(([actor]) => actor);
    if (systemHits.length > 0) clauses.push({ changed_by: { in: systemHits } });

    return clauses;
  }

  /**
   * Employee rows carry `entity_id = employee_profiles.id`, so an employee's
   * name or code appears nowhere in the row itself. Resolve it to ids.
   */
  private async employeeClauses(value: string): Promise<any[]> {
    const like = { contains: value, mode: 'insensitive' as const };
    const employees = await this.prisma.employee_profiles.findMany({
      where: { OR: [{ full_name: like }, { employee_code: like }] },
      select: { id: true },
      take: 500,
    });
    if (employees.length === 0) return [];
    return [
      {
        entity_type: { in: [...EMPLOYEE_ENTITY_TYPES] },
        entity_id: { in: employees.map((e) => String(e.id)) },
      },
    ];
  }

  private async termClause(term: SearchTerm): Promise<any> {
    const like = { contains: term.value, mode: 'insensitive' as const };

    switch (term.key) {
      case 'entity':
        return { entity_type: like };
      case 'id':
        return { entity_id: term.value };
      case 'action':
        return { action: like };
      case 'section':
        return { section: like };
      case 'field':
        return { field: like };
      case 'note':
        return { note: like };
      case 'value':
        return { OR: [{ old_value: like }, { new_value: like }] };
      case 'actor':
        return { OR: await this.actorClauses(term.value) };
      default:
        return {
          OR: [
            { entity_type: like },
            { entity_id: like },
            { action: like },
            { section: like },
            { field: like },
            { old_value: like },
            { new_value: like },
            { note: like },
            ...(await this.actorClauses(term.value)),
            ...(await this.employeeClauses(term.value)),
          ],
        };
    }
  }

  /**
   * Free-text search. Terms AND together so each one narrows the result --
   * `voucher deleted umer` means all three, not any of them.
   */
  private async buildSearchClause(raw: string): Promise<any | null> {
    const terms = parseSearchTerms(raw);
    if (terms.length === 0) return null;
    const clauses = await Promise.all(terms.map((term) => this.termClause(term)));
    return clauses.length === 1 ? clauses[0] : { AND: clauses };
  }

  /**
   * Find logs matching query criteria.
   * Global feed: top-level parents only (`parent_id` null), with `children` attached.
   * Student-scoped: top-level rows for that student (parent_id null, or orphans whose
   * parent is not student-scoped), each with nested children when available.
   * Employee-scoped: top-level rows for that employee across Profile, Attendance, Payroll,
   * Access, and Device categories, each with nested children when available.
   */
  async findAll(query: QueryAuditLogsDto, requestingUser?: Partial<IJwtStaffPayload>) {
    const where: any = {};
    const studentId = query.student_id ? Number(query.student_id) : null;
    const isStudentScoped = studentId != null && Number.isFinite(studentId);
    const employeeId = query.employee_id ? Number(query.employee_id) : null;
    const isEmployeeScoped = employeeId != null && Number.isFinite(employeeId);

    // Global activity feed hides children (they're nested under parents).
    // Student & employee timelines also return top-level rows only; children are nested below.
    if (!isStudentScoped && !isEmployeeScoped) {
      where.parent_id = null;
    }

    if (isStudentScoped) {
      where.student_id = studentId;
    }
    const sections = splitCsv(query.section);
    if (sections.length > 0) {
      // One clause per section, ORed: picking HR and Finance means either,
      // never both at once, which is what an AND would have meant.
      where.AND = [
        ...(where.AND ?? []),
        { OR: sections.map((section) => this.sectionClause(section)) },
      ];
    }
    if (query.entity_type) {
      const types = query.entity_type.split(',').map((t) => t.trim()).filter(Boolean);
      if (types.length > 1) {
        where.entity_type = { in: types };
      } else if (types.length === 1) {
        where.entity_type = types[0];
      }
    }
    if (query.entity_id) {
      where.entity_id = query.entity_id;
    }
    const actions = splitCsv(query.action);
    if (actions.length > 0) {
      where.action = actions.length === 1 ? actions[0] : { in: actions };
    }
    const fields = splitCsv(query.field);
    if (fields.length > 0) {
      where.field = fields.length === 1 ? fields[0] : { in: fields };
    }
    if (query.changed_by) {
      where.changed_by = { contains: query.changed_by, mode: 'insensitive' };
    }

    if (query.from || query.to) {
      where.changed_at = {};
      if (query.from) {
        where.changed_at.gte = new Date(query.from);
      }
      if (query.to) {
        where.changed_at.lte = new Date(query.to);
      }
    }

    const clauses: any[] = [where];

    if (isEmployeeScoped) {
      const employee = await this.prisma.employee_profiles.findUnique({
        where: { id: employeeId },
        select: {
          id: true,
          user_id: true,
          full_name: true,
          employee_code: true,
          campus_id: true,
          segment_id: true,
          department_id: true,
          staff_category_id: true,
        },
      });
      if (!employee) {
        throw new NotFoundException(`Employee #${employeeId} not found`);
      }
      if (this.isScopeRestricted(requestingUser as IJwtStaffPayload)) {
        this.scope.assertEmployee(requestingUser as IJwtStaffPayload, employee);
      }

      const [mappings, objections, shiftOverrides] = await Promise.all([
        this.prisma.device_user_mappings.findMany({
          where: { employee_id: employeeId },
          select: { id: true },
        }),
        this.prisma.attendance_objections.findMany({
          where: { employee_id: employeeId },
          select: { id: true },
        }),
        this.prisma.employee_shift_overrides.findMany({
          where: { employee_id: employeeId },
          select: { id: true },
        }),
      ]);

      const mappingIds = mappings.map((m) => String(m.id));
      const objectionIds = objections.map((o) => String(o.id));
      const shiftOverrideIds = shiftOverrides.map((s) => String(s.id));

      const employeeOrClauses: any[] = [
        { entity_type: 'EMPLOYEE', entity_id: String(employeeId) },
        { entity_type: 'STAFF_ATTENDANCE', entity_id: String(employeeId) },
        { entity_type: 'EMPLOYEE_SHIFT_OVERRIDE', entity_id: String(employeeId) },
        { entity_type: 'EMPLOYEE_SHIFT_OVERRIDE', entity_id: { contains: String(employeeId) } },
        ...(shiftOverrideIds.length > 0
          ? [{ entity_type: 'EMPLOYEE_SHIFT_OVERRIDE', entity_id: { in: shiftOverrideIds } }]
          : []),
        ...(objectionIds.length > 0
          ? [{ entity_type: 'ATTENDANCE_OBJECTION', entity_id: { in: objectionIds } }]
          : []),
        ...(mappingIds.length > 0
          ? [{ entity_type: 'ZK_ATTENDANCE_MAPPING', entity_id: { in: mappingIds } }]
          : []),
        { entity_type: 'PAYROLL_RUN', field: 'employee_id', new_value: String(employeeId) },
        { note: { contains: `employee #${employeeId}`, mode: 'insensitive' as const } },
        { note: { contains: `employee ${employeeId}`, mode: 'insensitive' as const } },
      ];

      if (employee.user_id) {
        employeeOrClauses.push(
          { entity_type: 'USER', entity_id: employee.user_id },
          { entity_type: 'PERMISSION', entity_id: employee.user_id },
          { note: { contains: employee.user_id, mode: 'insensitive' as const } },
        );
      }

      if (employee.full_name?.trim()) {
        const name = employee.full_name.trim();
        employeeOrClauses.push(
          { entity_type: 'ATTENDANCE_OBJECTION', note: { contains: name, mode: 'insensitive' as const } },
          { entity_type: 'ZK_ATTENDANCE_MAPPING', note: { contains: name, mode: 'insensitive' as const } },
        );
      }

      if (employee.employee_code?.trim()) {
        const code = employee.employee_code.trim();
        employeeOrClauses.push(
          { entity_type: 'ATTENDANCE_OBJECTION', note: { contains: code, mode: 'insensitive' as const } },
          { note: { contains: `(${code})`, mode: 'insensitive' as const } },
        );
      }

      clauses.push({ OR: employeeOrClauses });
    }

    if (!isStudentScoped && !isEmployeeScoped) {
      clauses.push({
        NOT: {
          AND: [
            { field: 'student.house_id' },
            { note: { in: [...HOUSE_BALANCER_STUDENT_NOTES] } },
          ],
        },
      });
    }

    if (query.q?.trim()) {
      const searchClause = await this.buildSearchClause(query.q);
      if (searchClause) {
        if (isStudentScoped || isEmployeeScoped) {
          clauses.push(searchClause);
        } else {
          // The global feed only lists parents, but the text people search for
          // often lives on a child row -- "monthly_pay" is a child of one
          // "Employee updated" parent. Lift those matches to their parents so
          // the hit is not invisible.
          const childHits = await this.prisma.audit_logs.findMany({
            where: { AND: [searchClause, { parent_id: { not: null } }] },
            select: { parent_id: true },
            distinct: ['parent_id'],
            take: 5000,
          });
          const parentIds = childHits
            .map((c) => c.parent_id)
            .filter((id): id is number => id != null);
          clauses.push(
            parentIds.length > 0
              ? { OR: [searchClause, { id: { in: parentIds } }] }
              : searchClause,
          );
        }
      }
    }

    const isSuperAdmin = requestingUser?.role === StaffRole.SUPER_ADMIN;
    if (!isSuperAdmin) {
      clauses.push({ entity_type: { notIn: SUPER_ADMIN_ONLY_ENTITY_TYPES } });
    }

    // A scope-restricted caller sees only events tied to a student inside their
    // scope. Audit rows carry a student but no campus, so an event with no
    // student (an employee, finance or settings change) cannot be placed in the
    // caller's scope and is left out rather than risk showing another campus's.
    // For employee-scoped queries, we have already asserted caller scope above.
    // Employee timelines asserted the caller's scope on the employee above.
    const studentsInScope =
      !isEmployeeScoped && this.isScopeRestricted(requestingUser as IJwtStaffPayload)
      ? {
          AND: [
            this.scope.whereForStudents(requestingUser as IJwtStaffPayload),
            applyStudentScope(requestingUser as IJwtStaffPayload, {}),
          ],
        }
      : null;
    if (studentsInScope) {
      clauses.push({ students: studentsInScope });
    }
    // TAFSD-573: detail rows loaded under a parent the caller can see. One
    // action (a bulk move, a promotion) can carry rows about other students, so
    // a row naming a student outside the caller's scope is left out; rows that
    // name no student are details of the parent itself and stay.
    const childScope = studentsInScope
      ? { OR: [{ student_id: null }, { students: studentsInScope }] }
      : {};

    const finalWhere = clauses.length === 1 ? clauses[0] : { AND: clauses };

    const limit = Number(query.limit) || 50;
    const offset = Number(query.offset) || 0;

    // Student-scoped: load matching rows, then collapse children under parents before page.
    if (isStudentScoped) {
      const allMatching = await this.prisma.audit_logs.findMany({
        where: finalWhere,
        orderBy: { changed_at: 'desc' },
      });

      const byId = new Map(allMatching.map((r) => [r.id, r]));
      const childIds = new Set(
        allMatching.filter((r) => r.parent_id != null && byId.has(r.parent_id)).map((r) => r.id),
      );
      // Top-level for student: no parent, or parent not in this student result set (orphan child of bulk).
      const topLevel = allMatching.filter((r) => !childIds.has(r.id));
      const total = topLevel.length;
      const page = topLevel.slice(offset, offset + limit);

      // Hydrate children of page parents (from full student match + any siblings by parent_id).
      const parentIds = page.map((p) => p.id);
      const nestedFromMatch = allMatching.filter(
        (r) => r.parent_id != null && parentIds.includes(r.parent_id),
      );
      const extraChildren =
        parentIds.length === 0
          ? []
          : await this.prisma.audit_logs.findMany({
              where: {
                parent_id: { in: parentIds },
                id: { notIn: nestedFromMatch.map((c) => c.id) },
                ...childScope,
              },
              orderBy: { id: 'asc' },
            });
      const children = [...nestedFromMatch, ...extraChildren];
      const childrenByParent = new Map<number, typeof children>();
      for (const child of children) {
        if (child.parent_id == null) continue;
        const list = childrenByParent.get(child.parent_id) ?? [];
        list.push(child);
        childrenByParent.set(child.parent_id, list);
      }

      return this.enrichAndReturn(page, childrenByParent, total);
    }

    // Employee-scoped: load matching rows, collapse children under parents, filter category, paginate.
    if (isEmployeeScoped) {
      const allMatching = await this.prisma.audit_logs.findMany({
        where: finalWhere,
        orderBy: { changed_at: 'desc' },
      });

      const byId = new Map(allMatching.map((r) => [r.id, r]));
      const childIds = new Set(
        allMatching.filter((r) => r.parent_id != null && byId.has(r.parent_id)).map((r) => r.id),
      );
      // Top-level for employee: no parent, or parent not in this employee result set.
      let topLevel = allMatching.filter((r) => !childIds.has(r.id));

      if (query.category) {
        const targetCategory = query.category.trim().toLowerCase();
        topLevel = topLevel.filter(
          (log) => resolveAuditCategory(log).toLowerCase() === targetCategory,
        );
      }

      const total = topLevel.length;
      const page = topLevel.slice(offset, offset + limit);

      // Hydrate children of page parents (from full employee match + any siblings by parent_id).
      const parentIds = page.map((p) => p.id);
      const nestedFromMatch = allMatching.filter(
        (r) => r.parent_id != null && parentIds.includes(r.parent_id),
      );
      const extraChildren =
        parentIds.length === 0
          ? []
          : await this.prisma.audit_logs.findMany({
              where: {
                parent_id: { in: parentIds },
                id: { notIn: nestedFromMatch.map((c) => c.id) },
              },
              orderBy: { id: 'asc' },
            });
      const children = [...nestedFromMatch, ...extraChildren];
      const childrenByParent = new Map<number, typeof children>();
      for (const child of children) {
        if (child.parent_id == null) continue;
        const list = childrenByParent.get(child.parent_id) ?? [];
        list.push(child);
        childrenByParent.set(child.parent_id, list);
      }

      return this.enrichAndReturn(page, childrenByParent, total);
    }

    const [data, total] = await Promise.all([
      this.prisma.audit_logs.findMany({
        where: finalWhere,
        orderBy: { changed_at: 'desc' },
        take: limit,
        skip: offset,
      }),
      this.prisma.audit_logs.count({ where: finalWhere, take: AUDIT_COUNT_CAP + 1 }),
    ]);
    const totalCapped = total > AUDIT_COUNT_CAP;

    const parentIds = data.map((d) => d.id);
    const children =
      parentIds.length === 0
        ? []
        : await this.prisma.audit_logs.findMany({
            where: { parent_id: { in: parentIds }, ...childScope },
            orderBy: { id: 'asc' },
          });

    const childrenByParent = new Map<number, typeof children>();
    for (const child of children) {
      if (child.parent_id == null) continue;
      const list = childrenByParent.get(child.parent_id) ?? [];
      list.push(child);
      childrenByParent.set(child.parent_id, list);
    }

    const result = await this.enrichAndReturn(data, childrenByParent, totalCapped ? AUDIT_COUNT_CAP : total);
    return { ...result, total_capped: totalCapped };
  }

  private collectActors(
    data: Array<{ id: number; changed_by: string }>,
    childrenByParent: Map<number, Array<{ changed_by: string }>>,
  ): string[] {
    const actors = new Set<string>();
    for (const log of data) {
      actors.add(log.changed_by);
      for (const child of childrenByParent.get(log.id) ?? []) {
        actors.add(child.changed_by);
      }
    }
    return [...actors];
  }

  private async buildActorDisplayMap(actors: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();

    for (const actor of actors) {
      const systemLabel = AUDIT_SYSTEM_ACTOR_LABELS[actor];
      if (systemLabel) map.set(actor, systemLabel);
    }

    const unresolved = actors.filter((actor) => !map.has(actor));
    const uuids = unresolved.filter((actor) => AUDIT_ACTOR_UUID_RE.test(actor));
    const usernames = unresolved.filter((actor) => !AUDIT_ACTOR_UUID_RE.test(actor));

    const orClauses: Array<{ id: { in: string[] } } | { username: { in: string[] } }> = [];
    if (uuids.length > 0) orClauses.push({ id: { in: uuids } });
    if (usernames.length > 0) orClauses.push({ username: { in: usernames } });

    const userById = new Map<string, { full_name: string; username: string }>();
    const userByUsername = new Map<string, { full_name: string; username: string }>();

    if (orClauses.length > 0) {
      const users = await this.prisma.users.findMany({
        where: { OR: orClauses },
        select: { id: true, username: true, full_name: true },
      });

      for (const user of users) {
        userById.set(user.id, user);
        userByUsername.set(user.username, user);
      }
    }

    for (const actor of actors) {
      if (!map.has(actor)) {
        map.set(actor, resolveAuditActorDisplay(actor, userById, userByUsername));
      }
    }

    return map;
  }

  private collectEmployeeIds(
    data: Array<{ id: number; entity_type: string; entity_id: string }>,
    childrenByParent: Map<number, Array<{ entity_type: string; entity_id: string }>>,
  ): number[] {
    const ids = new Set<number>();

    const maybeAdd = (log: { entity_type: string; entity_id: string }) => {
      if (!EMPLOYEE_ENTITY_TYPES.has(log.entity_type)) return;
      const id = Number.parseInt(log.entity_id, 10);
      if (Number.isFinite(id)) ids.add(id);
    };

    for (const log of data) {
      maybeAdd(log);
      for (const child of childrenByParent.get(log.id) ?? []) {
        maybeAdd(child);
      }
    }

    return [...ids];
  }

  private async buildEmployeeDisplayMap(
    employeeIds: number[],
  ): Promise<Map<number, { full_name: string | null; employee_code: string | null }>> {
    const map = new Map<number, { full_name: string | null; employee_code: string | null }>();
    if (employeeIds.length === 0) return map;

    const employees = await this.prisma.employee_profiles.findMany({
      where: { id: { in: employeeIds } },
      select: { id: true, full_name: true, employee_code: true },
    });

    for (const employee of employees) {
      map.set(employee.id, {
        full_name: employee.full_name,
        employee_code: employee.employee_code,
      });
    }

    return map;
  }

  private async enrichAndReturn(
    data: Array<{
      id: number;
      entity_type: string;
      entity_id: string;
      action: string;
      field: string | null;
      old_value: string | null;
      new_value: string | null;
      changed_by: string;
      changed_at: Date;
      note: string | null;
      student_id: number | null;
      section: string | null;
      parent_id: number | null;
    }>,
    childrenByParent: Map<number, typeof data>,
    total: number,
  ) {
    const actorDisplayMap = await this.buildActorDisplayMap(this.collectActors(data, childrenByParent));
    const employeeIds = this.collectEmployeeIds(data, childrenByParent);
    const employeeDisplayMap = await this.buildEmployeeDisplayMap(employeeIds);

    const [allClasses, allCampuses, allSections, allHouses] = await Promise.all([
      this.prisma.classes.findMany({
        select: { id: true, description: true },
      }),
      this.prisma.campuses.findMany({
        select: { id: true, campus_name: true },
      }),
      this.prisma.sections.findMany({
        select: { id: true, description: true },
      }),
      this.prisma.houses.findMany({
        select: { id: true, house_name: true, house_color: true },
      }),
    ]);

    const classMap = new Map(allClasses.map((c) => [c.id.toString(), c.description]));
    const campusMap = new Map(allCampuses.map((c) => [c.id.toString(), c.campus_name]));
    const sectionMap = new Map(allSections.map((s) => [s.id.toString(), s.description]));
    const houseMap = new Map(
      allHouses.map((h) => [h.id.toString(), h.house_name || `House #${h.id}`]),
    );

    const enrichHouseCounts = (raw: string): string => {
      try {
        const counts = JSON.parse(raw) as Record<string, number>;
        return Object.entries(counts)
          .map(([id, count]) => `${houseMap.get(id) ?? `House #${id}`}: ${count}`)
          .join(', ');
      } catch {
        return raw;
      }
    };

    const enrichHouseBalancerNote = (note: string | null): string | null => {
      if (!note) return note;

      const sectionMatch = note.match(
        /^Rebalanced (\d+) students for campus=(\d+) class=(\d+) section=(\d+)\. before=(\{.*\}) after=(\{.*\})$/,
      );
      if (sectionMatch) {
        const [, count, campusId, classId, sectionId, beforeRaw, afterRaw] = sectionMatch;
        const campusName = campusMap.get(campusId) ?? `Campus #${campusId}`;
        const className = classMap.get(classId) ?? `Class #${classId}`;
        const sectionName = sectionMap.get(sectionId) ?? `Section #${sectionId}`;
        return `Rebalanced ${count} students · ${campusName} · ${className} · Section ${sectionName}. Before: ${enrichHouseCounts(beforeRaw)}. After: ${enrichHouseCounts(afterRaw)}`;
      }

      const campusMatch = note.match(
        /^Rebalanced (\d+) students across (\d+) class\/section groups at campus=(\d+)(?: class=(\d+))?$/,
      );
      if (campusMatch) {
        const [, count, groups, campusId, classId] = campusMatch;
        const campusName = campusMap.get(campusId) ?? `Campus #${campusId}`;
        const classPart = classId
          ? ` · ${classMap.get(classId) ?? `Class #${classId}`}`
          : ' (all classes)';
        return `Rebalanced ${count} students across ${groups} class/section groups · ${campusName}${classPart}`;
      }

      return note;
    };

    const enrichLog = (log: (typeof data)[number]) => {
      let oldVal = log.old_value;
      let newVal = log.new_value;
      let note = log.note;

      if (log.field === 'class_id' || log.field === 'student.class_id') {
        if (oldVal && classMap.has(oldVal)) {
          oldVal = classMap.get(oldVal) ?? null;
        }
        if (newVal && classMap.has(newVal)) {
          newVal = classMap.get(newVal) ?? null;
        }
      } else if (log.field === 'campus_id' || log.field === 'student.campus_id') {
        if (oldVal && campusMap.has(oldVal)) {
          oldVal = campusMap.get(oldVal) ?? null;
        }
        if (newVal && campusMap.has(newVal)) {
          newVal = campusMap.get(newVal) ?? null;
        }
      }

      if (
        log.entity_type === 'HOUSE' &&
        (log.action === 'REBALANCED' || log.action === 'CAMPUS_REBALANCED')
      ) {
        note = enrichHouseBalancerNote(note);
      }

      let employee_id: number | null = null;
      let employee_name: string | null = null;
      let employee_code: string | null = null;

      if (EMPLOYEE_ENTITY_TYPES.has(log.entity_type)) {
        const parsedId = Number.parseInt(log.entity_id, 10);
        if (Number.isFinite(parsedId)) {
          employee_id = parsedId;
          const employee = employeeDisplayMap.get(parsedId);
          if (employee) {
            employee_name = employee.full_name?.trim() || null;
            employee_code = employee.employee_code?.trim() || null;
          }
        }
      }

      return {
        ...log,
        old_value: oldVal,
        new_value: newVal,
        note,
        changed_by_display: actorDisplayMap.get(log.changed_by) ?? log.changed_by,
        employee_id,
        employee_name,
        employee_code,
        category: resolveAuditCategory(log),
      };
    };

    const enrichedData = data.map((log) => {
      const enriched = enrichLog(log);
      const kids = (childrenByParent.get(log.id) ?? []).map(enrichLog);
      return {
        ...enriched,
        children: kids,
        child_count: kids.length,
      };
    });

    return { data: enrichedData, total };
  }
}
