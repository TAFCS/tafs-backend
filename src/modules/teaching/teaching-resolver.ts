import { Injectable } from '@nestjs/common';
import { EmployeeStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  AssignmentFact,
  GroupFact,
  NodeFact,
  NodeKey,
  SectionKey,
  StudentTeachers,
  nodeTeachers,
  sectionKeyString,
  studentTeachers,
  teachersForKey,
} from './teaching-resolver.logic';

export type TeachersForParams = SectionKey & { year: string };

/** Who is asking to enter marks. `enterAny`: the caller already checked the "enter any marks" grant (and its campus scope). */
export type MarksUser = { userId: string; enterAny?: boolean };

export type MarksCell = {
  runId: number;
  nodeId: number;
  campusId: number;
  sectionId: number;
};

const uniq = (ids: number[]) => [...new Set(ids)];

/**
 * TAFSD-777: the one "who teaches" resolver. Class/section assignments from the
 * employee directory (with their subjects) and the A-level teaching groups are
 * read through here, so marks entry and the SOR agree on who teaches what.
 * Rules: `teaching-resolver.logic.ts`. Every method runs a fixed number of
 * queries, however many keys or students it is given.
 */
@Injectable()
export class TeachingResolver {
  constructor(private readonly prisma: PrismaService) {}

  /** Teacher (employee) ids for one section and subject. */
  async teachersFor(params: TeachersForParams): Promise<number[]> {
    const { year, ...key } = params;
    const map = await this.teachersForMany(year, [key]);
    return map.get(sectionKeyString(key)) ?? [];
  }

