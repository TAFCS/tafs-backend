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

/** A teaching group's teacher as one section's cell shows it (TAFSD-784). */
export type MatrixGroup = {
  group_id: number;
  employee_id: number;
  name: string;
  label: string | null;
  /** TAFSD-787: the part this group teaches (a practical); null for the whole subject. */
  paper_node_id: number | null;
  part: string | null;
  /** Enrolled students of this group who are in this section. */
  students: number;
};

export type GroupInput = {
  id: number;
  campusId: number;
  subjectId: number;
  employeeId: number;
  name: string;
  label: string | null;
  paperNodeId: number | null;
  /** The part's name (paper name, else its catalogue subject). */
  part: string | null;
  /** Section of each enrolled student of the class (null = no section). */
  studentSections: (number | null)[];
};

/**
 * TAFSD-784: teaching groups are per class, not per section, so a group shows
 * in each section where its students sit, with how many of them. Read-only:
 * groups are edited on the Teaching Groups page. Only the given rows and
 * subjects are keyed; a group with no students in a row is left out there.
 * TAFSD-787: a part group (a practical) shows in its subject's cell, with the
 * part's name.
 */
export function buildGroupCells(
  groups: GroupInput[],
  rows: { campusId: number; sectionId: number }[],
  subjectIds: number[],
): Record<string, MatrixGroup[]> {
  const wanted = new Set(subjectIds);
  const out: Record<string, MatrixGroup[]> = {};
  for (const g of groups) {
    if (!wanted.has(g.subjectId)) continue;
    for (const r of rows) {
      if (r.campusId !== g.campusId) continue;
      const n = g.studentSections.filter((s) => s === r.sectionId).length;
      if (!n) continue;
      const key = cellKey(r.campusId, r.sectionId, g.subjectId);
      (out[key] ??= []).push({
        group_id: g.id,
        employee_id: g.employeeId,
        name: g.name,
        label: g.label,
        paper_node_id: g.paperNodeId,
        part: g.part,
        students: n,
      });
    }
  }
  for (const list of Object.values(out))
    list.sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        (a.label ?? '').localeCompare(b.label ?? '') ||
        a.group_id - b.group_id,
    );
  return out;
}
