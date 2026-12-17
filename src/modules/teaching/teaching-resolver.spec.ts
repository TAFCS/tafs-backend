import {
  AssignmentFact,
  GroupFact,
  NodeFact,
  nodeTeachers,
  sectionRuleTeachers,
  studentTeachers,
  teachersForKey,
  topLevelAncestor,
} from './teaching-resolver.logic';
import { TeachingResolver } from './teaching-resolver';

const CAMPUS = 1;
const OTHER_CAMPUS = 2;
const CLASS = 10;
const SEC_A = 1;
const SEC_B = 2;
const MATHS = 100;
const PHYSICS = 101;
const ENGLISH = 102;

const a = (
  employeeId: number,
  sectionId: number,
  subjectIds: number[] = [],
  campusId: number = CAMPUS,
): AssignmentFact => ({
  employeeId,
  campusId,
  classId: CLASS,
  sectionId,
  subjectIds,
});
const g = (
  groupId: number,
  employeeId: number,
  subjectId: number,
  campusId = CAMPUS,
  paperNodeId: number | null = null,
): GroupFact => ({
  groupId,
  employeeId,
  campusId,
  classId: CLASS,
  subjectId,
  paperNodeId,
});
const key = (sectionId: number, subjectId: number, campusId = CAMPUS) => ({
  campusId,
  classId: CLASS,
  sectionId,
  subjectId,
});

describe('TAFSD-777 resolver order: the section rule', () => {
  it('a specific subject teacher beats "All subjects"', () => {
    const assignments = [
      a(1, SEC_A),
      a(2, SEC_A, [MATHS]),
      a(3, SEC_A, [PHYSICS]),
    ];
    expect(sectionRuleTeachers(assignments, key(SEC_A, MATHS))).toEqual([2]);
  });

  it('falls back to "All subjects" when nobody teaches the subject specifically', () => {
    const assignments = [a(1, SEC_A), a(4, SEC_A), a(3, SEC_A, [PHYSICS])];
    expect(sectionRuleTeachers(assignments, key(SEC_A, ENGLISH))).toEqual([
      1, 4,
    ]);
  });

  it('a section with no assignment returns empty', () => {
    const assignments = [a(1, SEC_A), a(2, SEC_A, [MATHS])];
    expect(sectionRuleTeachers(assignments, key(SEC_B, MATHS))).toEqual([]);
    expect(teachersForKey(assignments, [], key(SEC_B, MATHS))).toEqual([]);
  });

  it('counts a link at its own campus only (a teacher may have links at two campuses)', () => {
    const assignments = [
      a(1, SEC_A, [], OTHER_CAMPUS),
      a(2, SEC_A, [MATHS], OTHER_CAMPUS),
      a(3, SEC_A),
    ];
    expect(sectionRuleTeachers(assignments, key(SEC_A, MATHS))).toEqual([3]);
    expect(
      sectionRuleTeachers(assignments, key(SEC_A, MATHS, OTHER_CAMPUS)),
    ).toEqual([2]);
  });

  it('one employee linked at two campuses teaches at both', () => {
    const assignments = [
      a(7, SEC_A, [MATHS]),
      a(7, SEC_B, [PHYSICS], OTHER_CAMPUS),
    ];
    expect(sectionRuleTeachers(assignments, key(SEC_A, MATHS))).toEqual([7]);
    expect(
      sectionRuleTeachers(assignments, key(SEC_B, PHYSICS, OTHER_CAMPUS)),
    ).toEqual([7]);
    expect(sectionRuleTeachers(assignments, key(SEC_B, PHYSICS))).toEqual([]);
  });

  it('several specific teachers of the same subject all count', () => {
    const assignments = [
      a(5, SEC_A, [MATHS, PHYSICS]),
      a(2, SEC_A, [MATHS]),
      a(1, SEC_A),
    ];
    expect(sectionRuleTeachers(assignments, key(SEC_A, MATHS))).toEqual([2, 5]);
  });
});

