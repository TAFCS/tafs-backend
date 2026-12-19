/**
 * TAFSD-749: rules for the admission test settings that need no database, kept
 * apart so they are unit-tested on their own.
 */

/** A campus with no rule row tests on these (decision 7 of TAFSD-733). */
export const CAMPUS_RULE_DEFAULTS = {
  min_gap_days: 3,
  test_time: '09:00',
  max_per_saturday: null as number | null,
  instructions_text: null as string | null,
};

export const TEST_TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/**
 * Trim, drop blanks and case-insensitive repeats, keep the order given.
 * "pre-engineering" after "Pre-Engineering" is the same discipline.
 */
export function normaliseDisciplines(
  list: readonly string[] | null | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list ?? []) {
    const name = raw.trim().replace(/\s+/g, ' ');
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** The entry of `list` that names the same discipline as `name`, ignoring case and spaces. */
export function matchDiscipline(
  list: readonly string[],
  name: string,
): string | undefined {
  const key = name.trim().replace(/\s+/g, ' ').toLowerCase();
  return list.find((d) => d.toLowerCase() === key);
}

export type SubjectInput = {
  subject_id: number;
  max_marks: number;
  syllabus_text?: string | null;
  sort?: number;
};

/**
 * Subjects as they will be stored: one row per subject (a repeat is refused, not
 * merged), sort renumbered 0..n-1 in the order given, a blank syllabus null.
 * Returns an error message instead when the list cannot be saved.
 */
export type SubjectRow = {
  subject_id: number;
  max_marks: number;
  syllabus_text: string | null;
  sort: number;
};

export function normaliseSubjects(
  list: readonly SubjectInput[],
): { ok: true; rows: SubjectRow[] } | { ok: false; error: string } {
  const seen = new Set<number>();
  const ordered = list
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (a.s.sort ?? a.i) - (b.s.sort ?? b.i) || a.i - b.i);
  const rows: SubjectRow[] = [];
  for (const { s } of ordered) {
    if (seen.has(s.subject_id))
      return {
        ok: false,
        error:
          'A subject is listed twice. Each subject appears once in a test.',
      };
    seen.add(s.subject_id);
    if (!(s.max_marks > 0))
      return {
        ok: false,
        error: 'Max marks must be more than 0 for every subject.',
      };
    const syllabus = s.syllabus_text?.replace(/\r\n/g, '\n').trim();
    rows.push({
      subject_id: s.subject_id,
      max_marks: s.max_marks,
      syllabus_text: syllabus ? syllabus : null,
      sort: rows.length,
    });
  }
  return { ok: true, rows };
}

/**
 * Discipline rows that must go when the class's discipline list changes: those
 * whose discipline is no longer on the list.
 */
export function orphanedDisciplineRows<T extends { discipline: string | null }>(
  rows: readonly T[],
  disciplines: readonly string[],
): T[] {
  return rows.filter(
    (r) => r.discipline !== null && !matchDiscipline(disciplines, r.discipline),
  );
}

export type SetupState = {
  result_mode: string;
  pass_mark: number | null;
  disciplines: string[];
  subjects: { name: string; max_marks: number; syllabus: string | null }[];
};

/** One line for the activity log: what changed between two states of a setup. */
export function describeSetupChange(
  before: SetupState | null,
  after: SetupState,
): string {
  const subj = (s: { name: string; max_marks: number }) =>
    `${s.name} ${s.max_marks}`;
  if (!before) {
    return (
      [
        `Set up: ${after.result_mode === 'MARKS' ? 'marks' : 'pass/fail only'}`,
        after.pass_mark != null ? `pass mark ${after.pass_mark}%` : null,
        `subjects ${after.subjects.map(subj).join(', ') || 'none'}`,
        after.disciplines.length
          ? `disciplines ${after.disciplines.join(', ')}`
          : null,
      ]
        .filter(Boolean)
        .join('; ') + '.'
    );
  }
  const parts: string[] = [];
  if (before.result_mode !== after.result_mode)
    parts.push(`result mode ${before.result_mode} → ${after.result_mode}`);
  if (before.pass_mark !== after.pass_mark)
    parts.push(
      `pass mark ${before.pass_mark ?? '—'} → ${after.pass_mark ?? '—'}`,
    );
  if (before.disciplines.join('|') !== after.disciplines.join('|')) {
    parts.push(
      `disciplines ${before.disciplines.join(', ') || '—'} → ${after.disciplines.join(', ') || '—'}`,
    );
  }
  const b = new Map(before.subjects.map((s) => [s.name, s]));
  const a = new Map(after.subjects.map((s) => [s.name, s]));
  const added = after.subjects.filter((s) => !b.has(s.name)).map(subj);
  const removed = before.subjects
    .filter((s) => !a.has(s.name))
    .map((s) => s.name);
  const marks = after.subjects
    .filter((s) => b.has(s.name) && b.get(s.name)!.max_marks !== s.max_marks)
    .map((s) => `${s.name} ${b.get(s.name)!.max_marks} → ${s.max_marks}`);
  const syllabus = after.subjects
    .filter((s) => b.has(s.name) && b.get(s.name)!.syllabus !== s.syllabus)
    .map((s) => s.name);
  if (added.length) parts.push(`added ${added.join(', ')}`);
  if (removed.length) parts.push(`removed ${removed.join(', ')}`);
  if (marks.length) parts.push(`max marks ${marks.join(', ')}`);
  const order = (l: { name: string }[]) =>
    l
      .filter((s) => a.has(s.name) && b.has(s.name))
      .map((s) => s.name)
      .join('|');
  if (order(before.subjects) !== order(after.subjects))
    parts.push('subjects reordered');
  if (syllabus.length) parts.push(`syllabus edited for ${syllabus.join(', ')}`);
  return parts.length ? parts.join('; ') + '.' : 'Saved with no changes.';
}
