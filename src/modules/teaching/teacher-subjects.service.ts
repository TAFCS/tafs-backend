import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EmployeeStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { assertMayChangeRecordOf } from '../../common/auth/super-admin';
import { ScopeService } from '../../common/scope/scope.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { loadAssignmentSubjectOptions } from '../hr/employees/class-section-assignments.util';
import { employeeCodePatternsFromDigits } from '../hr/employees/employee-code.util';
import { EmployeeProgressionService } from '../hr/employees/employee-progression.service';
import {
  buildCells,
  buildGroupCells,
  planAdd,
  planCopy,
  planRemove,
  type ExistingLink,
  type MatrixLink,
} from './teacher-subjects.logic';

export type CellOp = {
  op: 'ADD' | 'REMOVE';
  employeeId: number;
  campusId: number;
  classId: number;
  sectionId: number;
  subjectId: number;
};

type Names = {
  className: string;
  campus: Map<number, string>;
  section: Map<number, string>;
  subject: Map<number, string>;
  employee: Map<number, string>;
};

const by = (u: IJwtStaffPayload) => u?.username || String(u?.sub ?? 'system');
const pairKey = (campusId: number, sectionId: number) =>
  `${campusId}:${sectionId}`;
const CHANGE_TYPE = 'CLASS_REASSIGNED';
const NOTE = 'Teacher subjects screen';

/**
 * TAFSD-782: the Teacher subjects screen. One class at a time: its sections
 * down the side, its top-level subjects across the top, and who teaches each.
 * Writes go to the same employee_class_section_assignments /
 * employee_class_section_subjects rows the employee form edits, under the
 * rules in `teacher-subjects.logic.ts`, with the progression snapshot and the
 * employee's audit log kept as the employee form keeps them.
 */
