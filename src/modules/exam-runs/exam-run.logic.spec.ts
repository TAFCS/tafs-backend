import { RunNode, RunSlot, buildRun, checkRun, matchByPath, papersFor, slotTimeError, isDate } from './exam-run.logic';

const node = (id: number, name: string, parent_id: number | null = null, extra: Partial<RunNode> = {}): RunNode => ({
  id,
  parent_id,
  name,
  grading_kind: 'MARKS',
  is_removed: false,
  sort_order: id,
  counts_toward_parent: true,
  counts_toward_total: true,
  excluded_campus_ids: [],
  ...extra,
});

// JR-I shaped: ENGLISH with parts (one graded), MATHS on its own, COMPUTER with a practical.
const TREE: RunNode[] = [
  node(1, 'ENGLISH'),
  node(2, 'Grammar', 1),
  node(3, 'Literature', 1),
  node(4, 'Spelling Competition', 1, { grading_kind: 'GRADES' }),
  node(5, 'MATHEMATICS'),
  node(6, 'COMPUTER'),
  node(7, 'Computer Practical', 6),
  node(8, 'SPORTS', null, { grading_kind: 'REMARKS', counts_toward_total: false }),
];
const slot = (node_id: number, paper_date: string, start_time: string | null = '08:00', end_time: string | null = '10:00', campus_id: number | null = null): RunSlot => ({
  node_id,
  campus_id,
  paper_date,
  start_time,
  end_time,
});

describe('exam run rows and totals', () => {
  it('adds up ticked children; the parent stores nothing; grades carry no marks', () => {
    const v = buildRun(TREE, [
      { node_id: 1, max_marks: null },
      { node_id: 2, max_marks: 50 },
      { node_id: 3, max_marks: 30 },
      { node_id: 4, max_marks: null },
      { node_id: 5, max_marks: 100 },
    ], [], null);
    const r = (id: number) => v.rows.find((x) => x.node_id === id)!;
    expect(r(1).total).toBe(80);
    expect(r(1).marks_editable).toBe(false);
    expect(r(2).marks_editable).toBe(true);
    expect(r(4).marks_editable).toBe(false);
    expect(r(4).total).toBeNull();
    expect(r(6).ticked).toBe(false);
    expect(v.grand_total).toBe(180);
    expect(v.ticked_count).toBe(5);
  });

  it('a subject with no ticked children takes its own marks', () => {
    const v = buildRun(TREE, [{ node_id: 6, max_marks: 40 }], [], null);
    expect(v.rows.find((x) => x.node_id === 6)!.total).toBe(40);
    expect(v.rows.find((x) => x.node_id === 6)!.marks_editable).toBe(true);
  });

  it('respects counts_toward_parent and counts_toward_total', () => {
    const tree = TREE.map((n) => (n.id === 3 ? { ...n, counts_toward_parent: false } : n.id === 5 ? { ...n, counts_toward_total: false } : n));
    const v = buildRun(tree, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 50 }, { node_id: 3, max_marks: 30 }, { node_id: 5, max_marks: 100 }], [], null);
    expect(v.rows.find((x) => x.node_id === 1)!.total).toBe(50);
    expect(v.grand_total).toBe(50);
  });

  it('hides removed rows and their children, and rows excluded at the campus', () => {
    const tree = TREE.map((n) => (n.id === 6 ? { ...n, is_removed: true } : n.id === 5 ? { ...n, excluded_campus_ids: [2] } : n));
    const all = buildRun(tree, [{ node_id: 5, max_marks: 100 }, { node_id: 7, max_marks: 20 }], [], null);
    expect(all.rows.map((r) => r.node_id)).toEqual([1, 2, 3, 4, 5, 8]);
    expect(all.grand_total).toBe(100);
    const c2 = buildRun(tree, [{ node_id: 5, max_marks: 100 }], [], 2);
    expect(c2.rows.map((r) => r.node_id)).toEqual([1, 2, 3, 4, 8]);
  });
});

