import type { StrengthColumn } from './strength.util';
import { isAdmission, type MovementEvent } from './movement.util';

/**
 * TAFSD-730: Admissions at a Glance, the front office's register. One row per
 * day that had an admission, one column per class, a total per day, a total
 * per class and a grand total. The admissions are the ones Admissions and
 * Withdrawals counts, so the two reports agree.
 */

export interface GlanceClass {
  id: number;
  name: string;
}

export interface GlanceRow {
  /** "d:2026-08-12". */
  key: string;
  level: 'day';
  /** YYYY-MM-DD. */
  date: string;
  /** "Wed 12 Aug 2026". */
  label: string;
  counts: Record<string, number>;
  total: number;
}

export interface GlanceGrid {
  columns: StrengthColumn[];
  rows: GlanceRow[];
  totals: { counts: Record<string, number>; total: number };
  student_count: number;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export const glanceDayKey = (date: string) => `d:${date}`;
export const glanceClassKey = (classId: number | null) =>
  `k:${classId ?? 'none'}`;

/** "Wed", for a YYYY-MM-DD. */
export const weekday = (date: string) =>
  WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];

/** "Wed 12 Aug 2026". */
export function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return `${weekday(date)} ${d} ${MONTHS[m - 1]} ${y}`;
}

/**
 * Columns: every class given (the classes the campuses run, in class order),
 * then any other class an admission went into, then "Class not recorded" when
 * an admission's class isn't known. Rows: days with admissions, oldest first.
 */
export function buildGlanceGrid(
  events: MovementEvent[],
  classes: GlanceClass[],
): GlanceGrid {
  const admitted = events.filter(isAdmission);

  const known = new Map(classes.map((c) => [c.id, c.name]));
  const extra = new Map<number, string>();
  let unrecorded = false;
  for (const e of admitted) {
    if (e.class_id == null) unrecorded = true;
    else if (!known.has(e.class_id))
      extra.set(e.class_id, e.class_name ?? `Class ${e.class_id}`);
  }
  const columns: StrengthColumn[] = [
    ...classes.map((c) => ({ key: glanceClassKey(c.id), label: c.name })),
    ...[...extra]
      .sort(([a], [b]) => a - b)
      .map(([id, name]) => ({ key: glanceClassKey(id), label: name })),
    ...(unrecorded
      ? [{ key: glanceClassKey(null), label: 'Class not recorded' }]
      : []),
  ];

  const rows = new Map<string, GlanceRow>();
  const totals = { counts: {} as Record<string, number>, total: 0 };
  for (const e of admitted) {
    const key = glanceDayKey(e.date);
    const row = rows.get(key) ?? {
      key,
      level: 'day' as const,
      date: e.date,
      label: dayLabel(e.date),
      counts: {},
      total: 0,
    };
    const col = glanceClassKey(e.class_id);
    row.counts[col] = (row.counts[col] ?? 0) + 1;
    row.total++;
    rows.set(key, row);
    totals.counts[col] = (totals.counts[col] ?? 0) + 1;
    totals.total++;
  }

  return {
    columns,
    rows: [...rows.values()].sort((a, b) => a.date.localeCompare(b.date)),
    totals,
    student_count: admitted.length,
  };
}

/** Whether an admission is behind a cell (no row: every day; no column: the day's total). */
export function admissionInGlanceCell(
  e: MovementEvent,
  cell: { row?: string; column?: string },
): boolean {
  if (!isAdmission(e)) return false;
  if (cell.row && cell.row !== glanceDayKey(e.date)) return false;
  if (cell.column && cell.column !== glanceClassKey(e.class_id)) return false;
  return true;
}
