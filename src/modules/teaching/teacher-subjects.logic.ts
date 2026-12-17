/**
 * TAFSD-782: the Teacher subjects screen's write rules, pure (no database).
 *
 * A teacher's link to one (campus, class, section) is an
 * employee_class_section_assignments row; its employee_class_section_subjects
 * rows are the subjects taught there, and NO rows means "All subjects". So:
 *
 * Add teacher T to (campus, class, section, subject):
 *   - no link there: create the link with this one subject;
 *   - a link with subjects: add the subject (nothing when already there);
 *   - a link with no subjects ("All subjects"): nothing, it already covers it.
 *
 * Remove T from (campus, class, section, subject):
 *   - delete that subject row; when it was the link's last one, delete the
 *     link too, or it would silently become "All subjects";
 *   - an "All subjects" link is refused: it is changed in the employee form;
 *   - no link, or the subject is not on it: nothing.
 */

/** T's link at one (campus, class, section), or null when there is none. */
export type ExistingLink = { id: number; subjectIds: number[] } | null;

export type AddPlan =
  | { kind: 'CREATE_LINK' }
  | { kind: 'ADD_SUBJECT'; assignmentId: number }
  | { kind: 'NOTHING'; reason: 'ALL_SUBJECTS' | 'ALREADY_THERE' };

export type RemovePlan =
  | { kind: 'DELETE_SUBJECT'; assignmentId: number }
  | { kind: 'DELETE_LINK'; assignmentId: number }
  | { kind: 'REFUSE_ALL_SUBJECTS'; assignmentId: number }
  | { kind: 'NOTHING'; reason: 'NO_LINK' | 'NOT_THERE' };

export function planAdd(link: ExistingLink, subjectId: number): AddPlan {
  if (!link) return { kind: 'CREATE_LINK' };
  if (!link.subjectIds.length)
    return { kind: 'NOTHING', reason: 'ALL_SUBJECTS' };
  if (link.subjectIds.includes(subjectId))
    return { kind: 'NOTHING', reason: 'ALREADY_THERE' };
  return { kind: 'ADD_SUBJECT', assignmentId: link.id };
}

export function planRemove(link: ExistingLink, subjectId: number): RemovePlan {
  if (!link) return { kind: 'NOTHING', reason: 'NO_LINK' };
  if (!link.subjectIds.length)
    return { kind: 'REFUSE_ALL_SUBJECTS', assignmentId: link.id };
  if (!link.subjectIds.includes(subjectId))
    return { kind: 'NOTHING', reason: 'NOT_THERE' };
  const left = link.subjectIds.filter((s) => s !== subjectId);
  return left.length
    ? { kind: 'DELETE_SUBJECT', assignmentId: link.id }
    : { kind: 'DELETE_LINK', assignmentId: link.id };
}

/**
 * "Same for all sections": the subject's specific teachers in each target
 * section become the source section's. "All subjects" teachers are left
 * alone on both sides.
 */
export function planCopy(
  sourceTeacherIds: number[],
  targetTeacherIds: number[],
): { add: number[]; remove: number[] } {
  const src = new Set(sourceTeacherIds);
  const dst = new Set(targetTeacherIds);
  return {
    add: [...src].filter((id) => !dst.has(id)).sort((a, b) => a - b),
    remove: [...dst].filter((id) => !src.has(id)).sort((a, b) => a - b),
  };
}

export type MatrixLink = {
  employeeId: number;
  name: string;
  campusId: number;
  sectionId: number;
  /** Empty = "All subjects". */
  subjectIds: number[];
};

export type MatrixTeacher = {
  employee_id: number;
  name: string;
  kind: 'specific' | 'all';
};

export const cellKey = (
  campusId: number,
  sectionId: number,
  subjectId: number,
) => `${campusId}:${sectionId}:${subjectId}`;

/**
 * The teachers of each (campus, section, subject) cell: the specific ones
 * first, then the "All subjects" ones, each by name. Every cell of the given
 * rows and columns is present, empty when nobody teaches it.
 */
export function buildCells(
  links: MatrixLink[],
  rows: { campusId: number; sectionId: number }[],
  subjectIds: number[],
): Record<string, MatrixTeacher[]> {
  const byName = (a: MatrixTeacher, b: MatrixTeacher) =>
    a.name.localeCompare(b.name) || a.employee_id - b.employee_id;
  const cells: Record<string, MatrixTeacher[]> = {};
  for (const r of rows) {
    const here = links.filter(
      (l) => l.campusId === r.campusId && l.sectionId === r.sectionId,
    );
    const all = here
      .filter((l) => !l.subjectIds.length)
      .map((l) => ({
        employee_id: l.employeeId,
        name: l.name,
        kind: 'all' as const,
      }))
      .sort(byName);
    for (const subjectId of subjectIds) {
      const specific = here
        .filter((l) => l.subjectIds.includes(subjectId))
        .map((l) => ({
          employee_id: l.employeeId,
          name: l.name,
          kind: 'specific' as const,
        }))
        .sort(byName);
      cells[cellKey(r.campusId, r.sectionId, subjectId)] = [
        ...specific,
        ...all,
      ];
    }
  }
  return cells;
}
