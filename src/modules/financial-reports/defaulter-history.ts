/**
 * TAFSD-675: the Defaulters list as it stood on a past day.
 *
 * Who counts as a defaulter comes from CURRENT voucher status plus
 * voucher_arrear_surcharges (see defaulter-core / defaulter-severity), and
 * reversed deposits and vouchers are hard-deleted. So yesterday's list can't
 * be rebuilt from today's data: it is captured once a day into
 * `defaulter_snapshots` (nightly cron), and was backfilled from the DB
 * backups for the days before the cron existed.
 *
 * Everything here is pure except buildDefaulterSnapshotRows, which takes the
 * Prisma client as an argument so the backfill script can run it against a
 * restored backup.
 */
import { student_status, type PrismaClient } from '@prisma/client';
import { calendarYearOf, termOfHead } from '../../common/utils/academic-labels';
import {
  EMPTY_MONEY,
  loadDefaulterEligibility,
  loadDefaulterMoney,
  type DefaulterCategory,
} from './defaulter-core';
import { bandForMonthsBehind, type SeverityBand } from './defaulter-severity';

/** One student on one day's list — the `Row` of the API contract. */
export type DefaulterSnapshotRow = {
  student_id: number;
  gr_number: string | null;
  student_name: string;
  family_id: number | null;
  campus_id: number | null;
  campus: string;
  class_id: number | null;
  class_name: string;
  section_id: number | null;
  section: string;
  segment_id: number | null;
  student_status: string | null;
  category: DefaulterCategory;
  months_behind: number;
  /** "YYYY-MM", ascending. */
  arrear_months: string[];
  arrears_outstanding: number;
  /** Late payment surcharge still owed (charged - paid, waived excluded). */
  lps: number;
  severity: SeverityBand;
};

export type DefaulterChange = {
  student_id: number;
  gr_number: string | null;
  student_name: string;
  campus: string;
  class_name: string;
  section: string;
  from: DefaulterSnapshotRow | null;
  to: DefaulterSnapshotRow | null;
  arrears_change: number;
  months_change: number;
};

export type DefaulterComparison = {
  became: DefaulterChange[];
  cleared: DefaulterChange[];
  changed: DefaulterChange[];
  totals: { became: number; cleared: number; changed: number; net_arrears_change: number };
};

/** Filters a stored row can answer on its own. */
export type SnapshotRowFilters = {
  campus_id?: number[];
  class_id?: number[];
  section_id?: number[];
  segment_id?: number[];
  student_status?: string[];
  category?: string[];
  severity?: string[];
  min_months_behind?: number;
  max_months_behind?: number;
  /** Students the caller may see and who pass the filters a row can't answer (fee endowment, …). null = everyone. */
  allowed_student_ids?: ReadonlySet<number> | null;
};

const SNAPSHOT_STUDENT_SELECT = {
  cc: true,
  gr_number: true,
  full_name: true,
  family_id: true,
  status: true,
  campus_id: true,
  class_id: true,
  section_id: true,
  graduated_from_class_id: true,
  campuses: { select: { campus_name: true } },
  classes: { select: { description: true, segment_id: true } },
  graduated_from_class: { select: { description: true } },
  sections: { select: { description: true } },
} as const;

type SnapshotPrisma = Pick<PrismaClient, 'students' | 'classes' | 'vouchers' | '$queryRaw'>;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * "<academic_year>_<month>" ledger keys → "YYYY-MM", resolved with the
 * student's class term exactly as the live strip does.
 */
export function arrearKeysToMonths(
  keys: readonly string[],
  classId: number | null,
  classTerms: ReadonlyMap<number, number>,
): string[] {
  const term = termOfHead(null, { classId, classTerms });
  const out = new Set<string>();
  for (const key of keys) {
    const sep = key.lastIndexOf('_');
    if (sep <= 0) continue;
    const academicYear = key.slice(0, sep);
    const month = Number(key.slice(sep + 1));
    if (!Number.isInteger(month) || month < 1 || month > 12) continue;
    const year = calendarYearOf(month, academicYear, term);
    if (year == null) continue;
    out.add(`${year}-${String(month).padStart(2, '0')}`);
  }
  return [...out].sort();
}

