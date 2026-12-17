import {
  nest,
  offeredNodeIds,
  studentNodeIds,
  studentWarnings,
  subtreeIds,
  weightWarnings,
  wouldCycle,
  nextAcademicYear,
  treeOrder,
  liveIds,
  withMissingAncestors,
} from './subject-tree.logic';

// English(1) > Paper1(2) > Grammar(3); Physics(4, elective, off at campus 2); Sindhi(5, elective, removed)
const rows = [
  { id: 1, parent_id: null, sort_order: 10, is_compulsory: true, excluded_campus_ids: [] as number[], option_group_id: null },
  { id: 2, parent_id: 1, sort_order: 10, is_compulsory: true, excluded_campus_ids: [], option_group_id: null },
  { id: 3, parent_id: 2, sort_order: 10, is_compulsory: true, excluded_campus_ids: [], option_group_id: null },
  { id: 4, parent_id: null, sort_order: 20, is_compulsory: false, excluded_campus_ids: [2], option_group_id: 9 },
  { id: 5, parent_id: null, sort_order: 30, is_compulsory: false, excluded_campus_ids: [], option_group_id: 9, is_removed: true },
];
const d = (s: string) => new Date(`${s}T00:00:00Z`);

describe('subject tree logic (TAFSD-736)', () => {
  it('nests by parent and sort order', () => {
    const t = nest(rows);
    expect(t.map((n) => n.id)).toEqual([1, 4, 5]);
    expect(t[0].children[0].children[0].id).toBe(3);
  });

  it('finds cycles and subtrees', () => {
    expect(wouldCycle(rows, 1, 3)).toBe(true);
    expect(wouldCycle(rows, 3, 4)).toBe(false);
    expect([...subtreeIds(rows, 1)].sort()).toEqual([1, 2, 3]);
  });

  it('a campus exclusion or a removal takes the whole subtree', () => {
    expect([...offeredNodeIds(rows, 2)].sort()).toEqual([1, 2, 3]);
    expect([...offeredNodeIds(rows, 1)].sort()).toEqual([1, 2, 3, 4]);
    const off = rows.map((r) => (r.id === 1 ? { ...r, excluded_campus_ids: [1] } : r));
    expect([...offeredNodeIds(off, 1)]).toEqual([4]);
  });

  it('a student takes compulsory nodes plus electives chosen for that day', () => {
    const choices = [{ node_id: 4, starts_on: d('2026-08-01'), ends_on: d('2026-10-31') }];
    expect([...studentNodeIds(rows, 1, choices, d('2026-10-30'))].sort()).toEqual([1, 2, 3, 4]);
    // TAFSD-778: ends_on is the day it stops counting.
    expect([...studentNodeIds(rows, 1, choices, d('2026-10-31'))].sort()).toEqual([1, 2, 3]);
    // Not offered at campus 2, so a choice there does not count.
    expect([...studentNodeIds(rows, 2, choices, d('2026-09-01'))].sort()).toEqual([1, 2, 3]);
  });

  it('a chosen elective paper brings its parent, not its siblings', () => {
    const r = [
      { id: 10, parent_id: null, sort_order: 0, is_compulsory: false, excluded_campus_ids: [] as number[] },
      { id: 11, parent_id: 10, sort_order: 0, is_compulsory: false, excluded_campus_ids: [] },
      { id: 12, parent_id: 10, sort_order: 0, is_compulsory: true, excluded_campus_ids: [] },
    ];
    const taken = studentNodeIds(r, null, [{ node_id: 11, starts_on: d('2026-01-01'), ends_on: null }], d('2026-05-01'));
    // Only its ancestors: choosing one paper does not bring the elective's other parts.
    expect([...taken].sort()).toEqual([10, 11]);
  });

  it('warns on option groups and min/max', () => {
    const w = studentWarnings(rows, new Set([1, 2, 3]), [{ id: 9, name: 'Science', pick_count: 1 }], 2, null);
    expect(w.map((x) => x.code)).toEqual(['OPTION_GROUP', 'MIN_SUBJECTS']);
    expect(studentWarnings(rows, new Set([1, 4]), [{ id: 9, name: 'Science', pick_count: 1 }], 2, 2)).toEqual([]);
  });

  it('weights must add to 100 once any are set', () => {
    const base = { sort_order: 0, counts_toward_parent: true, label: 'x' };
    expect(weightWarnings([
      { ...base, id: 1, parent_id: null, weight: null, label: 'English' },
      { ...base, id: 2, parent_id: 1, weight: 50 },
      { ...base, id: 3, parent_id: 1, weight: 50 },
      { ...base, id: 4, parent_id: 1, weight: null, counts_toward_parent: false },
    ])).toEqual([]);
    expect(weightWarnings([
      { ...base, id: 1, parent_id: null, weight: null, label: 'English' },
      { ...base, id: 2, parent_id: 1, weight: 50 },
      { ...base, id: 3, parent_id: 1, weight: 40 },
    ])[0].message).toContain('90%');
  });

  it('next academic year', () => {
    expect(nextAcademicYear('2026-2027')).toBe('2027-2028');
  });
});

describe('add from a sister class (TAFSD-783)', () => {
  // Maths(1) > Paper I(2), Paper II(3); Physics(4, removed) > Paper I(5); English(6, sort 5)
  const sister = [
    { id: 1, parent_id: null, sort_order: 10 },
    { id: 3, parent_id: 1, sort_order: 2 },
    { id: 2, parent_id: 1, sort_order: 1 },
    { id: 4, parent_id: null, sort_order: 20, is_removed: true },
    { id: 5, parent_id: 4, sort_order: 1 },
    { id: 6, parent_id: null, sort_order: 5 },
  ];

  it('lists the tree in the order it shows, parents first', () => {
    expect(treeOrder(sister)).toEqual([6, 1, 2, 3, 4, 5]);
  });

  it('a removed node takes what is under it out of the live set', () => {
    expect([...liveIds(sister)].sort()).toEqual([1, 2, 3, 6]);
  });

  it('a chosen paper brings its missing subject, not one that is already there', () => {
    expect(withMissingAncestors(sister, [3], new Set([1, 2, 3]))).toEqual([1, 3]);
    expect(withMissingAncestors(sister, [3], new Set([2, 3]))).toEqual([3]);
    expect(withMissingAncestors(sister, [3, 1, 99], new Set([1, 3]))).toEqual([1, 3]);
  });
});
