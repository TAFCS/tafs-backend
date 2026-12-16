import type { StrengthColumn } from './strength.util';
import type { MovementEvent } from './movement.util';

/**
 * TAFSD-730: Admissions at a Glance, the front office's register. One row per
 * day that had an admission, one column per class, a total per day, a total
 * per class and a grand total. The admissions are the ones Admissions and
 * Withdrawals counts, so the two reports agree.
 *
 * TAFSD-734: the same register for every student action (soft admission,
 * enrolment, leaving, graduation…), chosen several at a time, with the columns
 * switchable between class, class and section, and campus.
 */

/** Every student action the register counts, in the order the picker shows them. */
export const GLANCE_ACTIONS = [
  'ADMITTED',
  'SOFT_ADMISSION',
  'ENROLLED',
  'READMITTED',
  'REINSTATED',
  'TRANSFERRED',
  'PROMOTED',
  'LEFT',
  'EXPELLED',
  'GRADUATED',
] as const;
export type GlanceAction = (typeof GLANCE_ACTIONS)[number];

export const GLANCE_ACTION_LABEL: Record<GlanceAction, string> = {
  ADMITTED: 'Admitted',
  SOFT_ADMISSION: 'Soft admission',
  ENROLLED: 'Enrolled',
  READMITTED: 'Readmitted',
  REINSTATED: 'Reinstated',
  TRANSFERRED: 'Transferred',
  PROMOTED: 'Promoted',
  LEFT: 'Left',
  EXPELLED: 'Expelled',
  GRADUATED: 'Graduated',
};

/** What the columns are. Class by default, as on the front office's register. */
export const GLANCE_COLUMNS = ['class', 'section', 'campus'] as const;
export type GlanceColumns = (typeof GLANCE_COLUMNS)[number];

export interface GlanceClass {
  id: number;
  name: string;
}

export interface GlanceCampus {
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
  /** How many actions are counted (a student can be behind more than one). */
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
export const glanceSectionKey = (
  classId: number | null,
  sectionId: number | null,
) => `s:${classId ?? 'none'}:${sectionId ?? 'none'}`;
export const glanceCampusKey = (campusId: number | null) =>
  `c:${campusId ?? 'none'}`;

/** The column an action falls in. */
export function glanceColumnKey(
  e: Pick<MovementEvent, 'campus_id' | 'class_id' | 'section_id'>,
  columns: GlanceColumns,
): string {
  if (columns === 'campus') return glanceCampusKey(e.campus_id);
  if (columns === 'section')
    return glanceSectionKey(e.class_id, e.section_id ?? null);
  return glanceClassKey(e.class_id);
}

/** "Wed", for a YYYY-MM-DD. */
export const weekday = (date: string) =>
  WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];

/** "Wed 12 Aug 2026". */
export function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return `${weekday(date)} ${d} ${MONTHS[m - 1]} ${y}`;
}

/** The actions counted: the ones chosen, or every action when none are. */
export const glanceActions = (chosen?: GlanceAction[] | null) =>
  chosen?.length ? [...new Set(chosen)] : [...GLANCE_ACTIONS];

export interface GlanceLayout {
  columns?: GlanceColumns;
  /** Class columns: the classes the campuses run, in class order (shown even when empty). */
  classes?: GlanceClass[];
  /** Campus columns: the campuses chosen (shown even when empty). */
  campuses?: GlanceCampus[];
}

/** Class columns: every class given, then any other class an action was in, then "Class not recorded". */
function classColumns(
  events: MovementEvent[],
  classes: GlanceClass[],
): StrengthColumn[] {
  const known = new Map(classes.map((c) => [c.id, c.name]));
  const extra = new Map<number, string>();
  let unrecorded = false;
  for (const e of events) {
    if (e.class_id == null) unrecorded = true;
    else if (!known.has(e.class_id))
      extra.set(e.class_id, e.class_name ?? `Class ${e.class_id}`);
  }
  return [
    ...classes.map((c) => ({ key: glanceClassKey(c.id), label: c.name })),
    ...[...extra]
      .sort(([a], [b]) => a - b)
      .map(([id, name]) => ({ key: glanceClassKey(id), label: name })),
    ...(unrecorded
      ? [{ key: glanceClassKey(null), label: 'Class not recorded' }]
      : []),
  ];
}

