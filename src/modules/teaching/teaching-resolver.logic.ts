/**
 * TAFSD-777: "who teaches" rules, pure (no database). The resolver service
 * loads the rows in a fixed number of queries and hands them here.
 *
 * Section rule, for (campus, class, section, subject):
 *   1. employees whose (class, section) assignment lists that subject;
 *   2. if there are none, employees whose (class, section) assignment has no
 *      subjects ("All subjects").
 *   A link counts at its own campus (employee_class_section_assignments.campus_id),
 *   which is normally, but not always, the employee's home campus.
 *
 * Teaching groups (campus, class, subject, year) are added on top for a
 * section; for a student enrolled in an active group for the subject, the
 * group's teacher is the teacher and the section rule is not used.
 */

export type SectionKey = {
  campusId: number;
  classId: number;
  sectionId: number;
  subjectId: number;
};

export type AssignmentFact = {
  employeeId: number;
  /** The link's campus. */
  campusId: number;
  classId: number;
  sectionId: number;
  /** Empty = "All subjects". */
  subjectIds: number[];
};

export type GroupFact = {
  groupId: number;
  employeeId: number;
  campusId: number;
  classId: number;
  subjectId: number;
};

export type StudentFact = {
  cc: number;
  campusId: number | null;
  classId: number | null;
  sectionId: number | null;
};

export type EnrollmentFact = { cc: number; groupId: number };

export type StudentTeachers = {
  teacherIds: number[];
  /** GROUP: through the student's teaching group. SECTION: the section rule. NONE: nobody found. */
  via: 'GROUP' | 'SECTION' | 'NONE';
};

export const sectionKeyString = (k: SectionKey) =>
  `${k.campusId}:${k.classId}:${k.sectionId}:${k.subjectId}`;

const sortedUnique = (ids: Iterable<number>) =>
  [...new Set(ids)].sort((a, b) => a - b);

/** The section rule (steps 1 and 2) for one key. */
export function sectionRuleTeachers(
  assignments: AssignmentFact[],
  key: SectionKey,
): number[] {
  const here = assignments.filter(
    (a) =>
      a.campusId === key.campusId &&
      a.classId === key.classId &&
      a.sectionId === key.sectionId,
  );
  const specific = here.filter((a) => a.subjectIds.includes(key.subjectId));
  if (specific.length) return sortedUnique(specific.map((a) => a.employeeId));
  return sortedUnique(
    here.filter((a) => a.subjectIds.length === 0).map((a) => a.employeeId),
  );
}

/** Teachers of the teaching groups for (campus, class, subject). Groups are already filtered to the year and active. */
export function groupTeachers(
  groups: GroupFact[],
  key: Omit<SectionKey, 'sectionId'>,
): number[] {
  return sortedUnique(
    groups
      .filter(
        (g) =>
          g.campusId === key.campusId &&
          g.classId === key.classId &&
          g.subjectId === key.subjectId,
      )
      .map((g) => g.employeeId),
  );
}

/** teachersFor: the section rule, with the teaching groups' teachers added on top. */
export function teachersForKey(
  assignments: AssignmentFact[],
  groups: GroupFact[],
  key: SectionKey,
): number[] {
  return sortedUnique([
    ...sectionRuleTeachers(assignments, key),
    ...groupTeachers(groups, key),
  ]);
}

/**
 * teacherForStudents for one subject: a student enrolled in an active group
 * for the subject is taught by that group's teacher; anyone else by the
 * section rule of their own campus, class and section.
 */
export function studentTeachers(params: {
  subjectId: number;
  students: StudentFact[];
  enrollments: EnrollmentFact[];
  /** Active groups of the year, for the subject. */
  groups: GroupFact[];
  assignments: AssignmentFact[];
}): Map<number, StudentTeachers> {
  const groupById = new Map(
    params.groups
      .filter((g) => g.subjectId === params.subjectId)
      .map((g) => [g.groupId, g]),
  );
  const groupsOf = new Map<number, number[]>();
  for (const e of params.enrollments) {
    const g = groupById.get(e.groupId);
    if (!g) continue;
    groupsOf.set(e.cc, [...(groupsOf.get(e.cc) ?? []), g.employeeId]);
  }

  const out = new Map<number, StudentTeachers>();
  for (const s of params.students) {
    const viaGroup = groupsOf.get(s.cc);
    if (viaGroup?.length) {
      out.set(s.cc, { teacherIds: sortedUnique(viaGroup), via: 'GROUP' });
      continue;
    }
    const ids =
      s.campusId != null && s.classId != null && s.sectionId != null
        ? sectionRuleTeachers(params.assignments, {
            campusId: s.campusId,
            classId: s.classId,
            sectionId: s.sectionId,
            subjectId: params.subjectId,
          })
        : [];
    out.set(s.cc, { teacherIds: ids, via: ids.length ? 'SECTION' : 'NONE' });
  }
  return out;
}

/** A paper resolves through its top-level ancestor. Returns that ancestor's id, or null for a broken chain. */
export function topLevelAncestor(
  nodes: Map<number, { id: number; parent_id: number | null }>,
  nodeId: number,
): number | null {
  let cur = nodes.get(nodeId);
  const seen = new Set<number>();
  while (cur && cur.parent_id != null) {
    if (seen.has(cur.id)) return null;
    seen.add(cur.id);
    cur = nodes.get(cur.parent_id);
  }
  return cur ? cur.id : null;
}
