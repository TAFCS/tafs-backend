import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { EmployeeStatus, ScopeDimension, StaffRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { IJwtStaffPayload } from '../../modules/auth/interfaces/jwt-payload.interface';
import { readUntilMigrated } from '../../utils/pending-migration.util';
import { HierarchyService } from '../hierarchy/hierarchy.service';
import {
  effectiveScopeOf,
  findSubordinates,
  isFullyUnrestricted,
  NO_MATCH_ID,
  SCOPE_DIMENSION_LABEL,
  SCOPE_FIELD_BY_DIMENSION,
  scopeAllows,
  scopeFromEntries,
  whereForEmployees,
  whereForStudents,
  whereForVouchers,
  type ScopeDimensionField,
  type UserScope,
} from './scope.types';

export const ENFORCE_REPORTING_HIERARCHY_KEY = 'enforce_reporting_hierarchy';

/**
 * The single place scope is resolved and enforced.
 *
 * Before this existed, `private assertCampusAccess(user, campusId)` was
 * copy-pasted into 12 services, each re-implementing the same single-campus
 * check, and segments/sections were never enforced anywhere. Inject this
 * instead of writing another copy.
 */
@Injectable()
export class ScopeService {
  private readonly logger = new Logger(ScopeService.name);
  private warnedPendingMigration = false;
  private readonly hierarchy: HierarchyService;

  constructor(
    private readonly prisma: PrismaService,
    hierarchy?: HierarchyService,
  ) {
    this.hierarchy = hierarchy ?? new HierarchyService(this.prisma);
  }

  /**
   * Reads a user's scope from the database. Called on every login and token
   * refresh, so it must not throw when user_scope_entries has not been
   * migrated onto the shared DB yet (CLAUDE.md rule 11) -- an unmigrated
   * deploy would otherwise break every login for a feature nobody is using.
   * Falling back to EMPTY_SCOPE means unrestricted, which is the behaviour
   * those sessions already had.
   */
  async resolve(userId: string): Promise<UserScope> {
    const entries = await readUntilMigrated(
      () =>
        this.prisma.user_scope_entries.findMany({
          where: { user_id: userId },
          select: { dimension: true, ref_id: true },
        }),
      [] as { dimension: ScopeDimension; ref_id: number }[],
      () => {
        if (this.warnedPendingMigration) return;
        this.warnedPendingMigration = true;
        this.logger.warn(
          'user_scope_entries is not migrated yet - every user resolves as unrestricted. ' +
            'Run `prisma migrate deploy` to activate scope enforcement.',
        );
      },
    );
    return scopeFromEntries(entries);
  }

  /**
   * The scope a session is actually held to: `resolve()` with SEGMENT folded
   * into CLASS. Use for issuing tokens and checking requests; use `resolve()`
   * wherever the raw entries are shown or edited (the access admin panel), or
   * the derived classes would be saved back as explicit class scope.
   *
   * Segment scope means "students in classes of these segments", but most
   * checks are written against class alone (assertClass, classIdsFor, a
   * class_id filter) and silently skipped segment — a segment-scoped user
   * reached every class. Narrowing `classes` to the segments' classes makes
   * every class-based check enforce segment without each one remembering to.
   */
  private effectiveScopeCache = new Map<string, { scope: UserScope; expires: number }>();
  private effectiveScopeInFlight = new Map<string, Promise<UserScope>>();

  /**
   * The scope a session is actually held to: `resolve()` with SEGMENT folded
   * into CLASS. Use for issuing tokens and checking requests; use `resolve()`
   * wherever the raw entries are shown or edited (the access admin panel), or
   * the derived classes would be saved back as explicit class scope.
   *
   * Segment scope means "students in classes of these segments", but most
   * checks are written against class alone (assertClass, classIdsFor, a
   * class_id filter) and silently skipped segment — a segment-scoped user
   * reached every class. Narrowing `classes` to the segments' classes makes
   * every class-based check enforce segment without each one remembering to.
   *
   * A short-lived (30s) in-memory cache absorbs concurrent request bursts
   * on page loads without repeatedly hammering Postgres.
   */
  private enforceHierarchyCache: { value: boolean; expires: number } | null = null;

  async isHierarchyEnforced(): Promise<boolean> {
    const mode = await this.hierarchy.mode('attendance');
    return mode === 'enforce';
  }

  async setHierarchyEnforced(enforced: boolean, updatedBy?: string): Promise<boolean> {
    await this.hierarchy.setMode('attendance', enforced ? 'enforce' : 'off', updatedBy);
    this.invalidateScopeCache();
    return enforced;
  }

  /**
   * Enriches scope with subordinate employee IDs if reporting hierarchy is enforced.
   * If not enforced, returns scope unchanged.
   */
  async withReportingHierarchy(userId: string, scope: UserScope): Promise<UserScope> {
    const enforced = await this.isHierarchyEnforced();
    if (!enforced) return scope;

    const subs = await this.hierarchy.below(userId);
    return {
      ...scope,
      subordinates: subs.length > 0 ? subs : [NO_MATCH_ID],
    };
  }

  async resolveEffective(userId: string): Promise<UserScope> {
    const cached = this.effectiveScopeCache.get(userId);
    if (cached && cached.expires > Date.now()) {
      return cached.scope;
    }
    // Concurrent requests on a cache miss share one resolution (TAFSD-326).
    const pending = this.effectiveScopeInFlight.get(userId);
    if (pending) return pending;
    // Declared first: the loader compares itself against the in-flight entry.
    let load!: Promise<UserScope>;
    load = (async () => {
      let resolved = await this.withCategoryDepartments(
        await this.withSegmentClasses(await this.resolve(userId)),
      );
      resolved = await this.withReportingHierarchy(userId, resolved);
      // Invalidated while loading: answer this request, but don't cache what may be stale.
      if (this.effectiveScopeInFlight.get(userId) === load) {
        this.effectiveScopeCache.set(userId, { scope: resolved, expires: Date.now() + 30_000 });
      }
      return resolved;
    })().finally(() => {
      if (this.effectiveScopeInFlight.get(userId) === load) this.effectiveScopeInFlight.delete(userId);
    });
    this.effectiveScopeInFlight.set(userId, load);
    return load;
  }

  invalidateScopeCache(userId?: string) {
    this.hierarchy.invalidateCache();
    this.enforceHierarchyCache = null;
    if (userId) {
      this.effectiveScopeCache.delete(userId);
      this.effectiveScopeInFlight.delete(userId);
    } else {
      this.effectiveScopeCache.clear();
      this.effectiveScopeInFlight.clear();
    }
  }

  /**
   * Staff-category scope also means "in those categories' departments".
   * Department and category AND together on the employee row, so with
   * Departments on All a category-only scope matched on `staff_category_id`
   * alone -- and an employee whose `department_id` disagrees with their
   * category's department (rows from before categories were tied to
   * departments, TAFSD-276) leaked into the view. Narrowing `departments` to
   * the categories' parents closes that for every employee check at once.
   */
  async withCategoryDepartments(scope: UserScope): Promise<UserScope> {
    if (scope.staffCategories.length === 0) return scope;
    const rows = await this.prisma.staff_categories.findMany({
      where: { id: { in: scope.staffCategories } },
      select: { department_id: true },
    });
    const parents = new Set(rows.map((r) => r.department_id));
    // Dimensions AND together, so an explicit department scope is intersected.
    const departments = scope.departments.length > 0
      ? scope.departments.filter((id) => parents.has(id))
      : [...parents];
    // Never [] here — that would read as unrestricted.
    return { ...scope, departments: departments.length > 0 ? departments : [NO_MATCH_ID] };
  }

  async withSegmentClasses(scope: UserScope): Promise<UserScope> {
    if (scope.segments.length === 0) return scope;
    const rows = await this.prisma.classes.findMany({
      where: { segment_id: { in: scope.segments } },
      select: { id: true },
    });
    const inSegments = new Set(rows.map((r) => r.id));
    // Dimensions AND together, so an explicit class scope is intersected.
    const classes = scope.classes.length > 0
      ? scope.classes.filter((id) => inSegments.has(id))
      : [...inSegments];
    // Never [] here — that would read as unrestricted.
    return { ...scope, classes: classes.length > 0 ? classes : [NO_MATCH_ID] };
  }

  async setScope(userId: string, scope: Partial<UserScope>): Promise<UserScope> {
    const rows: { user_id: string; dimension: ScopeDimension; ref_id: number }[] = [];
    for (const [dimension, field] of Object.entries(SCOPE_FIELD_BY_DIMENSION) as [
      ScopeDimension,
      ScopeDimensionField,
    ][]) {
      for (const ref_id of new Set(scope[field] ?? [])) {
        rows.push({ user_id: userId, dimension, ref_id });
      }
    }

    await readUntilMigrated(
      () =>
        this.prisma.$transaction(async (tx) => {
          await tx.user_scope_entries.deleteMany({ where: { user_id: userId } });
          if (rows.length > 0) {
            await tx.user_scope_entries.createMany({ data: rows, skipDuplicates: true });
          }
        }),
      undefined,
    );

    this.invalidateScopeCache(userId);
    return this.resolve(userId);
  }

  /** The scope the session is held to — see effectiveScopeOf. */
  scopeOf(user: Pick<IJwtStaffPayload, 'role'> & Partial<Pick<IJwtStaffPayload, 'campusId' | 'allowedClassIds'>> & { scope?: UserScope }): UserScope {
    return effectiveScopeOf(user);
  }

  /**
   * Campus ids a list/aggregate query should cover. An explicit request is
   * asserted id by id and returned as-is; otherwise the caller's campus scope,
   * or `undefined` for "every campus" when campus is unrestricted.
   */
  campusIdsFor(
    user: Parameters<ScopeService['assertDimension']>[0],
    requested?: number | number[] | null,
  ): number[] | undefined {
    const ids = requested == null ? [] : Array.isArray(requested) ? requested : [requested];
    if (ids.length > 0) {
      for (const id of ids) this.assertCampus(user, id);
      return ids;
    }
    const campuses = this.scopeOf(user).campuses;
    return campuses.length > 0 ? [...campuses] : undefined;
  }

  /** The campus to assume when a request names none: the caller's only scoped
   * campus, else undefined (the caller must pick). Never the home campus. */
  defaultCampusId(user: Parameters<ScopeService['assertDimension']>[0]): number | undefined {
    const campuses = this.scopeOf(user).campuses;
    return campuses.length === 1 ? campuses[0] : undefined;
  }

  /** Class ids the caller is restricted to, or `undefined` when unrestricted. */
  classIdsFor(user: Parameters<ScopeService['assertDimension']>[0]): number[] | undefined {
    const classes = this.scopeOf(user).classes;
    return classes.length > 0 ? [...classes] : undefined;
  }

  /** SUPER_ADMIN is never scoped. */
  isExempt(user: Pick<IJwtStaffPayload, 'role'>): boolean {
    return user.role === StaffRole.SUPER_ADMIN;
  }

  // ─── Assertions ────────────────────────────────────────────────────────────

  private assertDimension(
    user: Pick<IJwtStaffPayload, 'role'> & Partial<Pick<IJwtStaffPayload, 'campusId' | 'allowedClassIds'>> & { scope?: UserScope },
    dimension: ScopeDimension,
    id: number | null | undefined,
  ) {
    if (this.isExempt(user)) return;
    const field = SCOPE_FIELD_BY_DIMENSION[dimension];
    if (scopeAllows(this.scopeOf(user), field, id)) return;
    throw new ForbiddenException(
      `Outside your assigned ${SCOPE_DIMENSION_LABEL[dimension]} scope.`,
    );
  }

  assertCampus(user: Parameters<ScopeService['assertDimension']>[0], id: number | null | undefined) {
    this.assertDimension(user, ScopeDimension.CAMPUS, id);
  }

  assertSegment(user: Parameters<ScopeService['assertDimension']>[0], id: number | null | undefined) {
    this.assertDimension(user, ScopeDimension.SEGMENT, id);
  }

  assertClass(user: Parameters<ScopeService['assertDimension']>[0], id: number | null | undefined) {
    this.assertDimension(user, ScopeDimension.CLASS, id);
  }

  assertSection(user: Parameters<ScopeService['assertDimension']>[0], id: number | null | undefined) {
    this.assertDimension(user, ScopeDimension.SECTION, id);
  }

  assertDepartment(user: Parameters<ScopeService['assertDimension']>[0], id: number | null | undefined) {
    this.assertDimension(user, ScopeDimension.DEPARTMENT, id);
  }

  assertStaffCategory(user: Parameters<ScopeService['assertDimension']>[0], id: number | null | undefined) {
    this.assertDimension(user, ScopeDimension.STAFF_CATEGORY, id);
  }

  assertHierarchy(
    user: Parameters<ScopeService['assertDimension']>[0],
    employeeId?: number | null,
  ) {
    if (this.isExempt(user)) return;
    const scope = this.scopeOf(user);
    if (!scope.subordinates) return;
    const id = employeeId != null ? Number(employeeId) : null;
    if (id == null || !scope.subordinates.includes(id)) {
      throw new ForbiddenException(
        'Outside your reporting hierarchy. You can only act on staff who report to you.',
      );
    }
  }

  /**
   * Asserts every dimension an employee record carries, including reporting hierarchy
   * when active. Use on any `:id` route in the employee directory before acting on the record.
   */
  assertEmployee(
    user: Parameters<ScopeService['assertDimension']>[0],
    employee: {
      id?: number | null;
      campus_id?: number | null;
      segment_id?: number | null;
      department_id?: number | null;
      staff_category_id?: number | null;
    },
  ) {
    if (this.isExempt(user)) return;
    this.assertCampus(user, employee.campus_id);
    this.assertSegment(user, employee.segment_id);
    this.assertDepartment(user, employee.department_id);
    this.assertStaffCategory(user, employee.staff_category_id);
    this.assertHierarchy(user, employee.id);
  }

  /** Non-throwing counterpart, for turning a 403 into a 404 on lookups. */
  canSeeEmployee(
    user: Parameters<ScopeService['assertDimension']>[0],
    employee: {
      id?: number | null;
      campus_id?: number | null;
      segment_id?: number | null;
      department_id?: number | null;
      staff_category_id?: number | null;
    },
  ): boolean {
    try {
      this.assertEmployee(user, employee);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Asserts every dimension a student record carries. Use on any `:id` /
   * `:cc` route that acts on one student.
   *
   * SEGMENT rides on the student's class, so pass `segment_id` from
   * `classes.segment_id` when the caller has it -- omitting it on a
   * segment-scoped user would let the record through.
   */
  assertStudent(
    user: Parameters<ScopeService['assertDimension']>[0],
    student: {
      campus_id?: number | null;
      class_id?: number | null;
      section_id?: number | null;
      segment_id?: number | null;
    },
  ) {
    if (this.isExempt(user)) return;
    this.assertCampus(user, student.campus_id);
    this.assertClass(user, student.class_id);
    this.assertSection(user, student.section_id);
    this.assertSegment(user, student.segment_id);
  }

  /**
   * True when nothing narrows the caller: SUPER_ADMIN, or no universal scope on
   * any dimension and no legacy campus / class field on an older token. For
   * routes that reach every campus at once and cannot be cut down per row.
   */
  isUnrestricted(user: Parameters<ScopeService['assertDimension']>[0]): boolean {
    if (this.isExempt(user)) return true;
    return isFullyUnrestricted(this.scopeOf(user));
  }

  /** Non-throwing counterpart, for turning a 403 into a 404 on lookups. */
  canSeeStudent(
    user: Parameters<ScopeService['assertDimension']>[0],
    student: {
      campus_id?: number | null;
      class_id?: number | null;
      section_id?: number | null;
      segment_id?: number | null;
    },
  ): boolean {
    try {
      this.assertStudent(user, student);
      return true;
    } catch {
      return false;
    }
  }

  // ─── Query fragments ───────────────────────────────────────────────────────

  whereForEmployees(user: Parameters<ScopeService['assertDimension']>[0]) {
    if (this.isExempt(user)) return {};
    return whereForEmployees(this.scopeOf(user));
  }

  whereForStudents(user: Parameters<ScopeService['assertDimension']>[0]) {
    if (this.isExempt(user)) return {};
    return whereForStudents(this.scopeOf(user));
  }

  whereForVouchers(user: Parameters<ScopeService['assertDimension']>[0]) {
    if (this.isExempt(user)) return {};
    return whereForVouchers(this.scopeOf(user));
  }
}
