import {
  choiceOpenOn,
  isElective,
  optionGroupCounts,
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
