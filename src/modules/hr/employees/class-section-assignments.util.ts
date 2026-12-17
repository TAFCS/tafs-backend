import { Prisma, PrismaClient } from '@prisma/client';
import { currentAcademicYear } from '../../../common/utils/academic-labels';

/**
 * TAFSD-777: class/section assignments carry the campus they are taught at and
 * the subjects taught there.
 *
 * `campus_id` on an incoming assignment:
 *   - omitted (undefined or null): a (class, section) the employee already has
 *     keeps its saved campus; a new one takes the employee's home campus. Older
 *     clients, the Excel import and the scripts never send it;
 *   - a campus id: that campus (normally the home campus; another for the odd
 *     teacher who also teaches there).
 *
 * `subject_ids` on an incoming assignment:
 *   - omitted (undefined or null): keep the subjects the same link already
 *     has. Older clients and the import scripts never send it, and must not
 *     silently reset a teacher to "All subjects";
 *   - []: "All subjects" (no rows);
 *   - [ids]: only those subjects.
 */
export type ClassSectionAssignmentInput = {
  campus_id?: number | null;
  class_id: number;
  section_id: number;
  subject_ids?: number[] | null;
};

export type ResolvedClassSectionAssignment = {
  campus_id: number;
  class_id: number;
  section_id: number;
  /** Sorted, de-duplicated. Empty = "All subjects". */
  subject_ids: number[];
};

/** What an existing assignment row looks like when loaded with its subjects. */
export type ExistingClassSectionAssignment = {
  campus_id: number;
  class_id: number;
  section_id: number;
  subjects?: { subject_id: number }[] | null;
};

/** Include for an assignment's campus and subjects: enough for the snapshot and the form. */
export const ASSIGNMENT_SUBJECTS_INCLUDE = {
  campuses: { select: { id: true, campus_name: true, campus_code: true } },
  subjects: {
    select: {
      subject_id: true,
      subjects: { select: { id: true, name: true, code: true } },
    },
    orderBy: { subject_id: 'asc' as const },
  },
} satisfies Prisma.employee_class_section_assignmentsInclude;

const pairKey = (classId: number, sectionId: number) =>
  `${classId}:${sectionId}`;
const linkKey = (campusId: number, classId: number, sectionId: number) =>
  `${campusId}:${classId}:${sectionId}`;

const cleanIds = (ids: number[]) =>
  [
    ...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  ].sort((a, b) => a - b);

/** The subject ids of a loaded assignment row, sorted. Empty = "All subjects". */
export function assignmentSubjectIds(
  row: Pick<ExistingClassSectionAssignment, 'subjects'>,
): number[] {
  return cleanIds((row.subjects ?? []).map((s) => s.subject_id));
}

export class DuplicateClassSectionError extends Error {
  constructor(
    readonly campusId: number,
    readonly classId: number,
    readonly sectionId: number,
  ) {
    super(
      `Campus ${campusId} class ${classId} section ${sectionId} is listed more than once.`,
    );
  }
}

export class MissingCampusError extends Error {
  constructor(
    readonly classId: number,
    readonly sectionId: number,
  ) {
    super(
      `Class ${classId} section ${sectionId} has no campus, and the employee has no home campus.`,
    );
  }
}

/**
 * Pure: the assignments to write, with campus and subjects resolved against
 * what the employee has now. Throws DuplicateClassSectionError when a
 * (campus, class, section) link appears twice, MissingCampusError when a link
 * has no campus to fall back to.
 */