/**
 * The day's whole list: every non-deleted student who is a defaulter as of
 * `today`, whatever their status, campus or class — filters are applied when
 * the list is read. Same eligibility + money as listDefaulters with its
 * default filters (no months range, no severity).
 */
export async function buildDefaulterSnapshotRows(
  prisma: SnapshotPrisma,
  today: string,
): Promise<DefaulterSnapshotRow[]> {
  const students = await prisma.students.findMany({
    where: { deleted_at: null },
    select: SNAPSHOT_STUDENT_SELECT,
  });
  if (students.length === 0) return [];

  const [eligibility, classes] = await Promise.all([
    loadDefaulterEligibility(prisma, students.map((s) => s.cc)),
    prisma.classes.findMany({ select: { id: true, term_start_month: true } }),
  ]);
  const classTerms = new Map(classes.map((c) => [c.id, c.term_start_month ?? 8]));
  const money = await loadDefaulterMoney(prisma, [...eligibility.keys()], today);

  const byCc = new Map(students.map((s) => [s.cc, s]));
  const rows: DefaulterSnapshotRow[] = [];
  for (const elig of eligibility.values()) {
    const s = byCc.get(elig.student_id);
    if (!s) continue;
    const m = money.get(elig.student_id);
    // Same rule as listDefaulters (TAFSD-336): nothing owed, not a defaulter.
    if (!m && elig.lps_outstanding <= 0) continue;
    const graduated = s.status === student_status.GRADUATED;
    const classId = graduated ? s.graduated_from_class_id ?? null : s.class_id ?? null;
    rows.push({
      student_id: s.cc,
      gr_number: s.gr_number,
      student_name: s.full_name,
      family_id: s.family_id,
      campus_id: s.campus_id,
      campus: s.campuses?.campus_name ?? '',
      class_id: classId,
      class_name: (graduated ? s.graduated_from_class?.description : s.classes?.description) ?? '',
      section_id: s.section_id,
      section: s.sections?.description ?? '',
      segment_id: s.classes?.segment_id ?? null,
      student_status: s.status,
      category: elig.category,
      months_behind: elig.months_behind,
      arrear_months: arrearKeysToMonths(elig.arrear_group_keys, classId, classTerms),
      arrears_outstanding: (m ?? EMPTY_MONEY).arrears_outstanding,
      lps: elig.lps_outstanding,
      severity: bandForMonthsBehind(elig.months_behind, elig.category),
    });
  }
  return rows.sort((a, b) => a.student_id - b.student_id);
}

const inList = <T>(list: readonly T[] | undefined, value: T | null | undefined) =>
  !list?.length || (value != null && list.includes(value));

/**
 * One row against the filters. The months range mirrors listDefaulters: under
 * the default (min 1, no max) EXPIRING rows stay; once a range is asked for,
 * a student with no defaulted months is not in it.
 */
export function snapshotRowMatches(row: DefaulterSnapshotRow, f: SnapshotRowFilters): boolean {
  if (f.allowed_student_ids && !f.allowed_student_ids.has(row.student_id)) return false;
  if (!inList(f.campus_id, row.campus_id)) return false;
  if (!inList(f.class_id, row.class_id)) return false;
  if (!inList(f.section_id, row.section_id)) return false;
  if (!inList(f.segment_id, row.segment_id)) return false;
  if (!inList(f.student_status, row.student_status)) return false;
  if (!inList(f.category, row.category)) return false;
  if (!inList(f.severity, row.severity)) return false;
  const min = f.min_months_behind ?? 1;
  if (min > 1 || f.max_months_behind != null) {
    if (row.category === 'EXPIRING') return false;
    if (row.months_behind < min) return false;
    if (f.max_months_behind != null && row.months_behind > f.max_months_behind) return false;
  }
  return true;
}

export function filterSnapshotRows(
  rows: readonly DefaulterSnapshotRow[],
  f: SnapshotRowFilters,
): DefaulterSnapshotRow[] {
  return rows.filter((r) => snapshotRowMatches(r, f));
}

export type SnapshotSortField = 'months_behind' | 'arrears_outstanding' | 'student_name';

