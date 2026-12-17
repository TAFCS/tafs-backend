import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ScopeService } from '../../common/scope/scope.service';
import { pktToday } from '../../common/utils/pkt-time.util';
import { currentAcademicYear } from '../../common/utils/academic-labels';
import { actionsCover } from '../access/tiles.manifest';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { TeachingGroupsService } from '../timetables/teaching-groups.service';
import { ACADEMIC_YEAR, offeredNodeIds } from './subject-tree.logic';
import {
  choiceOpenOn,
  isElective,
  matchGrNumbers,
  optionGroupCounts,
  planBulk,
  takesNode,
  topLevelIds,
  type BulkAction,
  type BulkSkipReason,
  type TakesNode,
} from './student-subjects.logic';
import {
  endChoices,
  endChoicesForGroup,
  openChoices,
} from './student-subjects.sync';

const ENROL_ACTION = 'attendance.teaching_groups#enroll';
/** Same as TeachingGroupsService's sync transactions. */
const BULK_TX = { maxWait: 10_000, timeout: 30_000 };

/** 'YYYY-MM-DD' at 00:00 UTC, the shape a @db.Date holds. Default: today in Pakistan. */
function asDay(on?: string): Date {
  return on && /^\d{4}-\d{2}-\d{2}$/.test(on)
    ? new Date(`${on}T00:00:00Z`)
    : pktToday();
}
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export interface BulkInput {
  year?: string;
  classId: number;
  nodeId: number;
  action: BulkAction;
  studentCcs: number[];
  removeFromGroups: boolean;
}

export interface GridQuery {
  year?: string;
  classId: number;
  campusIds?: number[];
  sectionIds?: number[];
  q?: string;
}

/**
 * TAFSD-778: student subjects. Who takes what (the one rule, for marks entry and
 * the SOR), and the per-class grid of electives that writes it.
 */