/**
 * Section columns: each class and section an action was in ("Jr IV A"),
 * grouped under the class, classes in class order and sections A–Z. Only the
 * sections that had an action, since a section list per campus would be
 * mostly empty columns.
 */
function sectionColumns(
  events: MovementEvent[],
  classes: GlanceClass[],
): StrengthColumn[] {
  const order = new Map(classes.map((c, i) => [c.id, i]));
  const seen = new Map<
    string,
    {
      classId: number | null;
      className: string;
      section: string | null;
    }
  >();
  for (const e of events) {
    const key = glanceSectionKey(e.class_id, e.section_id ?? null);
    if (seen.has(key)) continue;
    seen.set(key, {
      classId: e.class_id,
      className:
        e.class_id == null
          ? 'Class not recorded'
          : (classes.find((c) => c.id === e.class_id)?.name ??
            e.class_name ??
            `Class ${e.class_id}`),
      section: e.section_id == null ? null : (e.section ?? null),
    });
  }
  const rank = (id: number | null) =>
    id == null
      ? Number.MAX_SAFE_INTEGER
      : (order.get(id) ?? classes.length + id);
  return [...seen]
    .sort(
      ([, a], [, b]) =>
        rank(a.classId) - rank(b.classId) ||
        // No section last within its class.
        Number(a.section == null) - Number(b.section == null) ||
        (a.section ?? '').localeCompare(b.section ?? ''),
    )
    .map(([key, s]) => ({
      key,
      label:
        s.classId == null
          ? 'Not recorded'
          : s.section == null
            ? 'No section'
            : s.section.trim(),
      group: s.className,
    }));
}

/** Campus columns: every campus given and any other an action was in, A–Z, then "No campus". */
function campusColumns(
  events: MovementEvent[],
  campuses: GlanceCampus[],
): StrengthColumn[] {
  const names = new Map(campuses.map((c) => [c.id, c.name]));
  let unrecorded = false;
  for (const e of events) {
    if (e.campus_id == null) unrecorded = true;
    else if (!names.has(e.campus_id))
      names.set(e.campus_id, e.campus ?? `Campus ${e.campus_id}`);
  }
  return [
    ...[...names]
      .sort(([, a], [, b]) => a.localeCompare(b))
      .map(([id, name]) => ({ key: glanceCampusKey(id), label: name })),
    ...(unrecorded ? [{ key: glanceCampusKey(null), label: 'No campus' }] : []),
  ];
}

/**
 * The register. Rows: days with at least one of the actions counted, oldest
 * first. Columns: classes (default), class and section, or campuses.
 * Totals per day, per column, and the grand total. Every event passed in is
 * counted: pick the actions before calling.
 */
export function buildGlanceGrid(
  events: MovementEvent[],
  layout: GlanceLayout | GlanceClass[] = {},
): GlanceGrid {
  const l: GlanceLayout = Array.isArray(layout) ? { classes: layout } : layout;
  const mode = l.columns ?? 'class';
  const columns =
    mode === 'campus'
      ? campusColumns(events, l.campuses ?? [])
      : mode === 'section'
        ? sectionColumns(events, l.classes ?? [])
        : classColumns(events, l.classes ?? []);

  const rows = new Map<string, GlanceRow>();
  const totals = { counts: {} as Record<string, number>, total: 0 };
  for (const e of events) {
    const key = glanceDayKey(e.date);
    const row = rows.get(key) ?? {
      key,
      level: 'day' as const,
      date: e.date,
      label: dayLabel(e.date),
      counts: {},
      total: 0,
    };
    const col = glanceColumnKey(e, mode);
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
    student_count: events.length,
  };
}

/** Whether an action is behind a cell (no row: every day; no column: the day's total). */
export function eventInGlanceCell(
  e: MovementEvent,
  cell: { row?: string; column?: string },
  columns: GlanceColumns = 'class',
): boolean {
  if (cell.row && cell.row !== glanceDayKey(e.date)) return false;
  if (cell.column && cell.column !== glanceColumnKey(e, columns)) return false;
  return true;
}
