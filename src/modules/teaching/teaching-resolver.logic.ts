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
 * TAFSD-787: who teaches a node of the subject tree (a subject or one of its
 * parts, such as an AS practical). Start at the node and climb towards its
 * subject; stop at the first level where someone is named:
 *   1. named at this level: the teaching groups ("All sections" teachers) for
 *      this node, and the section's specific teachers of this node's own
 *      catalogue subject (a part has one only sometimes: English Literature);
 *   2. nobody: go to the parent;
 *   3. nobody anywhere: the section's "All subjects" teachers.
 * A group with no part (paper_node_id null) is named on the subject itself.
 * This replaced "group teachers are added on top of the section rule", which
 * let a group's teacher into every section alongside "All subjects".
 *
 * For a student enrolled in an active whole-subject group, the group's teacher
 * is the teacher and the section rule is not used. A part group (a practical)
 * does not make its teacher the subject's teacher.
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
  /** The part (subject tree node) the group teaches. Null: the whole subject. */
  paperNodeId: number | null;
};

/** A subject tree node: a subject, or a part of one. */
export type NodeFact = {
  id: number;
  parentId: number | null;
  /** The node's own catalogue subject; null for a paper that exists only in the tree. */
  subjectId: number | null;
};

export type NodeKey = {
  campusId: number;
  classId: number;
  sectionId: number;
  nodeId: number;
};

type Place = Omit<SectionKey, 'subjectId'>;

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

const linksAt = (assignments: AssignmentFact[], p: Place) =>
  assignments.filter(
    (a) =>
      a.campusId === p.campusId &&
      a.classId === p.classId &&
      a.sectionId === p.sectionId,
  );

/** The section's teachers linked to this subject by name (not "All subjects"). */
function sectionTeachersOf(
  assignments: AssignmentFact[],
  p: Place,
  subjectId: number,
): number[] {
  return sortedUnique(
    linksAt(assignments, p)
      .filter((a) => a.subjectIds.includes(subjectId))
      .map((a) => a.employeeId),
  );
}

/** The section's "All subjects" teachers. */
function allSubjectsTeachers(
  assignments: AssignmentFact[],
  p: Place,
): number[] {
  return sortedUnique(
    linksAt(assignments, p)
      .filter((a) => a.subjectIds.length === 0)
      .map((a) => a.employeeId),
  );
}

/** The section rule for one key: the subject's own teachers, else "All subjects". Teaching groups are not looked at. */
export function sectionRuleTeachers(
  assignments: AssignmentFact[],
  key: SectionKey,
): number[] {
  const specific = sectionTeachersOf(assignments, key, key.subjectId);
  return specific.length ? specific : allSubjectsTeachers(assignments, key);
}

/** Teachers of the whole-subject teaching groups for (campus, class, subject). Groups are already filtered to the year and active. */
export function groupTeachers(
  groups: GroupFact[],
  key: Omit<SectionKey, 'sectionId'>,
): number[] {
  return sortedUnique(
    groups
      .filter(
        (g) =>
          g.paperNodeId == null &&
          g.campusId === key.campusId &&
          g.classId === key.classId &&
          g.subjectId === key.subjectId,
      )
      .map((g) => g.employeeId),
  );
}

/**
 * teachersFor, at the subject level: the subject's teaching groups and the
 * section's teachers named for it; if nobody is named, "All subjects".
 */
export function teachersForKey(
  assignments: AssignmentFact[],
  groups: GroupFact[],
  key: SectionKey,
): number[] {
  const named = sortedUnique([
    ...sectionTeachersOf(assignments, key, key.subjectId),
    ...groupTeachers(groups, key),
  ]);
  return named.length ? named : allSubjectsTeachers(assignments, key);
}

/** Who is named on this one node: its groups (a part's, or the whole subject's at the top) and the section's teachers of its catalogue subject. */
function namedAt(
  node: NodeFact,
  assignments: AssignmentFact[],
  groups: GroupFact[],
  p: Place,
): number[] {
  const viaGroups = groups
    .filter(
      (g) =>
        g.campusId === p.campusId &&
        g.classId === p.classId &&
        (g.paperNodeId === node.id ||
          (g.paperNodeId == null &&
            node.parentId == null &&
            node.subjectId != null &&
            g.subjectId === node.subjectId)),
    )
    .map((g) => g.employeeId);
  const viaSection =
    node.subjectId != null
      ? sectionTeachersOf(assignments, p, node.subjectId)
      : [];
  return sortedUnique([...viaGroups, ...viaSection]);
}

/**
 * Who teaches a node (a subject or a part) in one section: climb from the
 * node to its subject, stopping at the first level where someone is named;
 * nobody anywhere means the section's "All subjects" teachers. A node that is
 * missing, or whose chain does not reach a top-level node, has nobody.
 */
export function nodeTeachers(
  nodes: Map<number, NodeFact>,
  assignments: AssignmentFact[],
  groups: GroupFact[],
  key: NodeKey,
): number[] {
  const chain: NodeFact[] = [];
  const seen = new Set<number>();
  let cur = nodes.get(key.nodeId);
  while (cur) {
    if (seen.has(cur.id)) return [];
    seen.add(cur.id);
    chain.push(cur);
    if (cur.parentId == null) break;
    cur = nodes.get(cur.parentId);
  }
  if (!cur) return [];
  for (const node of chain) {
    const ids = namedAt(node, assignments, groups, key);
    if (ids.length) return ids;
  }
  return allSubjectsTeachers(assignments, key);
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
  /** Active groups of the year, for the subject. Part groups are ignored. */
  groups: GroupFact[];
  assignments: AssignmentFact[];
}): Map<number, StudentTeachers> {
  // A part group (a practical) does not make its teacher the subject's teacher.
  const groupById = new Map(
    params.groups
      .filter((g) => g.subjectId === params.subjectId && g.paperNodeId == null)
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
