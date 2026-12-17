import {
  choiceOpenOn,
  grKey,
  isElective,
  matchGrNumbers,
  optionGroupCounts,
  planBulk,
  takesNode,
  topLevelIds,
  type TakesNode,
} from './student-subjects.logic';

const n = (id: number, over: Partial<TakesNode> = {}): TakesNode => ({
  id,
  parent_id: null,
  sort_order: id,
  is_compulsory: true,
  option_group_id: null,
  excluded_campus_ids: [],
  ...over,
});

// English(1) > P1(2); Physics(3, elective) > P1(4); Biology(5, compulsory but in option group 9);
// Chemistry(6, elective, group 9); Sindhi(7, elective, off at campus 2); Urdu(8, removed)
const rows: TakesNode[] = [
  n(1),
  n(2, { parent_id: 1 }),
  n(3, { is_compulsory: false }),
  n(4, { parent_id: 3 }),
  n(5, { option_group_id: 9 }),
  n(6, { is_compulsory: false, option_group_id: 9 }),
  n(7, { is_compulsory: false, excluded_campus_ids: [2] }),
  n(8, { is_removed: true }),
];

describe('the takes rule (TAFSD-778)', () => {
  it('elective = not compulsory, or in an option group', () => {
    expect(isElective(rows[0])).toBe(false);
    expect(isElective(rows[2])).toBe(true);
    expect(isElective(rows[4])).toBe(true);
  });

  it('a compulsory subject outside any option group is taken by everyone, papers included', () => {
    expect(takesNode(rows, 1, 1, new Set())).toBe(true);
    expect(takesNode(rows, 2, 1, new Set())).toBe(true);
  });

  it('an elective needs an open choice; its papers follow it', () => {
    expect(takesNode(rows, 3, 1, new Set())).toBe(false);
    expect(takesNode(rows, 4, 1, new Set())).toBe(false);
    expect(takesNode(rows, 3, 1, new Set([3]))).toBe(true);
    expect(takesNode(rows, 4, 1, new Set([3]))).toBe(true);
  });

  it('a compulsory subject inside an option group needs a choice too', () => {
    expect(takesNode(rows, 5, 1, new Set())).toBe(false);
    expect(takesNode(rows, 5, 1, new Set([5]))).toBe(true);
  });

  it('a subject not offered at the campus, or removed, is never taken', () => {
    expect(takesNode(rows, 7, 1, new Set([7]))).toBe(true);
    expect(takesNode(rows, 7, 2, new Set([7]))).toBe(false);
    expect(takesNode(rows, 8, 1, new Set())).toBe(false);
  });

  it('a teaching-group subject (an A-level elective with a choice from the group) is taken', () => {
    // AS today: every subject compulsory -> everyone takes it; once marked elective, only the group's students.
    const as = [n(20), n(21)];
    expect(takesNode(as, 21, 1, new Set())).toBe(true);
    const fixed = [n(20), n(21, { is_compulsory: false })];
    expect(takesNode(fixed, 21, 1, new Set())).toBe(false);
    expect(takesNode(fixed, 21, 1, new Set([21]))).toBe(true);
  });

  it('a choice is open from starts_on until the day it ends (exclusive)', () => {
    const c = {
      starts_on: new Date('2026-12-01T00:00:00Z'),
      ends_on: new Date('2026-12-17T00:00:00Z'),
    };
    expect(choiceOpenOn(c, '2026-11-30')).toBe(false);
    expect(choiceOpenOn(c, '2026-12-01')).toBe(true);
    expect(choiceOpenOn(c, '2026-12-16')).toBe(true);
    expect(choiceOpenOn(c, '2026-12-17')).toBe(false);
    expect(choiceOpenOn({ ...c, ends_on: null }, '2030-01-01')).toBe(true);
  });

  it('maps any node to its top-level subject', () => {
    const deep = [n(1), n(2, { parent_id: 1 }), n(3, { parent_id: 2 })];
    expect([...topLevelIds(deep).entries()]).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
    ]);
  });

  it('counts option-group picks against pick_count', () => {
    const top = rows.filter((r) => r.parent_id == null);
    const counts = optionGroupCounts(top, new Set([1, 5, 6]), [
      { id: 9, name: 'Science', pick_count: 1 },
    ]);
    expect(counts).toEqual([
      { group_id: 9, name: 'Science', pick_count: 1, picked: 2, ok: false },
    ]);
    expect(
      optionGroupCounts(top, new Set([6]), [
        { id: 9, name: 'Science', pick_count: 1 },
      ])[0].ok,
    ).toBe(true);
  });
});

describe('planBulk (TAFSD-782)', () => {
  const cell = (
    cc: number,
    over: Partial<Parameters<typeof planBulk>[1][number]> = {},
  ) => ({
    cc,
    offered: true,
    open: false,
    endable: false,
    in_group: false,
    ...over,
  });

  it('a tick skips students not offered the subject and ones who already take it', () => {
    expect(
      planBulk(
        'tick',
        [
          cell(1),
          cell(2, { offered: false }),
          cell(3, { open: true, endable: true }),
        ],
        false,
      ),
    ).toEqual({
      act: [1],
      leave_groups: [],
      skipped: [
        { cc: 2, reason: 'not_offered' },
        { cc: 3, reason: 'already_ticked' },
      ],
    });
  });

  it('an untick skips students not taking it, and group members unless asked to remove them', () => {
    const cells = [
      cell(1, { open: true, endable: true }),
      cell(2),
      cell(3, { open: true, endable: true, in_group: true }),
      // In a group with no open choice: still acted on when removing, so the group lets go.
      cell(4, { in_group: true }),
    ];
    expect(planBulk('untick', cells, false)).toEqual({
      act: [1],
      leave_groups: [],
      skipped: [
        { cc: 2, reason: 'not_ticked' },
        { cc: 3, reason: 'in_teaching_group' },
        { cc: 4, reason: 'in_teaching_group' },
      ],
    });
    expect(planBulk('untick', cells, true)).toEqual({
      act: [1, 3, 4],
      leave_groups: [3, 4],
      skipped: [{ cc: 2, reason: 'not_ticked' }],
    });
  });
});

describe('matchGrNumbers (TAFSD-782)', () => {
  const students = [
    { cc: 1, gr_number: 'K-1-123' },
    { cc: 2, gr_number: 'KF-A45' },
    { cc: 3, gr_number: '7001' },
    { cc: 4, gr_number: 'A-45' },
    { cc: 5, gr_number: null },
  ];

  it('compares case, spaces and hyphens loosely', () => {
    expect(grKey(' k-1 -123 ')).toBe('K1123');
    const r = matchGrNumbers(students, ['k-1-123', 'kfa45', ' 7001 ']);
    expect(r.matched.map((s) => s.cc)).toEqual([1, 2, 3]);
    expect(r.not_found).toEqual([]);
  });

  it('a bare number finds the one G.R. ending in it, and is not found when several do', () => {
    const r = matchGrNumbers(students, ['123', '0123', '45', '999']);
    expect(r.matched.map((s) => s.cc)).toEqual([1]);
    // "0123" is the same student again; "45" is ambiguous (KF-A45, A-45).
    expect(r.not_found).toEqual(['45', '999']);
  });

  it('ignores blanks and repeats', () => {
    const r = matchGrNumbers(students, [
      '',
      'K-1-123',
      'k1123',
      'nope',
      'NOPE',
    ]);
    expect(r.matched.map((s) => s.cc)).toEqual([1]);
    expect(r.not_found).toEqual(['nope']);
  });
});