/** Worst first by default: most months behind, then most owed, then name. */
export function sortSnapshotRows(
  rows: readonly DefaulterSnapshotRow[],
  sortBy: SnapshotSortField = 'months_behind',
  dir: 'asc' | 'desc' = sortBy === 'student_name' ? 'asc' : 'desc',
): DefaulterSnapshotRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const byName = (a: DefaulterSnapshotRow, b: DefaulterSnapshotRow) =>
    a.student_name.localeCompare(b.student_name) || a.student_id - b.student_id;
  return [...rows].sort((a, b) => {
    if (sortBy === 'student_name') return sign * byName(a, b);
    const primary =
      sortBy === 'months_behind' ? a.months_behind - b.months_behind : a.arrears_outstanding - b.arrears_outstanding;
    if (primary !== 0) return sign * primary;
    const secondary =
      sortBy === 'months_behind' ? a.arrears_outstanding - b.arrears_outstanding : a.months_behind - b.months_behind;
    if (secondary !== 0) return -secondary;
    return byName(a, b);
  });
}

export function snapshotTotals(rows: readonly DefaulterSnapshotRow[]) {
  let arrears = 0;
  let lps = 0;
  for (const r of rows) {
    arrears += r.arrears_outstanding;
    lps += r.lps;
  }
  return { students: rows.length, arrears_outstanding: round2(arrears), lps: round2(lps) };
}

/**
 * Two days' lists → who became a defaulter, who cleared, and whose amount
 * changed. A student is in scope when EITHER side's row passes the filters,
 * so a student who moved class or campus in between is not silently dropped.
 * "Changed" = on both lists with a different amount owed, months behind or
 * category.
 */
export function compareSnapshots(
  fromRows: readonly DefaulterSnapshotRow[],
  toRows: readonly DefaulterSnapshotRow[],
  f: SnapshotRowFilters = {},
): DefaulterComparison {
  const from = new Map(fromRows.map((r) => [r.student_id, r]));
  const to = new Map(toRows.map((r) => [r.student_id, r]));
  const ids = new Set([...from.keys(), ...to.keys()]);
  const became: DefaulterChange[] = [];
  const cleared: DefaulterChange[] = [];
  const changed: DefaulterChange[] = [];
  let net = 0;

  for (const id of ids) {
    const a = from.get(id) ?? null;
    const b = to.get(id) ?? null;
    if (!(a && snapshotRowMatches(a, f)) && !(b && snapshotRowMatches(b, f))) continue;
    const who = b ?? a!;
    const arrearsChange = round2((b?.arrears_outstanding ?? 0) - (a?.arrears_outstanding ?? 0));
    const change: DefaulterChange = {
      student_id: id,
      gr_number: who.gr_number,
      student_name: who.student_name,
      campus: who.campus,
      class_name: who.class_name,
      section: who.section,
      from: a,
      to: b,
      arrears_change: arrearsChange,
      months_change: (b?.months_behind ?? 0) - (a?.months_behind ?? 0),
    };
    if (!a) became.push(change);
    else if (!b) cleared.push(change);
    else if (
      arrearsChange !== 0 ||
      a.months_behind !== b.months_behind ||
      a.category !== b.category
    ) {
      changed.push(change);
    } else continue;
    net += arrearsChange;
  }

  const byName = (x: DefaulterChange, y: DefaulterChange) =>
    x.student_name.localeCompare(y.student_name) || x.student_id - y.student_id;
  became.sort((x, y) => (y.to!.arrears_outstanding - x.to!.arrears_outstanding) || byName(x, y));
  cleared.sort((x, y) => (y.from!.arrears_outstanding - x.from!.arrears_outstanding) || byName(x, y));
  changed.sort((x, y) => Math.abs(y.arrears_change) - Math.abs(x.arrears_change) || byName(x, y));

  return {
    became,
    cleared,
    changed,
    totals: {
      became: became.length,
      cleared: cleared.length,
      changed: changed.length,
      net_arrears_change: round2(net),
    },
  };
}