export function resolveClassSectionAssignments(
  existing: ExistingClassSectionAssignment[],
  input: ClassSectionAssignmentInput[],
  homeCampusId: number | null,
): ResolvedClassSectionAssignment[] {
  // Saved links of each (class, section): home campus first, then by campus id.
  const savedByPair = new Map<string, ExistingClassSectionAssignment[]>();
  const savedByLink = new Map<string, ExistingClassSectionAssignment>();
  for (const row of existing) {
    const key = pairKey(row.class_id, row.section_id);
    savedByPair.set(key, [...(savedByPair.get(key) ?? []), row]);
    savedByLink.set(linkKey(row.campus_id, row.class_id, row.section_id), row);
  }
  const rank = (c: number) => (c === homeCampusId ? -1 : c);
  for (const rows of savedByPair.values())
    rows.sort((a, b) => rank(a.campus_id) - rank(b.campus_id));

  // Links named with a campus claim their saved row first, so a link sent
  // without one picks up a saved campus nobody else asked for.
  const claimed = new Set<string>();
  for (const a of input) {
    if (a.campus_id != null)
      claimed.add(linkKey(a.campus_id, a.class_id, a.section_id));
  }
  const campusFor = (a: ClassSectionAssignmentInput): number => {
    if (a.campus_id != null) return a.campus_id;
    const saved = (
      savedByPair.get(pairKey(a.class_id, a.section_id)) ?? []
    ).find((r) => !claimed.has(linkKey(r.campus_id, r.class_id, r.section_id)));
    if (saved) {
      claimed.add(linkKey(saved.campus_id, saved.class_id, saved.section_id));
      return saved.campus_id;
    }
    if (homeCampusId == null)
      throw new MissingCampusError(a.class_id, a.section_id);
    return homeCampusId;
  };

  const seen = new Set<string>();
  const out: ResolvedClassSectionAssignment[] = [];
  for (const a of input) {
    const campus_id = campusFor(a);
    const key = linkKey(campus_id, a.class_id, a.section_id);
    if (seen.has(key))
      throw new DuplicateClassSectionError(campus_id, a.class_id, a.section_id);
    seen.add(key);
    let subject_ids: number[];
    if (a.subject_ids != null) subject_ids = cleanIds(a.subject_ids);
    else {
      // The same link's subjects; or, for a link moved to another campus, the
      // subjects of the one saved link of that (class, section).
      const same = savedByLink.get(key);
      const pair = savedByPair.get(pairKey(a.class_id, a.section_id)) ?? [];
      const from = same ?? (pair.length === 1 ? pair[0] : undefined);
      subject_ids = from ? assignmentSubjectIds(from) : [];
    }
    out.push({
      campus_id,
      class_id: a.class_id,
      section_id: a.section_id,
      subject_ids,
    });
  }
  return out;
}

type AssignmentTx = Pick<
  Prisma.TransactionClient,
  | 'employee_class_section_assignments'
  | 'employee_class_section_subjects'
  | 'employee_profiles'
>;

/**
 * Replace an employee's class/section assignments (delete and recreate, as the
 * employee form always has), recreating each one's campus and subjects. A fixed
 * number of queries whatever the size. Run it inside a transaction.
 *
 * `homeCampusId`: the campus a new link without one takes. Omitted: the
 * employee's saved campus (the scripts); pass it when the same save changes it.
 */
export async function replaceClassSectionAssignments(
  tx: AssignmentTx,
  employeeId: number,
  input: ClassSectionAssignmentInput[],
  homeCampusId?: number | null,
): Promise<ResolvedClassSectionAssignment[]> {
  const home =
    homeCampusId !== undefined
      ? homeCampusId
      : ((
          await tx.employee_profiles.findUnique({
            where: { id: employeeId },
            select: { campus_id: true },
          })
        )?.campus_id ?? null);
  const existing = await tx.employee_class_section_assignments.findMany({
    where: { employee_id: employeeId },
    select: {
      campus_id: true,
      class_id: true,
      section_id: true,
      subjects: { select: { subject_id: true } },
    },
  });
  const resolved = resolveClassSectionAssignments(existing, input, home);

  await tx.employee_class_section_assignments.deleteMany({
    where: { employee_id: employeeId },
  });
  if (!resolved.length) return resolved;

  const created =
    await tx.employee_class_section_assignments.createManyAndReturn({
      data: resolved.map((a) => ({
        employee_id: employeeId,
        campus_id: a.campus_id,
        class_id: a.class_id,
        section_id: a.section_id,
      })),
      select: { id: true, campus_id: true, class_id: true, section_id: true },
    });
  const idByLink = new Map(
    created.map((c) => [linkKey(c.campus_id, c.class_id, c.section_id), c.id]),
  );
  const subjectRows = resolved.flatMap((a) =>
    a.subject_ids.map((subject_id) => ({
      assignment_id: idByLink.get(
        linkKey(a.campus_id, a.class_id, a.section_id),
      )!,
      subject_id,
    })),
  );
  if (subjectRows.length) {
    await tx.employee_class_section_subjects.createMany({ data: subjectRows });
  }
  return resolved;
}

