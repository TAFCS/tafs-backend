import {
  buildCells,
  buildGroupCells,
  cellKey,
  planAdd,
  planCopy,
  planRemove,
} from './teacher-subjects.logic';

const MATHS = 1;
const PHYSICS = 2;
const ENGLISH = 3;

describe('TAFSD-782 planAdd', () => {
  it('no link at the section: create one with this subject', () => {
    expect(planAdd(null, MATHS)).toEqual({ kind: 'CREATE_LINK' });
  });

  it('a link with subjects: add the subject', () => {
    expect(planAdd({ id: 7, subjectIds: [PHYSICS] }, MATHS)).toEqual({
      kind: 'ADD_SUBJECT',
      assignmentId: 7,
    });
  });

  it('a link that already has it: nothing', () => {
    expect(planAdd({ id: 7, subjectIds: [MATHS, PHYSICS] }, MATHS)).toEqual({
      kind: 'NOTHING',
      reason: 'ALREADY_THERE',
    });
  });

  it('an "All subjects" link (no rows): nothing, it is left untouched', () => {
    expect(planAdd({ id: 7, subjectIds: [] }, MATHS)).toEqual({
      kind: 'NOTHING',
      reason: 'ALL_SUBJECTS',
    });
  });
});

describe('TAFSD-782 planRemove', () => {
  it('one of several subjects: delete only that subject row', () => {
    expect(planRemove({ id: 7, subjectIds: [MATHS, PHYSICS] }, MATHS)).toEqual({
      kind: 'DELETE_SUBJECT',
      assignmentId: 7,
    });
  });

  it('the last subject: delete the link, never leave it as "All subjects"', () => {
    expect(planRemove({ id: 7, subjectIds: [MATHS] }, MATHS)).toEqual({
      kind: 'DELETE_LINK',
      assignmentId: 7,
    });
  });

  it('an "All subjects" link is refused (changed in the employee form)', () => {
    expect(planRemove({ id: 7, subjectIds: [] }, MATHS)).toEqual({
      kind: 'REFUSE_ALL_SUBJECTS',
      assignmentId: 7,
    });
  });

  it('no link, or the subject is not on it: nothing', () => {
    expect(planRemove(null, MATHS)).toEqual({
      kind: 'NOTHING',
      reason: 'NO_LINK',
    });
    expect(planRemove({ id: 7, subjectIds: [PHYSICS] }, MATHS)).toEqual({
      kind: 'NOTHING',
      reason: 'NOT_THERE',
    });
  });
});

describe('TAFSD-782 planCopy', () => {
  it('adds the source teachers a target lacks and removes the ones it has extra', () => {
    expect(planCopy([5, 3], [3, 9])).toEqual({ add: [5], remove: [9] });
  });

  it('same set: nothing to do; empty source clears the target', () => {
    expect(planCopy([3], [3])).toEqual({ add: [], remove: [] });
    expect(planCopy([], [4, 2])).toEqual({ add: [], remove: [2, 4] });
  });
});

describe('TAFSD-782 buildCells', () => {
  const rows = [
    { campusId: 1, sectionId: 10 },
    { campusId: 1, sectionId: 11 },
    { campusId: 2, sectionId: 10 },
  ];
  const cells = buildCells(
    [
      {
        employeeId: 1,
        name: 'Zara',
        campusId: 1,
        sectionId: 10,
        subjectIds: [MATHS],
      },
      {
        employeeId: 2,
        name: 'Ali',
        campusId: 1,
        sectionId: 10,
        subjectIds: [MATHS, PHYSICS],
      },
      {
        employeeId: 3,
        name: 'Class Teacher',
        campusId: 1,
        sectionId: 10,
        subjectIds: [],
      },
      // Same section id at the other campus: a different row.
      {
        employeeId: 4,
        name: 'Bilal',
        campusId: 2,
        sectionId: 10,
        subjectIds: [ENGLISH],
      },
    ],
    rows,
    [MATHS, PHYSICS, ENGLISH],
  );

  it('specific teachers first (by name), then the "All subjects" ones in every cell of their section', () => {
    expect(cells[cellKey(1, 10, MATHS)]).toEqual([
      { employee_id: 2, name: 'Ali', kind: 'specific' },
      { employee_id: 1, name: 'Zara', kind: 'specific' },
      { employee_id: 3, name: 'Class Teacher', kind: 'all' },
    ]);
    expect(cells[cellKey(1, 10, ENGLISH)]).toEqual([
      { employee_id: 3, name: 'Class Teacher', kind: 'all' },
    ]);
  });

  it('every cell is present, empty when nobody teaches it; links stay at their own campus', () => {
    expect(Object.keys(cells)).toHaveLength(rows.length * 3);
    expect(cells[cellKey(1, 11, MATHS)]).toEqual([]);
    expect(cells[cellKey(2, 10, ENGLISH)]).toEqual([
      { employee_id: 4, name: 'Bilal', kind: 'specific' },
    ]);
    expect(cells[cellKey(2, 10, MATHS)]).toEqual([]);
  });
});

describe('buildGroupCells (TAFSD-784)', () => {
  const rows = [
    { campusId: 1, sectionId: 10 },
    { campusId: 1, sectionId: 11 },
    { campusId: 2, sectionId: 10 },
  ];
  const g = (over: Partial<Parameters<typeof buildGroupCells>[0][number]>) => ({
    id: 1,
    campusId: 1,
    subjectId: 5,
    employeeId: 100,
    name: 'Qamar',
    label: null,
    paperNodeId: null as number | null,
    part: null as string | null,
    studentSections: [] as (number | null)[],
    ...over,
  });

  it('shows a group in each section of its campus where its students sit, with counts', () => {
    const out = buildGroupCells([g({ studentSections: [10, 10, 11, null] })], rows, [5]);
    expect(out[cellKey(1, 10, 5)]).toEqual([
      { group_id: 1, employee_id: 100, name: 'Qamar', label: null, paper_node_id: null, part: null, students: 2 },
    ]);
    expect(out[cellKey(1, 11, 5)]?.[0].students).toBe(1);
    expect(out[cellKey(2, 10, 5)]).toBeUndefined();
  });

  it('leaves out groups with no students in a section, and subjects not shown', () => {
    const out = buildGroupCells(
      [g({ studentSections: [] }), g({ id: 2, subjectId: 9, studentSections: [10] })],
      rows,
      [5],
    );
    expect(out).toEqual({});
  });

  it('lists theory and practical groups of one subject by teacher name', () => {
    const out = buildGroupCells(
      [
        g({ id: 1, name: 'Qamar', studentSections: [10] }),
        g({ id: 2, employeeId: 101, name: 'Ghulam', label: 'Physics Practical', studentSections: [10] }),
      ],
      rows,
      [5],
    );
    expect(out[cellKey(1, 10, 5)].map((x) => x.name)).toEqual(['Ghulam', 'Qamar']);
  });

  it("TAFSD-787: a part group shows in its subject's cell with the part's name", () => {
    const out = buildGroupCells(
      [g({ id: 2, paperNodeId: 615, part: 'PAPER 3 (PRACTICAL)', studentSections: [10] })],
      rows,
      [5],
    );
    expect(out[cellKey(1, 10, 5)]).toEqual([
      expect.objectContaining({ group_id: 2, paper_node_id: 615, part: 'PAPER 3 (PRACTICAL)' }),
    ]);
  });
});
