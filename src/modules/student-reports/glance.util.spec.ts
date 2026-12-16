import {
  buildGlanceGrid,
  dayLabel,
  eventInGlanceCell,
  glanceActions,
} from './glance.util';
import type { MovementEvent } from './movement.util';

const ev = (over: Partial<MovementEvent>): MovementEvent => ({
  type: 'ADMITTED',
  date: '2026-08-10',
  cc: 1,
  full_name: 'A',
  gr_number: '1',
  campus_id: 1,
  campus: 'Gulistan',
  class_id: 3,
  class_name: 'Class 3',
  section: 'A',
  status: 'ENROLLED',
  note: null,
  ...over,
});

const CLASSES = [
  { id: 1, name: 'PN' },
  { id: 2, name: 'Nursery' },
  { id: 3, name: 'Class 3' },
];

describe('TAFSD-730: buildGlanceGrid', () => {
  const events = [
    ev({ cc: 1 }),
    ev({ cc: 2, class_id: 1, class_name: 'PN' }),
    ev({ cc: 3, date: '2026-08-03', campus_id: 2, campus: 'North' }),
    ev({ cc: 4, date: '2026-08-03', class_id: 9, class_name: 'O III' }),
    ev({ cc: 5, date: '2026-08-10', class_id: null, class_name: null }),
    ev({ cc: 6, type: 'LEFT', date: '2026-08-11' }),
  ];
  // The service picks the actions; here, admissions only.
  const admitted = events.filter((e) => e.type === 'ADMITTED');
  const g = buildGlanceGrid(admitted, CLASSES);

  it('has a column per class, then other classes, then not recorded', () => {
    expect(g.columns.map((c) => c.label)).toEqual([
      'PN',
      'Nursery',
      'Class 3',
      'O III',
      'Class not recorded',
    ]);
  });

  it('has a row per day with admissions, oldest first, withdrawals ignored', () => {
    expect(g.rows.map((r) => [r.label, r.counts, r.total])).toEqual([
      ['Mon 3 Aug 2026', { 'k:3': 1, 'k:9': 1 }, 2],
      ['Mon 10 Aug 2026', { 'k:3': 1, 'k:1': 1, 'k:none': 1 }, 3],
    ]);
  });

  it('totals each class and the whole, and they agree', () => {
    expect(g.totals).toEqual({
      counts: { 'k:3': 2, 'k:1': 1, 'k:9': 1, 'k:none': 1 },
      total: 5,
    });
    expect(g.student_count).toBe(5);
    const byRows = g.rows.reduce((n, r) => n + r.total, 0);
    const byCols = Object.values(g.totals.counts).reduce((n, v) => n + v, 0);
    expect(byRows).toBe(g.totals.total);
    expect(byCols).toBe(g.totals.total);
  });

  it('shows every class even with no admissions', () => {
    expect(buildGlanceGrid([], CLASSES).columns).toHaveLength(3);
  });

  it('finds the admissions behind a cell', () => {
    const hit = (cell: { row?: string; column?: string }) =>
      admitted.filter((e) => eventInGlanceCell(e, cell)).map((e) => e.cc);
    expect(hit({ row: 'd:2026-08-10', column: 'k:3' })).toEqual([1]);
    expect(hit({ row: 'd:2026-08-03' })).toEqual([3, 4]);
    expect(hit({ column: 'k:none' })).toEqual([5]);
    expect(hit({})).toEqual([1, 2, 3, 4, 5]);
  });

  it('labels a day with its weekday', () => {
    expect(dayLabel('2026-06-01')).toBe('Mon 1 Jun 2026');
  });

  it('TAFSD-734: counts every action passed, with campus or section columns', () => {
    const all = buildGlanceGrid(events, { classes: CLASSES });
    expect(all.totals.total).toBe(6);
    const byCampus = buildGlanceGrid(events, {
      columns: 'campus',
      campuses: [{ id: 3, name: 'Empty Campus' }],
    });
    expect(byCampus.columns.map((c) => c.label)).toEqual([
      'Empty Campus',
      'Gulistan',
      'North',
    ]);
    expect(byCampus.totals.counts).toEqual({ 'c:1': 5, 'c:2': 1 });
    const bySection = buildGlanceGrid(
      [ev({ section_id: 2, section: 'B' }), ev({ cc: 2, section_id: 1 })],
      { columns: 'section', classes: CLASSES },
    );
    expect(bySection.columns.map((c) => [c.group, c.label])).toEqual([
      ['Class 3', 'A'],
      ['Class 3', 'B'],
    ]);
    expect(
      eventInGlanceCell(ev({ section_id: 2 }), { column: 's:3:2' }, 'section'),
    ).toBe(true);
  });

  it('TAFSD-734: no action chosen means every action', () => {
    expect(glanceActions([])).toHaveLength(10);
    expect(glanceActions(['LEFT', 'LEFT'])).toEqual(['LEFT']);
  });
});
