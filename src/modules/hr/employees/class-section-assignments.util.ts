import { Prisma } from '@prisma/client';

/**
 * TAFSD-777: class/section assignments carry the subjects taught there.
 *
 * `subject_ids` on an incoming assignment:
 *   - omitted (undefined or null): keep the subjects the same (class, section)
 *     already has. Older clients and the import scripts never send it, and must
 *     not silently reset a teacher to "All subjects";
 *   - []: "All subjects" (no rows);
 *   - [ids]: only those subjects.
 */
export type ClassSectionAssignmentInput = {
  class_id: number;
  section_id: number;
  subject_ids?: number[] | null;
};

export type ResolvedClassSectionAssignment = {
  class_id: number;
  section_id: number;
  /** Sorted, de-duplicated. Empty = "All subjects". */
  subject_ids: number[];
};

/** What an existing assignment row looks like when loaded with its subjects. */
export type ExistingClassSectionAssignment = {
  class_id: number;
  section_id: number;
  subjects?: { subject_id: number }[] | null;
};

/** Include for an assignment's subjects: enough for the snapshot and the form. */
export const ASSIGNMENT_SUBJECTS_INCLUDE = {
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

const cleanIds = (ids: number[]) =>
  [
    ...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  ].sort((a, b) => a - b);

/** The subject ids of a loaded assignment row, sorted. Empty = "All subjects". */
export function assignmentSubjectIds(
  row: ExistingClassSectionAssignment,
): number[] {
  return cleanIds((row.subjects ?? []).map((s) => s.subject_id));
}

export class DuplicateClassSectionError extends Error {
  constructor(
    readonly classId: number,
    readonly sectionId: number,
  ) {
    super(`Class ${classId} section ${sectionId} is listed more than once.`);
  }
}

/**
 * Pure: the assignments to write, with subjects resolved against what the
 * employee has now. Throws DuplicateClassSectionError when a (class, section)
 * pair appears twice (the unique key would reject it anyway).
 */
export function resolveClassSectionAssignments(
  existing: ExistingClassSectionAssignment[],
  input: ClassSectionAssignmentInput[],
): ResolvedClassSectionAssignment[] {
  const current = new Map<string, number[]>();
  for (const row of existing)
    current.set(
      pairKey(row.class_id, row.section_id),
      assignmentSubjectIds(row),
    );

  const seen = new Set<string>();
  const out: ResolvedClassSectionAssignment[] = [];
  for (const a of input) {
    const key = pairKey(a.class_id, a.section_id);
    if (seen.has(key))
      throw new DuplicateClassSectionError(a.class_id, a.section_id);
    seen.add(key);
    const subject_ids =
      a.subject_ids == null
        ? (current.get(key) ?? [])
        : cleanIds(a.subject_ids);
    out.push({ class_id: a.class_id, section_id: a.section_id, subject_ids });
  }
  return out;
}

type AssignmentTx = Pick<
  Prisma.TransactionClient,
  'employee_class_section_assignments' | 'employee_class_section_subjects'
>;

/**
 * Replace an employee's class/section assignments (delete and recreate, as the
 * employee form always has), recreating each one's subjects. Four queries
 * whatever the size. Run it inside a transaction.
 */
export async function replaceClassSectionAssignments(
  tx: AssignmentTx,
  employeeId: number,
  input: ClassSectionAssignmentInput[],
): Promise<ResolvedClassSectionAssignment[]> {
  const existing = await tx.employee_class_section_assignments.findMany({
    where: { employee_id: employeeId },
    select: {
      class_id: true,
      section_id: true,
      subjects: { select: { subject_id: true } },
    },
  });
  const resolved = resolveClassSectionAssignments(existing, input);

  await tx.employee_class_section_assignments.deleteMany({
    where: { employee_id: employeeId },
  });
  if (!resolved.length) return resolved;

  const created =
    await tx.employee_class_section_assignments.createManyAndReturn({
      data: resolved.map((a) => ({
        employee_id: employeeId,
        class_id: a.class_id,
        section_id: a.section_id,
      })),
      select: { id: true, class_id: true, section_id: true },
    });
  const idByPair = new Map(
    created.map((c) => [pairKey(c.class_id, c.section_id), c.id]),
  );
  const subjectRows = resolved.flatMap((a) =>
    a.subject_ids.map((subject_id) => ({
      assignment_id: idByPair.get(pairKey(a.class_id, a.section_id))!,
      subject_id,
    })),
  );
  if (subjectRows.length) {
    await tx.employee_class_section_subjects.createMany({ data: subjectRows });
  }
  return resolved;
}