/** A stored defaulter_snapshots row → the API Row. */
export function rowFromStored(r: {
  student_id: number;
  gr_number: string | null;
  student_name: string;
  family_id: number | null;
  campus_id: number | null;
  campus_name: string | null;
  class_id: number | null;
  class_name: string | null;
  section_id: number | null;
  section_name: string | null;
  segment_id: number | null;
  student_status: string | null;
  category: string;
  months_behind: number;
  arrear_months: string[];
  arrears_outstanding: unknown;
  lps: unknown;
  severity: string;
}): DefaulterSnapshotRow {
  return {
    student_id: r.student_id,
    gr_number: r.gr_number,
    student_name: r.student_name,
    family_id: r.family_id,
    campus_id: r.campus_id,
    campus: r.campus_name ?? '',
    class_id: r.class_id,
    class_name: r.class_name ?? '',
    section_id: r.section_id,
    section: r.section_name ?? '',
    segment_id: r.segment_id,
    student_status: r.student_status,
    category: r.category as DefaulterCategory,
    months_behind: r.months_behind,
    arrear_months: r.arrear_months ?? [],
    arrears_outstanding: round2(Number(r.arrears_outstanding ?? 0)),
    lps: round2(Number(r.lps ?? 0)),
    severity: r.severity as SeverityBand,
  };
}

/** The API Row → a defaulter_snapshots insert. */
export function rowToStored(runId: number, r: DefaulterSnapshotRow) {
  return {
    run_id: runId,
    student_id: r.student_id,
    gr_number: r.gr_number,
    student_name: r.student_name,
    family_id: r.family_id,
    campus_id: r.campus_id,
    campus_name: r.campus || null,
    class_id: r.class_id,
    class_name: r.class_name || null,
    section_id: r.section_id,
    section_name: r.section || null,
    segment_id: r.segment_id,
    student_status: r.student_status,
    category: r.category,
    months_behind: r.months_behind,
    arrear_months: r.arrear_months,
    arrears_outstanding: r.arrears_outstanding,
    lps: r.lps,
    severity: r.severity,
  };
}

/** "YYYY-MM-DD" → the Date Prisma writes into a @db.Date column. */
export function dateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function dateKey(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export type SnapshotSource = 'nightly' | 'backup' | 'manual';

/** The Pakistan-time day of an instant, "YYYY-MM-DD". */
export function pktDateOf(instant: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(instant);
}

/** "15 Nov 2026, 4:00 PM" in Pakistan time. */
export function formatPktTime(instant: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Karachi',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: 'h12',
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toUpperCase()}`;
}

/** An instant floored to the whole minute. */
export function floorToMinute(instant: Date): Date {
  return new Date(Math.floor(instant.getTime() / 60_000) * 60_000);
}

type SnapshotWritePrisma = Pick<PrismaClient, '$transaction'>;

/**
 * Saves one list taken at `takenAt` in a single transaction. Idempotent per
 * taken_at: a re-run (cron retry, resumed backfill) replaces that run's rows
 * instead of adding a second run. The advisory lock keeps two app instances'
 * crons from interleaving on the same instant.
 */
export async function writeDefaulterSnapshot(
  prisma: SnapshotWritePrisma,
  run: { takenAt: Date; source: SnapshotSource; backupKey?: string | null },
  rows: readonly DefaulterSnapshotRow[],
): Promise<{ runId: number; rowCount: number }> {
  const takenAt = floorToMinute(run.takenAt);
  const day = dateOnly(pktDateOf(takenAt));
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(675, ${Math.floor(takenAt.getTime() / 60_000) % 2_000_000_000}::int)`;
      const saved = await tx.defaulter_snapshot_runs.upsert({
        where: { taken_at: takenAt },
        create: {
          snapshot_date: day,
          taken_at: takenAt,
          source: run.source,
          backup_key: run.backupKey ?? null,
          row_count: rows.length,
        },
        update: { source: run.source, backup_key: run.backupKey ?? null, row_count: rows.length, computed_at: new Date() },
        select: { id: true },
      });
      await tx.defaulter_snapshots.deleteMany({ where: { run_id: saved.id } });
      for (let i = 0; i < rows.length; i += 1000) {
        await tx.defaulter_snapshots.createMany({
          data: rows.slice(i, i + 1000).map((r) => rowToStored(saved.id, r)),
        });
      }
      return { runId: saved.id, rowCount: rows.length };
    },
    { timeout: 120_000 },
  );
}
