import {
  AssignmentFact,
  GroupFact,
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
): GroupFact => ({
  groupId,
  employeeId,
  campusId,
  classId: CLASS,
  subjectId,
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
    expect(map.get('1:10:2:101')).toEqual([3, 9]);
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