describe('effective dates', () => {
  const items = [1, 2, 3, 6, 7].map((node_id) => ({ node_id, max_marks: null }));

  it('a child sits in its subject paper unless it has its own date; a campus date wins', () => {
    const slots = [slot(1, '2027-01-11'), slot(6, '2027-01-12'), slot(7, '2027-01-14', '11:00', '12:00'), slot(1, '2027-01-13', '09:00', '11:00', 2)];
    const all = buildRun(TREE, items, slots, null);
    const at = (v: typeof all, id: number) => v.rows.find((r) => r.node_id === id)!.effective;
    expect(at(all, 2)).toMatchObject({ paper_date: '2027-01-11', source: 'parent', paper_node_id: 1 });
    expect(at(all, 7)).toMatchObject({ paper_date: '2027-01-14', source: 'own' });
    const c2 = buildRun(TREE, items, slots, 2);
    expect(at(c2, 1)).toMatchObject({ paper_date: '2027-01-13', source: 'campus' });
    expect(at(c2, 2)).toMatchObject({ paper_date: '2027-01-13', source: 'parent' });
    expect(at(c2, 6)).toMatchObject({ paper_date: '2027-01-12', source: 'own' });
  });

  it('unticked rows have no date', () => {
    const v = buildRun(TREE, [], [slot(5, '2027-01-11')], null);
    expect(v.rows.find((r) => r.node_id === 5)!.effective).toBeNull();
  });

  it('papers list one line per paper with what sits in it, by date', () => {
    const slots = [slot(6, '2027-01-12'), slot(7, '2027-01-14', '11:00', '12:00'), slot(1, '2027-01-11')];
    const p = papersFor(TREE, items, slots, null);
    expect(p.map((x) => x.label)).toEqual(['ENGLISH', 'COMPUTER', 'COMPUTER › Computer Practical']);
    expect(p[0].includes).toEqual(['Grammar', 'Literature']);
  });

  it("a paper's marks are only what is sat in it", () => {
    const marked = [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 50 }, { node_id: 3, max_marks: 30 }, { node_id: 6, max_marks: null }, { node_id: 7, max_marks: 20 }];
    const p = papersFor(TREE, marked, [slot(1, '2027-01-11'), slot(6, '2027-01-12'), slot(7, '2027-01-14', '11:00', '12:00')], null);
    expect(p.map((x) => [x.label, x.total])).toEqual([['ENGLISH', 80], ['COMPUTER', null], ['COMPUTER › Computer Practical', 20]]);
  });
});

describe('publish check', () => {
  const campuses = [{ id: 1, name: 'NN' }, { id: 2, name: 'GEJ' }];

  it('is blocked only when nothing is ticked', () => {
    expect(checkRun(TREE, [], [], campuses, []).blocked).toHaveLength(1);
    expect(checkRun(TREE, [{ node_id: 5, max_marks: null }], [], campuses, []).blocked).toHaveLength(0);
  });

  it('warns on missing marks, missing dates, overlaps, Sundays and closed days', () => {
    const items = [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: null }, { node_id: 5, max_marks: 100 }, { node_id: 6, max_marks: 50 }];
    const slots = [
      slot(1, '2027-01-11', '08:00', '10:00'),
      slot(5, '2027-01-11', '09:30', '11:00'), // overlaps ENGLISH everywhere
      slot(5, '2027-01-10', '08:00', '10:00', 2), // GEJ: Sunday instead
    ];
    const res = checkRun(TREE, items, slots, campuses, [{ campus_id: 1, date: '2027-01-11', label: 'Founders Day' }]);
    const codes = res.warnings.map((w) => w.code).sort();
    expect(codes).toEqual(['CLOSED_DAY', 'CLOSED_DAY', 'MISSING_MARKS', 'NO_DATE', 'OVERLAP', 'SUNDAY']);
    expect(res.warnings.find((w) => w.code === 'MISSING_MARKS')!.message).toBe('ENGLISH › Grammar has no marks.');
    expect(res.warnings.find((w) => w.code === 'NO_DATE')!.message).toBe('COMPUTER has no date.');
    expect(res.warnings.find((w) => w.code === 'OVERLAP')!.message).toContain('at NN');
    expect(res.warnings.find((w) => w.code === 'SUNDAY')!.message).toContain('at GEJ');
  });

  it('a subject whose ticked parts all have their own dates counts as dated; a campus-only gap is named', () => {
    const items = [{ node_id: 6, max_marks: null }, { node_id: 7, max_marks: 20 }];
    expect(checkRun(TREE, items, [slot(7, '2027-01-12')], campuses, []).warnings).toEqual([]);
    const res = checkRun(TREE, items, [slot(7, '2027-01-12', '08:00', '10:00', 1)], campuses, []);
    expect(res.warnings.map((w) => w.message)).toEqual(['COMPUTER has no date at GEJ.']);
  });
});