@Injectable()
export class TeacherSubjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly auditLogs: AuditLogsService,
    private readonly progression: EmployeeProgressionService,
  ) {}

  // ------------------------------------------------------------------ read

  /**
   * The class's sections (where it runs, in the caller's scope; filtered to
   * `campusIds` when given) × its top-level subjects for the year (TAFSD-787:
   * and the parts with their own catalogue subject, `part_of` set), and each
   * cell's active teachers. A section where active teachers are linked but the
   * class does not run there (no active campus_sections row) is listed too,
   * marked `offered: false`, so stray links can be seen and taken out.
   */
  async classMatrix(
    q: { year?: string; classId: number; campusIds?: number[] },
    user: IJwtStaffPayload,
  ) {
    this.scope.assertClass(user, q.classId);
    const klass = await this.prisma.classes.findUnique({
      where: { id: q.classId },
      select: { id: true, description: true, class_code: true },
    });
    if (!klass) throw new NotFoundException('Class not found');
    const requested = q.campusIds?.length ? q.campusIds : undefined;
    const campusIds = this.scope.campusIdsFor(user, requested);
    const scopedSections = this.scope.isExempt(user)
      ? []
      : this.scope.scopeOf(user).sections;
    const inScopeSection = (id: number) =>
      !scopedSections.length || scopedSections.includes(id);
    // The campus filter's options: every campus the class runs at in scope.
    const scopeCampuses = this.scope.campusIdsFor(user);

    const [options, offered, links] = await Promise.all([
      loadAssignmentSubjectOptions(this.prisma, [q.classId], q.year),
      this.prisma.campus_sections.findMany({
        where: {
          class_id: q.classId,
          is_active: true,
          ...(scopeCampuses ? { campus_id: { in: scopeCampuses } } : {}),
        },
        select: {
          campus_id: true,
          section_id: true,
          campuses: { select: { campus_name: true } },
          sections: { select: { description: true } },
        },
      }),
      this.prisma.employee_class_section_assignments.findMany({
        where: {
          class_id: q.classId,
          ...(campusIds ? { campus_id: { in: campusIds } } : {}),
          employee_profiles: { employment_status: EmployeeStatus.ACTIVE },
        },
        select: {
          employee_id: true,
          campus_id: true,
          section_id: true,
          campuses: { select: { campus_name: true } },
          sections: { select: { description: true } },
          employee_profiles: {
            select: { full_name: true, employee_code: true },
          },
          subjects: { select: { subject_id: true } },
        },
      }),
    ]);

    const campuses = new Map<number, string>();
    for (const o of offered) campuses.set(o.campus_id, o.campuses.campus_name);

    type Row = {
      campus_id: number;
      campus: string;
      section_id: number;
      section: string;
      offered: boolean;
    };
    const rows = new Map<string, Row>();
    for (const o of offered) {
      if (campusIds && !campusIds.includes(o.campus_id)) continue;
      if (!inScopeSection(o.section_id)) continue;
      rows.set(pairKey(o.campus_id, o.section_id), {
        campus_id: o.campus_id,
        campus: o.campuses.campus_name,
        section_id: o.section_id,
        section: o.sections.description,
        offered: true,
      });
    }
    for (const l of links) {
      const key = pairKey(l.campus_id, l.section_id);
      if (rows.has(key) || !inScopeSection(l.section_id)) continue;
      rows.set(key, {
        campus_id: l.campus_id,
        campus: l.campuses.campus_name,
        section_id: l.section_id,
        section: l.sections.description,
        offered: false,
      });
    }
    const sections = [...rows.values()].sort(
      (a, b) =>
        a.campus.localeCompare(b.campus) ||
        a.campus_id - b.campus_id ||
        Number(b.offered) - Number(a.offered) ||
        a.section.localeCompare(b.section, undefined, { numeric: true }),
    );

    const classOptions = options.classes[0];
    const subjects = classOptions.subjects.map((s) => ({
      subject_id: s.id,
      label: s.name,
      code: s.code,
      /** TAFSD-787: the subject this is a part of; null for a subject. */
      part_of: s.part_of,
    }));
    const matrixLinks: MatrixLink[] = links.map((l) => ({
      employeeId: l.employee_id,
      name: l.employee_profiles.full_name ?? `#${l.employee_id}`,
      campusId: l.campus_id,
      sectionId: l.section_id,
      subjectIds: l.subjects.map((s) => s.subject_id),
    }));
    const rowKeys = sections.map((s) => ({
      campusId: s.campus_id,
      sectionId: s.section_id,
    }));
    const cells = buildCells(
      matrixLinks,
      rowKeys,
      subjects.map((s) => s.subject_id),
    );

    // TAFSD-784: teaching-group teachers, shown read-only in the sections
    // where their students sit. Only students still enrolled in this class.
    const teachingGroups = await this.prisma.teaching_groups.findMany({
      where: {
        class_id: q.classId,
        academic_year: options.academic_year,
        is_active: true,
        ...(campusIds ? { campus_id: { in: campusIds } } : {}),
      },
      select: {
        id: true,
        campus_id: true,
        subject_id: true,
        employee_id: true,
        label: true,
        paper_node_id: true,
        paper_node: {
          select: { paper_name: true, subjects: { select: { name: true } } },
        },
        employee_profiles: { select: { full_name: true } },
        student_subject_enrollments: {
          where: {
            academic_year: options.academic_year,
            students: { class_id: q.classId, status: 'ENROLLED' },
          },
          select: { students: { select: { section_id: true } } },
        },
      },
    });
    const groups = buildGroupCells(
      teachingGroups.map((g) => ({
        id: g.id,
        campusId: g.campus_id,
        subjectId: g.subject_id,
        employeeId: g.employee_id,
        name: g.employee_profiles.full_name ?? `#${g.employee_id}`,
        label: g.label,
        paperNodeId: g.paper_node_id,
        part: g.paper_node
          ? (g.paper_node.paper_name ?? g.paper_node.subjects?.name ?? null)
          : null,
        studentSections: g.student_subject_enrollments.map(
          (e) => e.students.section_id,
        ),
      })),
      rowKeys,
      subjects.map((s) => s.subject_id),
    );

    return {
      academic_year: options.academic_year,
      class: klass,
      source: classOptions.source,
      campuses: [...campuses.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      sections,
      subjects,
      cells,
      groups,
    };
  }

  /**
   * The "+" picker: active staff matching `q` (name or code), in the caller's
   * scope, `campusId`'s own staff first. An empty `q` returns []. At most 15.
   */
  async searchTeachers(
    q: { q?: string; campusId?: number },
    user: IJwtStaffPayload,
  ) {
    const term = (q.q ?? '').trim();
    if (!term) return [];
    const or: Prisma.employee_profilesWhereInput[] = [
      { full_name: { contains: term, mode: 'insensitive' } },
      { employee_code: { contains: term, mode: 'insensitive' } },
      ...employeeCodePatternsFromDigits(term).map((p) => ({
        employee_code: { contains: p, mode: 'insensitive' as const },
      })),
    ];
    const base: Prisma.employee_profilesWhereInput = {
      AND: [
        this.scope.whereForEmployees(user),
        { employment_status: EmployeeStatus.ACTIVE },
        { OR: or },
      ],
    };
    const select = {
      id: true,
      full_name: true,
      employee_code: true,
      campus_id: true,
      campuses: { select: { campus_name: true } },
    } as const;
    const LIMIT = 15;
    const home = q.campusId
      ? await this.prisma.employee_profiles.findMany({
          where: { AND: [base, { campus_id: q.campusId }] },
          select,
          orderBy: { full_name: 'asc' },
          take: LIMIT,
        })
      : [];
    const others =
      home.length < LIMIT
        ? await this.prisma.employee_profiles.findMany({
            where: {
              AND: [
                base,
                ...(home.length
                  ? [{ id: { notIn: home.map((h) => h.id) } }]
                  : []),
              ],
            },
            select,
            orderBy: { full_name: 'asc' },
            take: LIMIT - home.length,
          })
        : [];
    return [...home, ...others].map((e) => ({
      id: e.id,
      full_name: e.full_name,
      employee_code: e.employee_code,
      campus_id: e.campus_id,
      campus: e.campuses?.campus_name ?? null,
    }));
  }

  // ----------------------------------------------------------------- write

  async add(
    dto: {
      employee_id: number;
      campus_id: number;
      class_id: number;
      section_id: number;
      subject_id: number;
      year?: string;
    },
    user: IJwtStaffPayload,
  ) {
    return this.run(
      [
        {
          op: 'ADD',
          employeeId: dto.employee_id,
          campusId: dto.campus_id,
          classId: dto.class_id,
          sectionId: dto.section_id,
          subjectId: dto.subject_id,
        },
      ],
      dto.year,
      user,
    );
  }

  async remove(
    dto: {
      employee_id: number;
      campus_id: number;
      class_id: number;
      section_id: number;
      subject_id: number;
      year?: string;
    },
    user: IJwtStaffPayload,
  ) {
    return this.run(
      [
        {
          op: 'REMOVE',
          employeeId: dto.employee_id,
          campusId: dto.campus_id,
          classId: dto.class_id,
          sectionId: dto.section_id,
          subjectId: dto.subject_id,
        },
      ],
      dto.year,
      user,
    );
  }

  /**
   * "Same for all sections": in each `to` section the subject's specific
   * (active) teachers become the `from` section's. "All subjects" teachers
   * are not touched, on either side.
   */
  async copy(
    dto: {
      class_id: number;
      subject_id: number;
      from: { campus_id: number; section_id: number };
      to: { campus_id: number; section_id: number }[];
      year?: string;
    },
    user: IJwtStaffPayload,
  ) {
    this.scope.assertClass(user, dto.class_id);
    this.scope.assertCampus(user, dto.from.campus_id);
    this.scope.assertSection(user, dto.from.section_id);
    const fromKey = pairKey(dto.from.campus_id, dto.from.section_id);
    const targets = [
      ...new Map(
        dto.to
          .filter((t) => pairKey(t.campus_id, t.section_id) !== fromKey)
          .map((t) => [pairKey(t.campus_id, t.section_id), t]),
      ).values(),
    ];
    if (!targets.length) return { changes: [], skipped: [] };

    const pairs = [dto.from, ...targets];
    const links = await this.prisma.employee_class_section_assignments.findMany(
      {
        where: {
          class_id: dto.class_id,
          OR: pairs.map((p) => ({
            campus_id: p.campus_id,
            section_id: p.section_id,
          })),
          employee_profiles: { employment_status: EmployeeStatus.ACTIVE },
          subjects: { some: { subject_id: dto.subject_id } },
        },
        select: { employee_id: true, campus_id: true, section_id: true },
      },
    );
    const teachersAt = (p: { campus_id: number; section_id: number }) =>
      links
        .filter(
          (l) => l.campus_id === p.campus_id && l.section_id === p.section_id,
        )
        .map((l) => l.employee_id);

    const source = teachersAt(dto.from);
    const ops: CellOp[] = [];
    for (const t of targets) {
      const plan = planCopy(source, teachersAt(t));
      const cell = {
        campusId: t.campus_id,
        classId: dto.class_id,
        sectionId: t.section_id,
        subjectId: dto.subject_id,
      };
      for (const employeeId of plan.remove)
        ops.push({ op: 'REMOVE', employeeId, ...cell });
      for (const employeeId of plan.add)
        ops.push({ op: 'ADD', employeeId, ...cell });
    }
    if (!ops.length) return { changes: [], skipped: [] };
    return this.run(ops, dto.year, user);
  }

  /**
   * Check every op up front (scope, the section exists for adds, the subject
   * is one of the class's, the teacher is active and reachable), then apply
   * them all in one transaction, each link locked while it is read and
   * written, and record each changed teacher's progression snapshot there.
   * Audit after commit.
   */
  private async run(
    ops: CellOp[],
    year: string | undefined,
    user: IJwtStaffPayload,
  ) {
    const names = await this.validate(ops, year, user);
    const changedBy = by(user);

    type Change = {
      employee_id: number;
      op: CellOp['op'];
      campus_id: number;
      section_id: number;
      subject_id: number;
      effect: string;
    };
    const changes: Change[] = [];
    const skipped: { employee_id: number; op: CellOp['op']; reason: string }[] =
      [];

    try {
      await this.prisma.$transaction(async (tx) => {
        const touched = new Set<number>();
        for (const op of ops) {
          const link = await this.lockLink(tx, op);
          if (op.op === 'ADD') {
            const plan = planAdd(link, op.subjectId);
            if (plan.kind === 'NOTHING') {
              skipped.push({
                employee_id: op.employeeId,
                op: op.op,
                reason: plan.reason,
              });
              continue;
            }
            if (plan.kind === 'CREATE_LINK') {
              await tx.employee_class_section_assignments.create({
                data: {
                  employee_id: op.employeeId,
                  campus_id: op.campusId,
                  class_id: op.classId,
                  section_id: op.sectionId,
                  subjects: { create: [{ subject_id: op.subjectId }] },
                },
              });
            } else {
              await tx.employee_class_section_subjects.create({
                data: {
                  assignment_id: plan.assignmentId,
                  subject_id: op.subjectId,
                },
              });
            }
            changes.push({
              employee_id: op.employeeId,
              op: op.op,
              campus_id: op.campusId,
              section_id: op.sectionId,
              subject_id: op.subjectId,
              effect: plan.kind,
            });
          } else {
            const plan = planRemove(link, op.subjectId);
            if (plan.kind === 'REFUSE_ALL_SUBJECTS') {
              throw new BadRequestException(
                `${names.employee.get(op.employeeId) ?? 'This teacher'} teaches All subjects in ${this.place(names, op)}. Change it in the employee form.`,
              );
            }
            if (plan.kind === 'NOTHING') {
              skipped.push({
                employee_id: op.employeeId,
                op: op.op,
                reason: plan.reason,
              });
              continue;
            }
            if (plan.kind === 'DELETE_LINK') {
              // The last subject: the link goes too, or it would read as "All subjects".
              await tx.employee_class_section_assignments.delete({
                where: { id: plan.assignmentId },
              });
            } else {
              await tx.employee_class_section_subjects.deleteMany({
                where: {
                  assignment_id: plan.assignmentId,
                  subject_id: op.subjectId,
                },
              });
            }
            changes.push({
              employee_id: op.employeeId,
              op: op.op,
              campus_id: op.campusId,
              section_id: op.sectionId,
              subject_id: op.subjectId,
              effect: plan.kind,
            });
          }
          touched.add(op.employeeId);
        }
        for (const employeeId of touched) {
          await this.progression.recordCurrentState(tx, employeeId, {
            changeType: CHANGE_TYPE,
            changedBy,
            notes: NOTE,
          });
        }
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'Someone else changed these teachers at the same time. Reload and try again.',
        );
      }
      throw err;
    }

    const byEmployee = new Map<number, Change[]>();
    for (const c of changes)
      byEmployee.set(c.employee_id, [
        ...(byEmployee.get(c.employee_id) ?? []),
        c,
      ]);
    for (const [employeeId, list] of byEmployee) {
      const parts = list.map((c) => {
        const where = this.place(names, {
          campusId: c.campus_id,
          sectionId: c.section_id,
        });
        const subject =
          names.subject.get(c.subject_id) ?? `subject #${c.subject_id}`;
        return c.op === 'ADD'
          ? `added ${subject} in ${where}`
          : `removed ${subject} in ${where}${c.effect === 'DELETE_LINK' ? ' (no subjects left: unlinked from the section)' : ''}`;
      });
      await this.auditLogs.log({
        entity_type: 'EMPLOYEE',
        entity_id: String(employeeId),
        action: 'UPDATED',
        section: 'hr',
        field: 'Teacher subjects',
        note: `${names.employee.get(employeeId) ?? `#${employeeId}`} — Teacher subjects: ${parts.join(' | ')}`.slice(
          0,
          2000,
        ),
        changed_by: changedBy,
      });
    }

    return { changes, skipped };
  }

  private place(names: Names, p: { campusId: number; sectionId: number }) {
    return `${names.className}-${names.section.get(p.sectionId) ?? p.sectionId} (${names.campus.get(p.campusId) ?? `campus #${p.campusId}`})`;
  }

  /** The teacher's link at the op's (campus, class, section), locked FOR UPDATE, with its subjects. */
  private async lockLink(
    tx: Prisma.TransactionClient,
    op: CellOp,
  ): Promise<ExistingLink> {
    const locked = await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM employee_class_section_assignments
      WHERE employee_id = ${op.employeeId} AND campus_id = ${op.campusId}
        AND class_id = ${op.classId} AND section_id = ${op.sectionId}
      FOR UPDATE`;
    if (!locked.length) return null;
    const id = Number(locked[0].id);
    const subjects = await tx.employee_class_section_subjects.findMany({
      where: { assignment_id: id },
      select: { subject_id: true },
    });
    return { id, subjectIds: subjects.map((s) => s.subject_id) };
  }

  private async validate(
    ops: CellOp[],
    year: string | undefined,
    user: IJwtStaffPayload,
  ): Promise<Names> {
    const classIds = [...new Set(ops.map((o) => o.classId))];
    if (classIds.length !== 1)
      throw new BadRequestException('One class at a time.');
    const classId = classIds[0];
    this.scope.assertClass(user, classId);
    for (const o of ops) {
      this.scope.assertCampus(user, o.campusId);
      this.scope.assertSection(user, o.sectionId);
    }

    const employeeIds = [...new Set(ops.map((o) => o.employeeId))];
    const subjectIds = [...new Set(ops.map((o) => o.subjectId))];
    const pairs = [
      ...new Map(
        ops.map((o) => [pairKey(o.campusId, o.sectionId), o]),
      ).values(),
    ];
    const [klass, offered, sections, campuses, employees, subjects, options] =
      await Promise.all([
        this.prisma.classes.findUnique({
          where: { id: classId },
          select: { description: true },
        }),
        this.prisma.campus_sections.findMany({
          where: {
            class_id: classId,
            is_active: true,
            OR: pairs.map((p) => ({
              campus_id: p.campusId,
              section_id: p.sectionId,
            })),
          },
          select: { campus_id: true, section_id: true },
        }),
        this.prisma.sections.findMany({
          where: { id: { in: [...new Set(ops.map((o) => o.sectionId))] } },
          select: { id: true, description: true },
        }),
        this.prisma.campuses.findMany({
          where: { id: { in: [...new Set(ops.map((o) => o.campusId))] } },
          select: { id: true, campus_name: true },
        }),
        this.prisma.employee_profiles.findMany({
          where: { id: { in: employeeIds } },
          select: {
            id: true,
            full_name: true,
            employment_status: true,
            user_id: true,
            users: { select: { role: true } },
            campus_id: true,
            segment_id: true,
            department_id: true,
            staff_category_id: true,
          },
        }),
        this.prisma.subjects.findMany({
          where: { id: { in: subjectIds } },
          select: { id: true, name: true },
        }),
        loadAssignmentSubjectOptions(this.prisma, [classId], year),
      ]);
    if (!klass) throw new NotFoundException('Class not found');
    const offeredSet = new Set(
      offered.map((o) => pairKey(o.campus_id, o.section_id)),
    );
    const empById = new Map(employees.map((e) => [e.id, e]));
    const classSubjects = new Set(options.classes[0].subjects.map((s) => s.id));
    const knownSubjects = new Set(subjects.map((s) => s.id));

    for (const o of ops) {
      const e = empById.get(o.employeeId);
      if (!knownSubjects.has(o.subjectId))
        throw new BadRequestException(`Unknown subject id ${o.subjectId}.`);
      if (o.op === 'ADD') {
        // Only adds are held to the screen's rows and columns; a stray link can always be taken out.
        if (!e || !this.scope.canSeeEmployee(user, e))
          throw new NotFoundException(`Employee ${o.employeeId} not found`);
        if (e.employment_status !== EmployeeStatus.ACTIVE) {
          throw new BadRequestException(
            `${e.full_name ?? `Employee ${e.id}`} is not active staff.`,
          );
        }
        if (!offeredSet.has(pairKey(o.campusId, o.sectionId))) {
          throw new BadRequestException(
            `${klass.description} has no such section at that campus.`,
          );
        }
        if (!classSubjects.has(o.subjectId)) {
          throw new BadRequestException(
            `That subject is not one of ${klass.description}'s subjects for ${options.academic_year}.`,
          );
        }
      } else if (!e) {
        throw new NotFoundException(`Employee ${o.employeeId} not found`);
      }
      // As in the employee form: never your own record, never a super admin's.
      assertMayChangeRecordOf(
        user,
        { userId: e.user_id, userRole: e.users?.role },
        'teaching subjects',
      );
    }

    return {
      className: klass.description,
      campus: new Map(campuses.map((c) => [c.id, c.campus_name])),
      section: new Map(sections.map((s) => [s.id, s.description])),
      subject: new Map(subjects.map((s) => [s.id, s.name])),
      employee: new Map(
        employees.map((e) => [e.id, e.full_name ?? `#${e.id}`]),
      ),
    };
  }
}