type SubjectOptionsReader = {
  subjects: Pick<PrismaClient['subjects'], 'findMany'>;
  subject_trees: Pick<PrismaClient['subject_trees'], 'findMany'>;
};

/**
 * TAFSD-777: the subjects a teacher can be linked to in each class: the
 * top-level taught subjects of the class's subject tree for the year, or the
 * whole (active) catalogue when the class has no tree that year. The employee
 * form's Subjects choices and the Teacher subjects screen's columns (TAFSD-782)
 * both come from here. Two queries.
 *
 * TAFSD-787: also the parts that have their own catalogue subject (English
 * Literature under English), each listed after its subject with `part_of` set
 * to that subject. A part is offered only when it and every node above it are
 * taught and not removed. Papers with no catalogue subject cannot be named per
 * section.
 */
export async function loadAssignmentSubjectOptions(
  prisma: SubjectOptionsReader,
  classIds: number[],
  year?: string,
) {
  const academicYear =
    year && /^\d{4}-\d{4}$/.test(year) ? year : currentAcademicYear();
  const ids = [
    ...new Set(classIds.filter((n) => Number.isInteger(n) && n > 0)),
  ];
  const subjectSelect = {
    id: true,
    name: true,
    code: true,
    is_active: true,
  } as const;
  const [catalogue, trees] = await Promise.all([
    prisma.subjects.findMany({
      where: { is_active: true },
      select: subjectSelect,
      orderBy: { name: 'asc' },
    }),
    prisma.subject_trees.findMany({
      where: {
        academic_year: academicYear,
        kind: 'CLASS',
        class_id: { in: ids },
      },
      select: {
        class_id: true,
        nodes: {
          where: { is_removed: false, is_taught: true },
          select: {
            id: true,
            parent_id: true,
            subjects: { select: subjectSelect },
          },
          orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
        },
      },
    }),
  ]);
  type Option = (typeof catalogue)[number] & { part_of: number | null };
  const treeByClass = new Map(trees.map((t) => [t.class_id!, t]));
  return {
    academic_year: academicYear,
    catalogue,
    classes: ids.map((classId) => {
      const tree = treeByClass.get(classId);
      if (!tree)
        return {
          class_id: classId,
          source: 'CATALOGUE' as const,
          subjects: catalogue.map((s): Option => ({ ...s, part_of: null })),
        };
      // Children in tree order; a node whose parent is removed or not taught
      // is not reached, so neither is anything under it.
      const children = new Map<number | null, typeof tree.nodes>();
      for (const n of tree.nodes)
        children.set(n.parent_id, [...(children.get(n.parent_id) ?? []), n]);
      const tops = (children.get(null) ?? []).filter((n) => n.subjects);
      // A subject taught at the top is never also listed as someone's part.
      const seen = new Set<number>();
      const topIds = new Set(tops.map((n) => n.subjects!.id));
      const subjects: Option[] = [];
      const take = (sub: Option) => {
        if (seen.has(sub.id)) return;
        seen.add(sub.id);
        subjects.push(sub);
      };
      const walk = (parentId: number, topSubjectId: number, depth: number) => {
        if (depth > 20) return; // a cycle; trees are a few levels deep
        for (const n of children.get(parentId) ?? []) {
          if (n.subjects && !topIds.has(n.subjects.id))
            take({ ...n.subjects, part_of: topSubjectId });
          walk(n.id, topSubjectId, depth + 1);
        }
      };
      for (const top of tops) {
        take({ ...top.subjects!, part_of: null });
        walk(top.id, top.subjects!.id, 1);
      }
      return { class_id: classId, source: 'TREE' as const, subjects };
    }),
  };
}