@Injectable()
export class StudentSubjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    private readonly scope: ScopeService,
    private readonly teachingGroups: TeachingGroupsService,
  ) {}

  // ------------------------------------------------------------ the rule

  /**
   * For each node (any depth, any class tree), the students among `studentCcs`
   * who take it on `on` (default today). Batched: four queries whatever the
   * sizes. Callers pass the students of the class / section they are listing.
   */
  async studentsTaking(
    nodeIds: readonly number[],
    studentCcs: readonly number[],
    on?: string,
  ): Promise<Map<number, Set<number>>> {
    const out = new Map<number, Set<number>>(
      nodeIds.map((id) => [id, new Set<number>()]),
    );
    if (!nodeIds.length || !studentCcs.length) return out;
    const day = asDay(on);
    const asked = await this.prisma.subject_tree_nodes.findMany({
      where: { id: { in: [...nodeIds] } },
      select: { id: true, tree_id: true },
    });
    const treeIds = [...new Set(asked.map((n) => n.tree_id))];
    const [rows, students] = await Promise.all([
      this.prisma.subject_tree_nodes.findMany({
        where: { tree_id: { in: treeIds } },
        select: {
          id: true,
          tree_id: true,
          parent_id: true,
          sort_order: true,
          is_removed: true,
          is_compulsory: true,
          is_taught: true,
          option_group_id: true,
          campus_exclusions: { select: { campus_id: true } },
        },
      }),
      this.prisma.students.findMany({
        where: { cc: { in: [...studentCcs] } },
        select: { cc: true, campus_id: true },
      }),
    ]);
    const treeRows = new Map<number, TakesNode[]>();
    for (const r of rows) {
      const list = treeRows.get(r.tree_id) ?? [];
      list.push({
        ...r,
        excluded_campus_ids: r.campus_exclusions.map((e) => e.campus_id),
      });
      treeRows.set(r.tree_id, list);
    }
    const tops = new Map<number, Map<number, number>>();
    for (const [t, list] of treeRows) tops.set(t, topLevelIds(list));
    const topIds = [
      ...new Set(
        asked
          .map((n) => tops.get(n.tree_id)?.get(n.id))
          .filter((x): x is number => x != null),
      ),
    ];
    const choices = await this.prisma.student_subject_choices.findMany({
      where: {
        student_id: { in: students.map((s) => s.cc) },
        node_id: { in: topIds },
      },
      select: {
        student_id: true,
        node_id: true,
        starts_on: true,
        ends_on: true,
      },
    });
    const open = new Map<number, Set<number>>();
    for (const c of choices) {
      if (!choiceOpenOn(c, day)) continue;
      const set = open.get(c.student_id) ?? new Set<number>();
      set.add(c.node_id);
      open.set(c.student_id, set);
    }
    const offeredCache = new Map<string, Set<number>>();
    for (const n of asked) {
      const list = treeRows.get(n.tree_id) ?? [];
      for (const s of students) {
        const ck = `${n.tree_id}|${s.campus_id}`;
        if (!offeredCache.has(ck))
          offeredCache.set(ck, offeredNodeIds(list, s.campus_id));
        const cache = {
          offered: offeredCache.get(ck)!,
          top: tops.get(n.tree_id)!,
        };
        if (
          takesNode(list, n.id, s.campus_id, open.get(s.cc) ?? new Set(), cache)
        )
          out.get(n.id)!.add(s.cc);
      }
    }
    return out;
  }

  /** Whether one student takes one node today. */
  async takesSubject(
    studentCc: number,
    nodeId: number,
    on?: string,
  ): Promise<boolean> {
    return (
      (await this.studentsTaking([nodeId], [studentCc], on))
        .get(nodeId)
        ?.has(studentCc) ?? false
    );
  }

  // ------------------------------------------------------------ the grid

  async grid(query: GridQuery, user: IJwtStaffPayload) {
    const year =
      query.year && ACADEMIC_YEAR.test(query.year)
        ? query.year
        : currentAcademicYear();
    const classId = query.classId;
    this.scope.assertClass(user, classId);
    const today = pktToday();
    const term = query.q?.trim();
    const klass = await this.prisma.classes.findUnique({
      where: { id: classId },
      select: { id: true, description: true, class_code: true },
    });
    if (!klass) throw new NotFoundException('Class not found');

    const scopeWhere = this.scope.whereForStudents(user);
    const baseWhere = {
      AND: [{ class_id: classId, status: 'ENROLLED' as const }, scopeWhere],
    };
    const [tree, groups, allStudents] = await Promise.all([
      this.prisma.subject_trees.findFirst({
        where: { academic_year: year, kind: 'CLASS', class_id: classId },
      }),
      this.prisma.teaching_groups.findMany({
        where: { class_id: classId, academic_year: year, is_active: true },
        select: {
          id: true,
          campus_id: true,
          subject_id: true,
          label: true,
          subjects: { select: { name: true } },
          employee_profiles: { select: { id: true, full_name: true } },
        },
        orderBy: [{ subject_id: 'asc' }, { id: 'asc' }],
      }),
      // Filter options: every campus and section the class has (in scope), whatever is picked.
      this.prisma.students.findMany({
        where: baseWhere,
        select: {
          campus_id: true,
          section_id: true,
          campuses: { select: { campus_name: true } },
          sections: { select: { description: true } },
        },
      }),
    ]);

    const campuses = uniqBy(
      allStudents
        .filter((s) => s.campus_id != null)
        .map((s) => ({
          id: s.campus_id!,
          name: s.campuses?.campus_name ?? `Campus ${s.campus_id}`,
        })),
    );
    const sections = uniqBy(
      allStudents
        .filter((s) => s.section_id != null)
        .map((s) => ({
          id: s.section_id!,
          name: s.sections?.description ?? `Section ${s.section_id}`,
        })),
    );
    const teachingGroups = groups.map((g) => ({
      id: g.id,
      campus_id: g.campus_id,
      subject_id: g.subject_id,
      subject: g.subjects.name,
      teacher: g.employee_profiles.full_name,
      label: g.label,
    }));

    const base = {
      academic_year: year,
      on: dayKey(today),
      class: klass,
      campuses,
      sections,
      teaching_groups: teachingGroups,
    };
    if (!tree) {
      return {
        ...base,
        tree: null,
        electives: [],
        compulsory: [],
        option_groups: [],
        students: [],
        warnings: [
          {
            code: 'NO_TREE',
            message: `${klass.description} has no subject tree for ${year}.`,
          },
        ],
      };
    }

    const [nodes, optionGroups, students] = await Promise.all([
      this.prisma.subject_tree_nodes.findMany({
        where: { tree_id: tree.id },
        select: {
          id: true,
          parent_id: true,
          sort_order: true,
          is_removed: true,
          is_compulsory: true,
          is_taught: true,
          option_group_id: true,
          subject_id: true,
          paper_name: true,
          sor_label: true,
          short_code: true,
          subjects: { select: { name: true } },
          campus_exclusions: { select: { campus_id: true } },
        },
        orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.subject_option_groups.findMany({
        where: { tree_id: tree.id },
        orderBy: { id: 'asc' },
      }),
      this.prisma.students.findMany({
        where: {
          AND: [
            baseWhere,
            query.campusIds?.length
              ? { campus_id: { in: query.campusIds } }
              : {},
            query.sectionIds?.length
              ? { section_id: { in: query.sectionIds } }
              : {},
            term
              ? {
                  OR: [
                    {
                      full_name: {
                        contains: term,
                        mode: 'insensitive' as const,
                      },
                    },
                    {
                      gr_number: {
                        contains: term,
                        mode: 'insensitive' as const,
                      },
                    },
                    ...(/^\d+$/.test(term) ? [{ cc: Number(term) }] : []),
                  ],
                }
              : {},
          ],
        },
        select: {
          cc: true,
          full_name: true,
          gr_number: true,
          campus_id: true,
          section_id: true,
          sections: { select: { description: true } },
        },
        orderBy: [{ full_name: 'asc' }, { cc: 'asc' }],
      }),
    ]);

    const rows: TakesNode[] = nodes.map((n) => ({
      ...n,
      excluded_campus_ids: n.campus_exclusions.map((e) => e.campus_id),
    }));
    const label = (n: (typeof nodes)[number]) =>
      n.sor_label?.trim() || n.subjects?.name || n.paper_name || `#${n.id}`;
    const top = nodes.filter((n) => n.parent_id == null && !n.is_removed);
    const electives = top.filter((n) => isElective(n));
    const electiveIds = electives.map((n) => n.id);
    const ccs = students.map((s) => s.cc);

    const [choices, enrolments] = await Promise.all([
      this.prisma.student_subject_choices.findMany({
        where: { student_id: { in: ccs }, node_id: { in: electiveIds } },
        select: {
          id: true,
          student_id: true,
          node_id: true,
          starts_on: true,
          ends_on: true,
        },
      }),
      this.prisma.student_subject_enrollments.findMany({
        where: {
          student_id: { in: ccs },
          academic_year: year,
          teaching_groups: { class_id: classId, is_active: true },
        },
        select: {
          student_id: true,
          teaching_group_id: true,
          teaching_groups: { select: { subject_id: true } },
        },
      }),
    ]);
    const nodeBySubject = new Map(
      electives
        .filter((n) => n.subject_id != null)
        .map((n) => [n.subject_id!, n.id]),
    );
    const groupById = new Map(teachingGroups.map((g) => [g.id, g]));

    const offeredCache = new Map<number | null, Set<number>>();
    const offeredAt = (campusId: number | null) => {
      if (!offeredCache.has(campusId))
        offeredCache.set(campusId, offeredNodeIds(rows, campusId));
      return offeredCache.get(campusId)!;
    };

    const warnings: { code: string; message: string }[] = [];
    if (!electives.length && groups.length) {
      warnings.push({
        code: 'NO_ELECTIVES_WITH_GROUPS',
        message:
          `${klass.description} has ${groups.length} teaching group${groups.length === 1 ? '' : 's'} but no electives in its subject tree, ` +
          'so every student counts as taking every subject. Mark the optional subjects as electives (not compulsory) in the class tree.',
      });
    }

    return {
      ...base,
      tree: {
        id: tree.id,
        min_subjects: tree.min_subjects,
        max_subjects: tree.max_subjects,
      },
      electives: electives.map((n) => ({
        id: n.id,
        subject_id: n.subject_id,
        label: label(n),
        short_code: n.short_code,
        is_compulsory: n.is_compulsory,
        option_group_id: n.option_group_id,
        excluded_campus_ids: n.campus_exclusions.map((e) => e.campus_id),
      })),
      compulsory: top
        .filter((n) => !isElective(n))
        .map((n) => ({ id: n.id, label: label(n) })),
      option_groups: optionGroups.map((g) => ({
        id: g.id,
        name: g.name,
        pick_count: g.pick_count,
      })),
      warnings,
      students: students.map((s) => {
        const mine = choices.filter(
          (c) => c.student_id === s.cc && choiceOpenOn(c, today),
        );
        const open = new Set(mine.map((c) => c.node_id));
        const offered = offeredAt(s.campus_id);
        const taken = new Set(
          top
            .filter(
              (n) => offered.has(n.id) && (!isElective(n) || open.has(n.id)),
            )
            .map((n) => n.id),
        );
        const groupsFor: Record<
          number,
          { group_id: number; teacher: string | null; label: string | null }[]
        > = {};
        for (const e of enrolments) {
          if (e.student_id !== s.cc) continue;
          const nodeId = nodeBySubject.get(e.teaching_groups.subject_id);
          if (nodeId == null) continue;
          const g = groupById.get(e.teaching_group_id);
          (groupsFor[nodeId] ??= []).push({
            group_id: e.teaching_group_id,
            teacher: g?.teacher ?? null,
            label: g?.label ?? null,
          });
        }
        return {
          cc: s.cc,
          full_name: s.full_name,
          gr_number: s.gr_number,
          campus_id: s.campus_id,
          section_id: s.section_id,
          section: s.sections?.description ?? null,
          ticked: electiveIds.filter((id) => open.has(id)),
          not_offered: electiveIds.filter((id) => !offered.has(id)),
          groups: groupsFor,
          option_groups: optionGroupCounts(top, taken, optionGroups),
        };
      }),
    };
  }

  // ------------------------------------------------------------ tick / untick

  private async loadCell(
    studentId: number,
    nodeId: number,
    user: IJwtStaffPayload,
  ) {
    const student = await this.prisma.students.findUnique({
      where: { cc: studentId },
      select: {
        cc: true,
        full_name: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        classes: { select: { segment_id: true } },
      },
    });
    if (
      !student ||
      !this.scope.canSeeStudent(user, {
        ...student,
        segment_id: student.classes?.segment_id ?? null,
      })
    ) {
      throw new NotFoundException('Student not found');
    }
    const node = await this.prisma.subject_tree_nodes.findUnique({
      where: { id: nodeId },
      select: {
        id: true,
        parent_id: true,
        is_removed: true,
        is_compulsory: true,
        option_group_id: true,
        subject_id: true,
        sor_label: true,
        paper_name: true,
        subjects: { select: { name: true } },
        campus_exclusions: { select: { campus_id: true } },
        subject_trees: {
          select: { id: true, kind: true, class_id: true, academic_year: true },
        },
      },
    });
    if (!node) throw new NotFoundException('Subject not found');
    const tree = node.subject_trees;
    if (tree.kind !== 'CLASS')
      throw new BadRequestException('Students take subjects on a class tree.');
    if (node.parent_id != null)
      throw new BadRequestException(
        'Tick the subject, not one of its papers: papers follow their subject.',
      );
    if (node.is_removed)
      throw new BadRequestException(
        'This class no longer offers that subject.',
      );
    if (!isElective(node))
      throw new BadRequestException(
        'That subject is compulsory: every student in the class takes it already.',
      );
    if (student.class_id !== tree.class_id)
      throw new BadRequestException(
        `${student.full_name} is not in this subject tree's class.`,
      );
    const name =
      node.sor_label?.trim() ||
      node.subjects?.name ||
      node.paper_name ||
      `#${node.id}`;
    return { student, node, tree, name };
  }

  async tick(
    studentId: number,
    nodeId: number,
    by: string,
    user: IJwtStaffPayload,
  ) {
    const { student, node, name } = await this.loadCell(
      studentId,
      nodeId,
      user,
    );
    if (
      student.campus_id != null &&
      node.campus_exclusions.some((e) => e.campus_id === student.campus_id)
    ) {
      throw new BadRequestException(
        `${name} is not offered at this student's campus.`,
      );
    }
    const today = pktToday();
    const r = await openChoices(
      this.prisma,
      [{ student_id: studentId, node_id: nodeId }],
      today,
      by,
    );
    if (r.opened || r.reopened) {
      await this.audit(
        studentId,
        nodeId,
        'CHOICE_STARTED',
        by,
        `${student.full_name} takes ${name} from ${dayKey(today)} (Student subjects grid).`,
      );
    }
    return {
      student_id: studentId,
      node_id: nodeId,
      ticked: true,
      changed: r.opened + r.reopened > 0,
    };
  }

  /**
   * Ends the choice today. When a teaching group of that subject holds the
   * student, it refuses (409, with the groups) unless `removeFromGroups`: then
   * the student leaves those groups through TeachingGroupsService, which ends
   * the choice the same way leaving a group always does.
   */
  async untick(
    studentId: number,
    nodeId: number,
    removeFromGroups: boolean,
    by: string,
    user: IJwtStaffPayload,
  ) {
    const { student, node, tree, name } = await this.loadCell(
      studentId,
      nodeId,
      user,
    );
    const holding =
      node.subject_id == null
        ? []
        : await this.prisma.student_subject_enrollments.findMany({
            where: {
              student_id: studentId,
              academic_year: tree.academic_year,
              teaching_groups: {
                class_id: tree.class_id!,
                subject_id: node.subject_id,
                is_active: true,
              },
            },
            select: {
              teaching_group_id: true,
              teaching_groups: {
                select: {
                  label: true,
                  employee_profiles: { select: { full_name: true } },
                },
              },
            },
          });
    const groups = holding.map((h) => ({
      group_id: h.teaching_group_id,
      teacher: h.teaching_groups.employee_profiles.full_name,
      label: h.teaching_groups.label,
    }));
    if (groups.length && !removeFromGroups) {
      throw new ConflictException({
        message: `${student.full_name} is in ${groups.map((g) => `${g.teacher ?? 'a teacher'}'s`).join(' and ')} ${name} group. Remove them from it too?`,
        groups,
      });
    }
    if (groups.length) {
      if (
        user.role !== StaffRole.SUPER_ADMIN &&
        !actionsCover(new Set(user.actions ?? []), ENROL_ACTION)
      ) {
        throw new ForbiddenException(
          'Removing a student from a teaching group needs Teaching Groups: enrol students.',
        );
      }
      for (const g of groups)
        await this.teachingGroups.removeEnrollment(g.group_id, studentId, user);
    }
    // Leaving the last group already ended it; this ends a choice made on the grid.
    const today = pktToday();
    const ended = await endChoices(
      this.prisma,
      [{ student_id: studentId, node_id: nodeId }],
      today,
      by,
    );
    if (ended)
      await this.audit(
        studentId,
        nodeId,
        'CHOICE_ENDED',
        by,
        `${student.full_name} stopped taking ${name} on ${dayKey(today)} (Student subjects grid).`,
      );
    return {
      student_id: studentId,
      node_id: nodeId,
      ticked: false,
      removed_from_groups: groups.map((g) => g.group_id),
    };
  }

  // ------------------------------------------------------------ bulk (TAFSD-782)

  /** The year asked for, or the current one: the grid's rule. */
  private yearOf(year?: string): string {
    return year && ACADEMIC_YEAR.test(year) ? year : currentAcademicYear();
  }

  /**
   * Ticks or unticks one elective for many students of one class, in one
   * transaction, with the single cell's rules: a tick opens a choice from today
   * and skips students the subject is not offered to; an untick ends it today
   * and, when `removeFromGroups`, first takes students out of that subject's
   * teaching groups exactly as leaving a group does (others in a group are
   * skipped). Every student must be enrolled in the class and in scope.
   */
  async bulk(input: BulkInput, by: string, user: IJwtStaffPayload) {
    const year = this.yearOf(input.year);
    const classId = input.classId;
    this.scope.assertClass(user, classId);
    const ccs = [...new Set(input.studentCcs)];

    const node = await this.prisma.subject_tree_nodes.findUnique({
      where: { id: input.nodeId },
      select: {
        id: true,
        parent_id: true,
        is_removed: true,
        is_compulsory: true,
        option_group_id: true,
        subject_id: true,
        sor_label: true,
        paper_name: true,
        subjects: { select: { name: true } },
        campus_exclusions: { select: { campus_id: true } },
        subject_trees: {
          select: { kind: true, class_id: true, academic_year: true },
        },
      },
    });
    if (!node) throw new NotFoundException('Subject not found');
    const tree = node.subject_trees;
    if (
      tree.kind !== 'CLASS' ||
      tree.class_id !== classId ||
      tree.academic_year !== year
    )
      throw new BadRequestException(
        `That subject is not in this class's subjects for ${year}.`,
      );
    if (node.parent_id != null)
      throw new BadRequestException(
        'Tick the subject, not one of its papers: papers follow their subject.',
      );
    if (node.is_removed)
      throw new BadRequestException(
        'This class no longer offers that subject.',
      );
    if (!isElective(node))
      throw new BadRequestException(
        'That subject is compulsory: every student in the class takes it already.',
      );
    const name =
      node.sor_label?.trim() ||
      node.subjects?.name ||
      node.paper_name ||
      `#${node.id}`;

    const students = await this.prisma.students.findMany({
      where: {
        AND: [
          { cc: { in: ccs }, class_id: classId, status: 'ENROLLED' as const },
          this.scope.whereForStudents(user),
        ],
      },
      select: { cc: true, full_name: true, campus_id: true },
    });
    if (students.length !== ccs.length) {
      const found = new Set(students.map((s) => s.cc));
      const missing = ccs.filter((cc) => !found.has(cc));
      throw new BadRequestException(
        `${missing.length} of these students ${missing.length === 1 ? 'is' : 'are'} not enrolled in this class (CC ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', …' : ''}). Reload and try again.`,
      );
    }

    const today = pktToday();
    const [choices, holding] = await Promise.all([
      this.prisma.student_subject_choices.findMany({
        where: {
          student_id: { in: ccs },
          node_id: node.id,
          OR: [{ ends_on: null }, { ends_on: { gt: today } }],
        },
        select: { student_id: true, ends_on: true },
      }),
      node.subject_id == null
        ? Promise.resolve(
            [] as { student_id: number; teaching_group_id: number }[],
          )
        : this.prisma.student_subject_enrollments.findMany({
            where: {
              student_id: { in: ccs },
              academic_year: year,
              teaching_groups: {
                class_id: classId,
                subject_id: node.subject_id,
                is_active: true,
              },
            },
            select: { student_id: true, teaching_group_id: true },
          }),
    ]);
    const excluded = new Set(node.campus_exclusions.map((e) => e.campus_id));
    const plan = planBulk(
      input.action,
      students.map((s) => ({
        cc: s.cc,
        offered: s.campus_id == null || !excluded.has(s.campus_id),
        open: choices.some((c) => c.student_id === s.cc && c.ends_on == null),
        endable: choices.some((c) => c.student_id === s.cc),
        in_group: holding.some((h) => h.student_id === s.cc),
      })),
      input.removeFromGroups,
    );
    const skipped: { cc: number; reason: BulkSkipReason }[] = plan.skipped;

    // Teaching groups to leave: the same permission and group checks as one cell.
    const leaving = new Set(plan.leave_groups);
    const groupIds = [
      ...new Set(
        holding
          .filter((h) => leaving.has(h.student_id))
          .map((h) => h.teaching_group_id),
      ),
    ];
    if (groupIds.length) {
      if (
        user.role !== StaffRole.SUPER_ADMIN &&
        !actionsCover(new Set(user.actions ?? []), ENROL_ACTION)
      ) {
        throw new ForbiddenException(
          'Removing students from a teaching group needs Teaching Groups: enrol students.',
        );
      }
    }
    const groups: Awaited<
      ReturnType<TeachingGroupsService['assertGroupAccess']>
    >[] = [];
    for (const id of groupIds)
      groups.push(await this.teachingGroups.assertGroupAccess(id, user));

    const pairs = plan.act.map((cc) => ({ student_id: cc, node_id: node.id }));
    const removed: { group_id: number; student_id: number }[] = [];
    const changed = await this.prisma.$transaction(async (tx) => {
      if (input.action === 'tick') {
        const r = await openChoices(tx, pairs, today, by);
        return r.opened + r.reopened;
      }
      // As TeachingGroupsService.removeEnrollment, for each group and its students.
      for (const g of groups) {
        const ids = holding
          .filter(
            (h) => h.teaching_group_id === g.id && leaving.has(h.student_id),
          )
          .map((h) => h.student_id);
        const rows = await tx.student_subject_enrollments.findMany({
          where: { teaching_group_id: g.id, student_id: { in: ids } },
          select: { student_id: true, academic_year: true },
        });
        await tx.student_subject_enrollments.deleteMany({
          where: { teaching_group_id: g.id, student_id: { in: ids } },
        });
        for (const id of new Set(rows.map((r) => r.student_id)))
          removed.push({ group_id: g.id, student_id: id });
        if (!g.is_active) continue;
        for (const y of new Set(rows.map((r) => r.academic_year))) {
          const inYear = rows
            .filter((r) => r.academic_year === y)
            .map((r) => r.student_id);
          await endChoicesForGroup(tx, g, inYear, y, today, by);
        }
      }
      // Leaving the last group already ended it; this ends a choice made on the grid.
      await endChoices(tx, pairs, today, by);
      return pairs.length;
    }, BULK_TX);

    const nameOf = new Map(students.map((s) => [s.cc, s.full_name]));
    void this.auditLogs.logMany([
      ...removed.map((r) => ({
        entity_type: 'TEACHING_GROUP',
        entity_id: String(r.group_id),
        action: 'UNENROLLED',
        changed_by: by,
        note: `Removed student #${r.student_id} from teaching group #${r.group_id} (Student subjects grid, bulk untick of ${name}).`,
      })),
      ...plan.act.map((cc) => ({
        entity_type: 'STUDENT_SUBJECT',
        entity_id: String(node.id),
        action: input.action === 'tick' ? 'CHOICE_STARTED' : 'CHOICE_ENDED',
        changed_by: by || 'system',
        note:
          input.action === 'tick'
            ? `${nameOf.get(cc)} takes ${name} from ${dayKey(today)} (Student subjects grid, bulk).`
            : `${nameOf.get(cc)} stopped taking ${name} on ${dayKey(today)} (Student subjects grid, bulk).`,
        section: 'Subjects',
        student_id: cc,
      })),
    ]);

    return {
      action: input.action,
      node_id: node.id,
      changed,
      changed_ccs: plan.act,
      removed_from_groups: removed.length,
      skipped,
    };
  }

  /**
   * G.R. numbers pasted from a sheet, matched against the class's enrolled
   * students in scope (every campus and section, whatever the grid shows).
   */
  async resolveGr(
    classId: number,
    grNumbers: readonly string[],
    user: IJwtStaffPayload,
  ) {
    this.scope.assertClass(user, classId);
    const students = await this.prisma.students.findMany({
      where: {
        AND: [
          { class_id: classId, status: 'ENROLLED' as const },
          this.scope.whereForStudents(user),
        ],
      },
      select: {
        cc: true,
        full_name: true,
        gr_number: true,
        campus_id: true,
        section_id: true,
        sections: { select: { description: true } },
      },
    });
    const { matched, not_found } = matchGrNumbers(students, grNumbers);
    return {
      students: matched.map((s) => ({
        cc: s.cc,
        full_name: s.full_name,
        gr_number: s.gr_number,
        campus_id: s.campus_id,
        section_id: s.section_id,
        section: s.sections?.description ?? null,
      })),
      not_found,
    };
  }

  private async audit(
    studentId: number,
    nodeId: number,
    action: string,
    by: string,
    note: string,
  ) {
    await this.auditLogs.log({
      entity_type: 'STUDENT_SUBJECT',
      entity_id: String(nodeId),
      action,
      changed_by: by || 'system',
      note,
      section: 'Subjects',
      student_id: studentId,
    });
  }
}

function uniqBy<T extends { id: number; name: string }>(list: T[]): T[] {
  return [...new Map(list.map((x) => [x.id, x])).values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}