describe('TAFSD-777 resolver order: teaching groups', () => {
  it('teachersFor adds the teaching groups on top of the section rule', () => {
    const assignments = [a(2, SEC_A, [PHYSICS])];
    const groups = [
      g(50, 9, PHYSICS),
      g(51, 8, MATHS),
      g(52, 7, PHYSICS, OTHER_CAMPUS),
    ];
    expect(teachersForKey(assignments, groups, key(SEC_A, PHYSICS))).toEqual([
      2, 9,
    ]);
    // A group still counts in a section nobody is assigned to.
    expect(teachersForKey(assignments, groups, key(SEC_B, PHYSICS))).toEqual([
      9,
    ]);
  });

  it('a teaching group beats the section rule for its students', () => {
    const result = studentTeachers({
      subjectId: PHYSICS,
      students: [
        { cc: 1, campusId: CAMPUS, classId: CLASS, sectionId: SEC_A }, // in a group
        { cc: 2, campusId: CAMPUS, classId: CLASS, sectionId: SEC_A }, // not in a group
        { cc: 3, campusId: CAMPUS, classId: CLASS, sectionId: SEC_B }, // nobody teaches B
        { cc: 4, campusId: CAMPUS, classId: CLASS, sectionId: null }, // no section
      ],
      enrollments: [
        { cc: 1, groupId: 50 },
        { cc: 2, groupId: 51 },
      ],
      groups: [g(50, 9, PHYSICS), g(51, 8, MATHS)],
      assignments: [a(2, SEC_A, [PHYSICS]), a(1, SEC_A)],
    });
    expect(result.get(1)).toEqual({ teacherIds: [9], via: 'GROUP' });
    // Enrolled only in a group for another subject: the section rule applies.
    expect(result.get(2)).toEqual({ teacherIds: [2], via: 'SECTION' });
    expect(result.get(3)).toEqual({ teacherIds: [], via: 'NONE' });
    expect(result.get(4)).toEqual({ teacherIds: [], via: 'NONE' });
  });
});

describe('TAFSD-777 papers resolve through their top-level ancestor', () => {
  const nodes = new Map(
    [
      { id: 1, parent_id: null },
      { id: 2, parent_id: 1 },
      { id: 3, parent_id: 2 },
      { id: 8, parent_id: 9 },
      { id: 9, parent_id: 8 },
    ].map((n) => [n.id, n]),
  );
  it('walks up any depth', () => {
    expect(topLevelAncestor(nodes, 3)).toBe(1);
    expect(topLevelAncestor(nodes, 1)).toBe(1);
  });
  it('a missing node or a cycle resolves to nothing', () => {
    expect(topLevelAncestor(nodes, 42)).toBeNull();
    expect(topLevelAncestor(nodes, 8)).toBeNull();
  });
});