  /** Batched teachersFor: keyed by `sectionKeyString(key)`. Two queries. */
  async teachersForMany(
    year: string,
    keys: SectionKey[],
  ): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (!keys.length) return out;
    const [assignments, groups] = await Promise.all([
      this.loadAssignments(keys),
      this.loadGroups(year, {
        campusIds: uniq(keys.map((k) => k.campusId)),
        classIds: uniq(keys.map((k) => k.classId)),
        subjectIds: uniq(keys.map((k) => k.subjectId)),
      }),
    ]);
    for (const key of keys)
      out.set(sectionKeyString(key), teachersForKey(assignments, groups, key));
    return out;
  }

  /**
   * Per student: the teacher of their active teaching group for the subject,
   * else the section rule for their campus, class and section. Three queries.
   */
  async teacherForStudents(params: {
    year: string;
    subjectId: number;
    studentCcs: number[];
  }): Promise<Map<number, StudentTeachers>> {
    const ccs = uniq(params.studentCcs);
    if (!ccs.length) return new Map();

    const [students, enrollments] = await Promise.all([
      this.prisma.students.findMany({
        where: { cc: { in: ccs } },
        select: { cc: true, campus_id: true, class_id: true, section_id: true },
      }),
      this.prisma.student_subject_enrollments.findMany({
        where: {
          student_id: { in: ccs },
          teaching_groups: {
            is_active: true,
            academic_year: params.year,
            subject_id: params.subjectId,
            // TAFSD-787: a part group (a practical) does not teach the subject.
            paper_node_id: null,
            employee_profiles: { employment_status: EmployeeStatus.ACTIVE },
          },
        },
        select: {
          student_id: true,
          teaching_groups: {
            select: {
              id: true,
              employee_id: true,
              campus_id: true,
              class_id: true,
              subject_id: true,
              paper_node_id: true,
            },
          },
        },
      }),
    ]);

    const enrolled = new Set(enrollments.map((e) => e.student_id));
    const keys: SectionKey[] = students
      .filter(
        (s) =>
          !enrolled.has(s.cc) &&
          s.campus_id != null &&
          s.class_id != null &&
          s.section_id != null,
      )
      .map((s) => ({
        campusId: s.campus_id!,
        classId: s.class_id!,
        sectionId: s.section_id!,
        subjectId: params.subjectId,
      }));
    const assignments = keys.length ? await this.loadAssignments(keys) : [];

    return studentTeachers({
      subjectId: params.subjectId,
      students: students.map((s) => ({
        cc: s.cc,
        campusId: s.campus_id,
        classId: s.class_id,
        sectionId: s.section_id,
      })),
      enrollments: enrollments.map((e) => ({
        cc: e.student_id,
        groupId: e.teaching_groups.id,
      })),
      groups: enrollments.map((e) => ({
        groupId: e.teaching_groups.id,
        employeeId: e.teaching_groups.employee_id,
        campusId: e.teaching_groups.campus_id,
        classId: e.teaching_groups.class_id,
        subjectId: e.teaching_groups.subject_id,
        paperNodeId: e.teaching_groups.paper_node_id,
      })),
      assignments,
    });
  }

  /**
   * Whether the user may enter marks for a paper of a run in one section: their
   * employee teaches that node there, or they hold "enter any marks" (checked
   * by the caller, TAFSD-779). TAFSD-787: who teaches a node climbs from the
   * paper to its subject and stops at the first level where someone is named
   * (`nodeTeachers`), so a practical's teacher has Paper 3 and not Papers 1
   * and 2, and Paper 3 falls to the subject's teacher when nobody is named on it.
   */
  async canEnterMarks(user: MarksUser, cell: MarksCell): Promise<boolean> {
    if (user.enterAny) return true;
    const [result] = await this.canEnterMarksMany(user, [cell]);
    return result;
  }

  /** Batched canEnterMarks, in the order given. A fixed number of queries. */
  async canEnterMarksMany(
    user: MarksUser,
    cells: MarksCell[],
  ): Promise<boolean[]> {
    if (!cells.length) return [];
    if (user.enterAny) return cells.map(() => true);

    const employee = await this.prisma.employee_profiles.findUnique({
      where: { user_id: user.userId },
      select: { id: true, employment_status: true },
    });
    if (!employee || employee.employment_status !== EmployeeStatus.ACTIVE)
      return cells.map(() => false);

    const runs = await this.prisma.exam_runs.findMany({
      where: { id: { in: uniq(cells.map((c) => c.runId)) } },
      select: {
        id: true,
        tree_id: true,
        subject_trees: { select: { class_id: true, academic_year: true } },
      },
    });
    const runById = new Map(runs.map((r) => [r.id, r]));
    const nodes = await this.prisma.subject_tree_nodes.findMany({
      where: { tree_id: { in: uniq(runs.map((r) => r.tree_id)) } },
      select: { id: true, parent_id: true, tree_id: true, subject_id: true },
    });
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const tree = new Map<number, NodeFact>(
      nodes.map((n) => [
        n.id,
        { id: n.id, parentId: n.parent_id, subjectId: n.subject_id },
      ]),
    );

    // Each cell becomes a (year, node key), or null when it cannot resolve.
    const resolved = cells.map((c) => {
      const run = runById.get(c.runId);
      const node = nodeById.get(c.nodeId);
      if (
        !run ||
        !node ||
        node.tree_id !== run.tree_id ||
        run.subject_trees.class_id == null
      )
        return null;
      const key: NodeKey = {
        campusId: c.campusId,
        classId: run.subject_trees.class_id,
        sectionId: c.sectionId,
        nodeId: node.id,
      };
      return { year: run.subject_trees.academic_year, key };
    });

    // Two queries per academic year among the cells (normally one year).
    const byYear = new Map<string, NodeKey[]>();
    for (const r of resolved)
      if (r) byYear.set(r.year, [...(byYear.get(r.year) ?? []), r.key]);
    const facts = new Map<
      string,
      { assignments: AssignmentFact[]; groups: GroupFact[] }
    >();
    await Promise.all(
      [...byYear.entries()].map(async ([year, keys]) => {
        const [assignments, groups] = await Promise.all([
          this.loadAssignments(keys),
          this.loadGroups(year, {
            campusIds: uniq(keys.map((k) => k.campusId)),
            classIds: uniq(keys.map((k) => k.classId)),
          }),
        ]);
        facts.set(year, { assignments, groups });
      }),
    );

    return resolved.map((r) => {
      const f = r && facts.get(r.year);
      return f
        ? nodeTeachers(tree, f.assignments, f.groups, r.key).includes(
            employee.id,
          )
        : false;
    });
  }

  /** Active employees' links at the keys' campuses, classes and sections, with subjects. One query. */
  private async loadAssignments(
    keys: Omit<SectionKey, 'subjectId'>[],
  ): Promise<AssignmentFact[]> {
    const rows = await this.prisma.employee_class_section_assignments.findMany({
      where: {
        campus_id: { in: uniq(keys.map((k) => k.campusId)) },
        class_id: { in: uniq(keys.map((k) => k.classId)) },
        section_id: { in: uniq(keys.map((k) => k.sectionId)) },
        employee_profiles: { employment_status: EmployeeStatus.ACTIVE },
      },
      select: {
        employee_id: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        subjects: { select: { subject_id: true } },
      },
    });
    return rows.map((r) => ({
      employeeId: r.employee_id,
      campusId: r.campus_id,
      classId: r.class_id,
      sectionId: r.section_id,
      subjectIds: r.subjects.map((s) => s.subject_id),
    }));
  }

  /**
   * Active teaching groups of the year, taught by active employees, whole-subject
   * and part groups alike. Every subject of the classes when `subjectIds` is
   * not given. One query.
   */
  private async loadGroups(
    year: string,
    f: { campusIds: number[]; classIds: number[]; subjectIds?: number[] },
  ): Promise<GroupFact[]> {
    const rows = await this.prisma.teaching_groups.findMany({
      where: {
        is_active: true,
        academic_year: year,
        campus_id: { in: f.campusIds },
        class_id: { in: f.classIds },
        ...(f.subjectIds ? { subject_id: { in: f.subjectIds } } : {}),
        employee_profiles: { employment_status: EmployeeStatus.ACTIVE },
      },
      select: {
        id: true,
        employee_id: true,
        campus_id: true,
        class_id: true,
        subject_id: true,
        paper_node_id: true,
      },
    });
    return rows.map((g) => ({
      groupId: g.id,
      employeeId: g.employee_id,
      campusId: g.campus_id,
      classId: g.class_id,
      subjectId: g.subject_id,
      paperNodeId: g.paper_node_id,
    }));
  }
}