describe('copy matching', () => {
  it('matches rows by name path, ignoring case and spacing, and lists the rest', () => {
    const target: RunNode[] = [node(11, 'English'), node(12, ' grammar ', 11), node(15, 'MATHEMATICS'), node(16, 'COMPUTER')];
    const { matched, unmatched } = matchByPath(TREE, target, [1, 2, 3, 5, 7]);
    expect([...matched.entries()]).toEqual([[1, 11], [2, 12], [5, 15]]);
    expect(unmatched).toEqual(['ENGLISH › Literature', 'COMPUTER › Computer Practical']);
  });
});

describe('input checks', () => {
  it('times and dates', () => {
    expect(slotTimeError('08:00', '10:00')).toBeNull();
    expect(slotTimeError('8:00', null)).toMatch(/HH:MM/);
    expect(slotTimeError('10:00', '09:00')).toMatch(/end after/);
    expect(isDate('2027-02-29')).toBe(false);
    expect(isDate('2028-02-29')).toBe(true);
  });
});

describe('Counts as (TAFSD-780)', () => {
  // O Level ENGLISH: P1 out of 40 and P2 out of 80, each worth 50 of the subject.
  const OL: RunNode[] = [node(1, 'ENGLISH'), node(2, 'Paper 1', 1, { weight: 50 }), node(3, 'Paper 2', 1, { weight: 50 }), node(4, 'MATHEMATICS')];
  const row = (v: ReturnType<typeof buildRun>, id: number) => v.rows.find((r) => r.node_id === id)!;

  it('a blank Counts as adds the raw max marks, exactly as before', () => {
    const v = buildRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 40 }, { node_id: 3, max_marks: 80 }], [], null);
    expect(row(v, 1).total).toBe(120);
    expect(row(v, 2).counts_as).toBeNull();
  });

  it('a parent adds up its parts by Counts as; each part keeps its own max', () => {
    const v = buildRun(
      OL,
      [
        { node_id: 1, max_marks: null },
        { node_id: 2, max_marks: 40, counts_as: 50 },
        { node_id: 3, max_marks: 80, counts_as: 50 },
        { node_id: 4, max_marks: 100 },
      ],
      [],
      null,
    );
    expect(row(v, 1).total).toBe(100);
    expect(row(v, 2).total).toBe(40);
    expect(row(v, 2).counts_as).toBe(50);
    expect(v.grand_total).toBe(200);
  });

  it('mixes scaled and unscaled parts', () => {
    const v = buildRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 40, counts_as: 60 }, { node_id: 3, max_marks: 40 }], [], null);
    expect(row(v, 1).total).toBe(100);
  });

  it('Counts as is editable only on a marked part under a ticked parent', () => {
    const v = buildRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 40 }, { node_id: 3, max_marks: 80 }, { node_id: 4, max_marks: 100 }], [], null);
    expect(row(v, 2).counts_as_editable).toBe(true);
    expect(row(v, 1).counts_as_editable).toBe(false);
    expect(row(v, 4).counts_as_editable).toBe(false);
  });

  it('suggests Counts as from Subjects weights, and stops once applied', () => {
    const items = [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 40 }, { node_id: 3, max_marks: 80 }];
    expect(row(buildRun(OL, items, [], null), 1).weight_suggestion).toEqual([
      { node_id: 2, counts_as: 60 },
      { node_id: 3, counts_as: 60 },
    ]);
    const applied = buildRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 40, counts_as: 60 }, { node_id: 3, max_marks: 80, counts_as: 60 }], [], null);
    expect(row(applied, 1).weight_suggestion).toBeNull();
    // Same proportions at a different total also counts as applied.
    const scaled = buildRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 40, counts_as: 50 }, { node_id: 3, max_marks: 80, counts_as: 50 }], [], null);
    expect(row(scaled, 1).weight_suggestion).toBeNull();
    // Equal max marks already match equal weights.
    expect(row(buildRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 50 }, { node_id: 3, max_marks: 50 }], [], null), 1).weight_suggestion).toBeNull();
  });

  it('no suggestion while a part has no max marks or no weight', () => {
    expect(row(buildRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 40 }, { node_id: 3, max_marks: null }], [], null), 1).weight_suggestion).toBeNull();
    expect(row(buildRun(TREE, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: 50 }, { node_id: 3, max_marks: 30 }], [], null), 1).weight_suggestion).toBeNull();
  });

  it('warns when Counts as is set but the part has no max marks', () => {
    const res = checkRun(OL, [{ node_id: 1, max_marks: null }, { node_id: 2, max_marks: null, counts_as: 50 }, { node_id: 3, max_marks: 80 }], [], [], []);
    expect(res.warnings.map((w) => w.code)).toContain('COUNTS_AS_NO_MARKS');
    expect(res.blocked).toEqual([]);
  });
});