describe('TAFSD-777 TeachingResolver runs a fixed number of queries', () => {
  const makePrisma = () => {
    const calls: string[] = [];
    const track = (name: string, value: unknown) =>
      jest.fn(() => {
        calls.push(name);
        return Promise.resolve(value);
      });
    const prisma = {
      employee_class_section_assignments: {
        findMany: track('assignments', [
          {
            employee_id: 2,
            class_id: CLASS,
            section_id: SEC_A,
            campus_id: CAMPUS,
            subjects: [{ subject_id: PHYSICS }],
          },
          {
            employee_id: 1,
            class_id: CLASS,
            section_id: SEC_A,
            campus_id: CAMPUS,
            subjects: [],
          },
          {
            employee_id: 3,
            class_id: CLASS,
            section_id: SEC_B,
            campus_id: CAMPUS,
            subjects: [],
          },
        ]),
      },
      teaching_groups: {
        findMany: track('groups', [
          {
            id: 50,
            employee_id: 9,
            campus_id: CAMPUS,
            class_id: CLASS,
            subject_id: PHYSICS,
            paper_node_id: null,
          },
        ]),
      },
      students: {
        findMany: track(
          'students',
          Array.from({ length: 40 }, (_, i) => ({
            cc: i + 1,
            campus_id: CAMPUS,
            class_id: CLASS,
            section_id: i % 2 ? SEC_A : SEC_B,
          })),
        ),
      },
      student_subject_enrollments: {
        findMany: track('enrollments', [
          {
            student_id: 1,
            teaching_groups: {
              id: 50,
              employee_id: 9,
              campus_id: CAMPUS,
              class_id: CLASS,
              subject_id: PHYSICS,
              paper_node_id: null,
            },
          },
        ]),
      },
      employee_profiles: {
        findUnique: track('employee', { id: 2, employment_status: 'ACTIVE' }),
      },
      exam_runs: {
        findMany: track('runs', [
          {
            id: 7,
            tree_id: 70,
            subject_trees: { class_id: CLASS, academic_year: '2026-2027' },
          },
        ]),
      },
      subject_tree_nodes: {
        findMany: track('nodes', [
          { id: 700, parent_id: null, tree_id: 70, subject_id: PHYSICS },
          { id: 701, parent_id: 700, tree_id: 70, subject_id: null },
          { id: 702, parent_id: 700, tree_id: 70, subject_id: null },
          { id: 710, parent_id: null, tree_id: 70, subject_id: MATHS },
        ]),
      },
    };
    return { prisma, calls };
  };

  it('teachersForMany: two queries for any number of sections', async () => {
    const { prisma, calls } = makePrisma();
    const resolver = new TeachingResolver(prisma as never);
    const keys = [
      key(SEC_A, PHYSICS),
      key(SEC_B, PHYSICS),
      key(SEC_A, MATHS),
      key(SEC_B, MATHS),
    ];
    const map = await resolver.teachersForMany('2026-2027', keys);
    expect(calls.sort()).toEqual(['assignments', 'groups']);
    expect(map.get('1:10:1:101')).toEqual([2, 9]);
    // TAFSD-787: section B's "All subjects" teacher (3) is no longer added: the group names Physics's teacher.
    expect(map.get('1:10:2:101')).toEqual([9]);
    expect(map.get('1:10:1:100')).toEqual([1]);
  });

  it('teacherForStudents: three queries for forty students', async () => {
    const { prisma, calls } = makePrisma();
    const resolver = new TeachingResolver(prisma as never);
    const ccs = Array.from({ length: 40 }, (_, i) => i + 1);
    const map = await resolver.teacherForStudents({
      year: '2026-2027',
      subjectId: PHYSICS,
      studentCcs: ccs,
    });
    expect(calls.sort()).toEqual(['assignments', 'enrollments', 'students']);
    expect(map.get(1)).toEqual({ teacherIds: [9], via: 'GROUP' });
    expect(map.get(2)).toEqual({ teacherIds: [2], via: 'SECTION' }); // section A: the Physics teacher
    expect(map.get(3)).toEqual({ teacherIds: [3], via: 'SECTION' }); // section B: "All subjects"
  });

  it('canEnterMarksMany: a paper resolves through its subject; a fixed number of queries', async () => {
    const { prisma, calls } = makePrisma();
    const resolver = new TeachingResolver(prisma as never);
    const cells = [
      { runId: 7, nodeId: 701, campusId: CAMPUS, sectionId: SEC_A }, // Physics P1, A: employee 2 teaches it
      { runId: 7, nodeId: 702, campusId: CAMPUS, sectionId: SEC_B }, // Physics P2, B: employee 3 (All subjects)
      { runId: 7, nodeId: 710, campusId: CAMPUS, sectionId: SEC_A }, // Maths, A: employee 1 (All subjects)
      { runId: 7, nodeId: 999, campusId: CAMPUS, sectionId: SEC_A }, // not in the run's tree
    ];
    expect(await resolver.canEnterMarksMany({ userId: 'u2' }, cells)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(calls.sort()).toEqual([
      'assignments',
      'employee',
      'groups',
      'nodes',
      'runs',
    ]);
  });

  it('canEnterMarks: "enter any marks" needs no query', async () => {
    const { prisma, calls } = makePrisma();
    const resolver = new TeachingResolver(prisma as never);
    expect(
      await resolver.canEnterMarks(
        { userId: 'u9', enterAny: true },
        { runId: 7, nodeId: 710, campusId: CAMPUS, sectionId: SEC_B },
      ),
    ).toBe(true);
    expect(calls).toEqual([]);
  });

  it('canEnterMarks: a user with no employee profile cannot', async () => {
    const { prisma } = makePrisma();
    prisma.employee_profiles.findUnique = jest.fn(() =>
      Promise.resolve(null),
    ) as never;
    const resolver = new TeachingResolver(prisma as never);
    expect(
      await resolver.canEnterMarks(
        { userId: 'nobody' },
        { runId: 7, nodeId: 701, campusId: CAMPUS, sectionId: SEC_A },
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------- TAFSD-787

const ENG_LIT = 103;
// Physics: P1 and P2 (theory), P3 (practical); no part has a catalogue subject.
// English: Literature has its own catalogue subject; Poetry sits under it.
const PHY = 600;
const P1 = 601;
const P2 = 602;
const P3 = 603;
const ENG = 610;
const LIT = 611;
const POETRY = 612;
const ORPHAN = 620;
const tree = new Map<number, NodeFact>(
  [
    { id: PHY, parentId: null, subjectId: PHYSICS },
    { id: P1, parentId: PHY, subjectId: null },
    { id: P2, parentId: PHY, subjectId: null },
    { id: P3, parentId: PHY, subjectId: null },
    { id: ENG, parentId: null, subjectId: ENGLISH },
    { id: LIT, parentId: ENG, subjectId: ENG_LIT },
    { id: POETRY, parentId: LIT, subjectId: null },
    { id: ORPHAN, parentId: 999, subjectId: null },
  ].map((n) => [n.id, n]),
);
const at = (nodeId: number, sectionId = SEC_A, campusId = CAMPUS) => ({
  campusId,
  classId: CLASS,
  sectionId,
  nodeId,
});
const THEORY = g(72, 244, PHYSICS);
const PRACTICAL = g(95, 252, PHYSICS, CAMPUS, P3);

describe('TAFSD-787 who teaches a part: climb from the paper to its subject', () => {
  it("a part's own teacher beats the subject's: practical has Paper 3, theory Papers 1 and 2", () => {
    const groups = [THEORY, PRACTICAL];
    expect(nodeTeachers(tree, [], groups, at(P3))).toEqual([252]);
    expect(nodeTeachers(tree, [], groups, at(P1))).toEqual([244]);
    expect(nodeTeachers(tree, [], groups, at(P2))).toEqual([244]);
    expect(nodeTeachers(tree, [], groups, at(PHY))).toEqual([244]);
  });

  it("a part with nobody named falls to the subject's teacher", () => {
    expect(nodeTeachers(tree, [], [THEORY], at(P3))).toEqual([244]);
  });

  it('the subject\'s teacher beats "All subjects", in every section', () => {
    const assignments = [a(1, SEC_A), a(3, SEC_B)];
    expect(nodeTeachers(tree, assignments, [THEORY], at(P1))).toEqual([244]);
    expect(nodeTeachers(tree, assignments, [THEORY], at(P1, SEC_B))).toEqual([
      244,
    ]);
    expect(teachersForKey(assignments, [THEORY], key(SEC_B, PHYSICS))).toEqual([
      244,
    ]);
  });

  it('nobody named anywhere: the section\'s "All subjects" teachers', () => {
    const assignments = [a(1, SEC_A), a(4, SEC_A)];
    expect(nodeTeachers(tree, assignments, [], at(P3))).toEqual([1, 4]);
    expect(nodeTeachers(tree, assignments, [], at(P3, SEC_B))).toEqual([]);
  });

  it('a section teacher named on a part with its own catalogue subject covers that part and what is under it', () => {
    const assignments = [
      a(5, SEC_A, [ENG_LIT]),
      a(6, SEC_A, [ENGLISH]),
      a(1, SEC_A),
      a(3, SEC_B),
    ];
    expect(nodeTeachers(tree, assignments, [], at(LIT))).toEqual([5]);
    expect(nodeTeachers(tree, assignments, [], at(POETRY))).toEqual([5]);
    expect(nodeTeachers(tree, assignments, [], at(ENG))).toEqual([6]);
    // Section B names nobody for English or Literature.
    expect(nodeTeachers(tree, assignments, [], at(LIT, SEC_B))).toEqual([3]);
  });

  it('at one level, the "All sections" teacher and the section teacher both count', () => {
    const assignments = [a(5, SEC_A, [ENG_LIT]), a(3, SEC_B)];
    const groups = [g(80, 7, ENGLISH, CAMPUS, LIT)];
    expect(nodeTeachers(tree, assignments, groups, at(LIT))).toEqual([5, 7]);
    expect(nodeTeachers(tree, assignments, groups, at(LIT, SEC_B))).toEqual([
      7,
    ]);
    // The part's group does not teach the rest of English.
    expect(nodeTeachers(tree, assignments, groups, at(ENG, SEC_B))).toEqual([
      3,
    ]);
  });

  it("another campus's group does not count", () => {
    const groups = [
      g(72, 244, PHYSICS, OTHER_CAMPUS),
      g(95, 252, PHYSICS, OTHER_CAMPUS, P3),
    ];
    expect(nodeTeachers(tree, [a(1, SEC_A)], groups, at(P3))).toEqual([1]);
  });

  it('a node that is missing, or whose chain is broken, resolves to nobody', () => {
    const assignments = [a(1, SEC_A)];
    expect(nodeTeachers(tree, assignments, [THEORY], at(999))).toEqual([]);
    expect(nodeTeachers(tree, assignments, [THEORY], at(ORPHAN))).toEqual([]);
  });

  it('a part group does not count at the subject level', () => {
    expect(
      teachersForKey([a(1, SEC_A)], [PRACTICAL], key(SEC_A, PHYSICS)),
    ).toEqual([1]);
  });

  it("a part group's students are taught the subject by the subject's teacher", () => {
    const result = studentTeachers({
      subjectId: PHYSICS,
      students: [
        { cc: 1, campusId: CAMPUS, classId: CLASS, sectionId: SEC_A }, // theory and practical
        { cc: 2, campusId: CAMPUS, classId: CLASS, sectionId: SEC_A }, // practical only
      ],
      enrollments: [
        { cc: 1, groupId: 72 },
        { cc: 1, groupId: 95 },
        { cc: 2, groupId: 95 },
      ],
      groups: [THEORY, PRACTICAL],
      assignments: [a(1, SEC_A)],
    });
    expect(result.get(1)).toEqual({ teacherIds: [244], via: 'GROUP' });
    expect(result.get(2)).toEqual({ teacherIds: [1], via: 'SECTION' });
  });
});

describe('TAFSD-787 TeachingResolver: marks for a part', () => {
  it("canEnterMarksMany: a part group's teacher may enter that part, in every section, and nothing else", async () => {
    const calls: string[] = [];
    const track = (name: string, value: unknown) =>
      jest.fn(() => {
        calls.push(name);
        return Promise.resolve(value);
      });
    const prisma = {
      employee_profiles: {
        findUnique: track('employee', { id: 252, employment_status: 'ACTIVE' }),
      },
      exam_runs: {
        findMany: track('runs', [
          {
            id: 7,
            tree_id: 70,
            subject_trees: { class_id: CLASS, academic_year: '2026-2027' },
          },
        ]),
      },
      subject_tree_nodes: {
        findMany: track('nodes', [
          { id: PHY, parent_id: null, tree_id: 70, subject_id: PHYSICS },
          { id: P1, parent_id: PHY, tree_id: 70, subject_id: null },
          { id: P3, parent_id: PHY, tree_id: 70, subject_id: null },
        ]),
      },
      employee_class_section_assignments: {
        findMany: track('assignments', [
          {
            employee_id: 1,
            campus_id: CAMPUS,
            class_id: CLASS,
            section_id: SEC_A,
            subjects: [],
          },
        ]),
      },
      teaching_groups: {
        findMany: track('groups', [
          {
            id: 72,
            employee_id: 244,
            campus_id: CAMPUS,
            class_id: CLASS,
            subject_id: PHYSICS,
            paper_node_id: null,
          },
          {
            id: 95,
            employee_id: 252,
            campus_id: CAMPUS,
            class_id: CLASS,
            subject_id: PHYSICS,
            paper_node_id: P3,
          },
        ]),
      },
    };
    const resolver = new TeachingResolver(prisma as never);
    const cell = (nodeId: number, sectionId: number) => ({
      runId: 7,
      nodeId,
      campusId: CAMPUS,
      sectionId,
    });
    expect(
      await resolver.canEnterMarksMany({ userId: 'u252' }, [
        cell(P3, SEC_A),
        cell(P3, SEC_B),
        cell(P1, SEC_A),
        cell(PHY, SEC_A),
      ]),
    ).toEqual([true, true, false, false]);
    expect(calls.sort()).toEqual([
      'assignments',
      'employee',
      'groups',
      'nodes',
      'runs',
    ]);
  });
});
