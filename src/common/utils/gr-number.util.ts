import { PrismaService } from '../../../prisma/prisma.service';

/**
 * TAFSD-672 / TAFSD-665: student G.R. series.
 *
 * A campus (`campuses.gr_prefix`) or one of its sub-campuses (`sub_campuses.gr_prefix`, reached
 * through the classes it covers) can configure a series prefix such as "K-1-"; G.R.s are then
 * `<prefix><digits>` and numbered across every student holding that prefix. While no prefix is
 * configured for a student's campus/sub-campus, the legacy hardcoded series below still applies
 * (Johar digits only, KF-A, A-N, A- for A-Level), unchanged.
 */
export const GR_PREFIX_RE = /^[A-Z0-9]+(?:-[A-Z0-9]+)*-$/;

export type GrSeries = {
  /** What a G.R. in this series starts with ('' = digits only). */
  prefix: string;
  mode: 'CONFIGURED' | 'LEGACY';
  /** Where the prefix comes from: a sub-campus (own or inherited), the campus, or the legacy map. */
  source: 'SUB_CAMPUS' | 'CAMPUS' | 'LEGACY';
  subCampus: { id: number; name: string } | null;
  campusId: number;
  campusName: string;
  isALevel: boolean;
};

type SeriesCampusRow = {
  id: number;
  campus_name: string;
  gr_prefix: string | null;
  sub_campuses: Array<{
    id: number;
    name: string;
    gr_prefix: string | null;
    sub_campus_classes: Array<{
      class_id: number;
      classes: { academic_system: string };
    }>;
  }>;
};

export const SERIES_CAMPUS_SELECT = {
  id: true,
  campus_name: true,
  gr_prefix: true,
  sub_campuses: {
    where: { is_active: true },
    select: {
      id: true,
      name: true,
      gr_prefix: true,
      sub_campus_classes: {
        select: {
          class_id: true,
          classes: { select: { academic_system: true } },
        },
      },
    },
  },
} as const;

/** Pure: the series a student of `campus` in `classId` belongs to. */
export function seriesForCampusRow(
  campus: SeriesCampusRow,
  opts: { classId?: number | null; isALevel?: boolean } = {},
): GrSeries {
  const isALevel = !!opts.isALevel;
  const subs = campus.sub_campuses ?? [];
  let sub = opts.classId
    ? subs.find((s) =>
        s.sub_campus_classes.some((c) => c.class_id === opts.classId),
      )
    : undefined;
  // No class known yet (e.g. an admission before placement): an A-Level student goes to the
  // sub-campus that covers A-Level classes, if there is one.
  if (!sub && !opts.classId && isALevel) {
    sub = subs.find((s) =>
      s.sub_campus_classes.some((c) =>
        /a-?level/i.test(c.classes.academic_system),
      ),
    );
  }
  const configured = sub?.gr_prefix ?? campus.gr_prefix ?? null;
  if (configured) {
    return {
      prefix: configured,
      mode: 'CONFIGURED',
      source: sub ? 'SUB_CAMPUS' : 'CAMPUS',
      subCampus: sub ? { id: sub.id, name: sub.name } : null,
      campusId: campus.id,
      campusName: campus.campus_name,
      isALevel,
    };
  }
  return {
    prefix: studentGrPrefixForCampus(campus.campus_name, campus.id, isALevel),
    mode: 'LEGACY',
    source: 'LEGACY',
    subCampus: sub ? { id: sub.id, name: sub.name } : null,
    campusId: campus.id,
    campusName: campus.campus_name,
    isALevel,
  };
}

/** The G.R. series for a student of this campus and class. Null when the campus doesn't exist. */
export async function resolveGrSeries(
  prisma: any,
  campusId: number | null | undefined,
  opts: { classId?: number | null; isALevel?: boolean } = {},
): Promise<GrSeries | null> {
  if (!campusId) return null;
  const campus = (await prisma.campuses.findUnique({
    where: { id: campusId },
    select: SERIES_CAMPUS_SELECT,
  })) as SeriesCampusRow | null;
  if (!campus) return null;
  return seriesForCampusRow({ ...campus, id: campusId }, opts);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The number of a G.R. in a configured series, or null if it isn't `<prefix><digits>`. */
export function configuredGrNumber(prefix: string, gr: string): number | null {
  const m = gr.trim().match(new RegExp(`^${escapeRe(prefix)}(\\d+)$`, 'i'));
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

/** Every G.R. currently in a configured series (any campus: the prefix is the series). */
async function loadConfiguredSeries(
  prisma: any,
  prefix: string,
): Promise<{ maxNum: number; minNum: number | null; existing: Set<string> }> {
  const rows: Array<{ gr_number: string | null }> =
    await prisma.students.findMany({
      where: {
        deleted_at: null,
        gr_number: { startsWith: prefix, mode: 'insensitive' },
      },
      select: { gr_number: true },
    });
  const existing = new Set<string>();
  let maxNum = 0;
  let minNum: number | null = null;
  for (const r of rows) {
    if (!r.gr_number) continue;
    const n = configuredGrNumber(prefix, r.gr_number);
    if (n == null) continue;
    existing.add(`${prefix}${n}`);
    if (n > maxNum) maxNum = n;
    if (minNum == null || n < minNum) minNum = n;
  }
  return { maxNum, minNum, existing };
}

/** User-facing error for a G.R. that doesn't fit `series`, or null. */
export function grFormatErrorForSeries(
  series: GrSeries,
  grNumber: string,
): string | null {
  if (series.mode === 'LEGACY') {
    return studentGrFormatError(
      grNumber,
      series.campusName,
      series.campusId,
      series.isALevel,
    );
  }
  const gr = grNumber.trim();
  if (!gr) return 'GR number is required';
  if (configuredGrNumber(series.prefix, gr) == null) {
    const where = series.subCampus ? series.subCampus.name : series.campusName;
    return `GR must be ${series.prefix} followed by digits for ${where} (e.g. ${series.prefix}1234).`;
  }
  return null;
}

/** The numeric part of `gr` within `series`, or null if it isn't in the series. */
export function grNumberInSeries(series: GrSeries, gr: string): number | null {
  if (series.mode === 'LEGACY')
    return grNumericInSeries(
      gr,
      series.campusName,
      series.campusId,
      series.isALevel,
    );
  return configuredGrNumber(series.prefix, gr);
}

/** `gr` as stored: digits (or a loosely typed prefix) become `<prefix><digits>`. */
export function normalizeGrForSeries(series: GrSeries, rawGr: string): string {
  const trimmed = rawGr.trim();
  if (series.mode === 'LEGACY' || !trimmed) return trimmed;
  if (/^\d+$/.test(trimmed)) return `${series.prefix}${parseInt(trimmed, 10)}`;
  const n = configuredGrNumber(series.prefix, trimmed);
  if (n != null) return `${series.prefix}${n}`;
  const clean = (x: string) => x.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const cp = clean(series.prefix);
  const ct = clean(trimmed);
  if (ct.startsWith(cp) && /^\d+$/.test(ct.slice(cp.length))) {
    return `${series.prefix}${parseInt(ct.slice(cp.length), 10)}`;
  }
  return trimmed;
}

/** Next N G.R.s in a series, skipping any in `reserved`. */
export async function allocateInSeries(
  prisma: any,
  series: GrSeries,
  count: number,
  reserved?: Set<string>,
): Promise<string[]> {
  if (count <= 0) return [];
  if (series.mode === 'LEGACY') {
    const out: string[] = [];
    const taken = new Set(reserved ?? []);
    const { defaultPrefix, maxNum, existing } = await loadCampusGrSeries(
      prisma,
      series.campusId,
      series.isALevel,
    );
    let next = maxNum + 1;
    while (out.length < count) {
      const c = `${defaultPrefix}${next++}`;
      if (existing.has(c) || taken.has(c)) continue;
      taken.add(c);
      out.push(c);
    }
    return out;
  }
  const { maxNum, existing } = await loadConfiguredSeries(
    prisma,
    series.prefix,
  );
  const out: string[] = [];
  let next = maxNum + 1;
  while (out.length < count) {
    const c = `${series.prefix}${next++}`;
    if (existing.has(c) || reserved?.has(c)) continue;
    out.push(c);
  }
  return out;
}

/** Lowest G.R. in the series, or null. */
export async function minGrInSeries(
  prisma: any,
  series: GrSeries,
): Promise<string | null> {
  if (series.mode === 'LEGACY')
    return legacyMinGr(prisma, series.campusId, series.isALevel);
  const { minNum } = await loadConfiguredSeries(prisma, series.prefix);
  return minNum == null ? null : `${series.prefix}${minNum}`;
}

/** Employee HR codes use campuses.campus_prefix (GEJ, GKF, …) — never for student G.R. */
const EMPLOYEE_CAMPUS_PREFIXES = new Set(['GEJ', 'GKF', 'NNN']);

function getPrefixByCampusName(name: string, campusId: number): string {
  const uname = name.toUpperCase();
  if (uname.includes('KANEEZ FATIMA') || campusId === 2) return 'KF-A';
  if (uname.includes('NORTH NAZIMABAD') || campusId === 3) return 'A-N';
  return '';
}

/**
 * Student G.R. prefix from campus name/id only (sync). Not employee `campus_prefix`.
 */
export function studentGrPrefixForCampus(
  campusName: string | undefined | null,
  campusId: number | null | undefined,
  isALevel = false,
): string {
  if (isALevel) return 'A-';
  if (!campusName || campusId == null) return '';
  return getPrefixByCampusName(campusName, campusId);
}

/** Returns a user-facing error, or null if the GR fits this campus's student series. */
export function studentGrFormatError(
  grNumber: string,
  campusName: string | undefined | null,
  campusId: number | null | undefined,
  isALevel: boolean,
): string | null {
  const gr = grNumber.trim();
  if (!gr) return 'GR number is required';

  const prefix = studentGrPrefixForCampus(campusName, campusId, isALevel);

  if (isALevel) {
    if (/^A-\d+$/i.test(gr)) return null;
    if (/^\d+$/.test(gr)) return null;
    return 'A-Level GR must be A-<number> or digits only (formatted as A-<number>).';
  }

  if (prefix === '') {
    if (/^\d+$/.test(gr)) return null;
    const letters = gr.replace(/[\d-]/g, '').toUpperCase();
    if (EMPLOYEE_CAMPUS_PREFIXES.has(letters) || /^GEJ/i.test(gr)) {
      return 'This looks like an employee code prefix (GEJ). Johar campus student GR is numeric only (e.g. 6581).';
    }
    return 'This campus uses numeric GR numbers only (no letter prefix).';
  }

  const cleanPrefix = prefix.replace(/[-\s]/g, '').toUpperCase();
  const cleanGr = gr.replace(/[-\s]/g, '').toUpperCase();
  if (!cleanGr.startsWith(cleanPrefix)) {
    return `GR must start with ${prefix} for this campus.`;
  }
  const tail = cleanGr.slice(cleanPrefix.length);
  if (!/^\d+$/.test(tail)) {
    return `GR must be ${prefix} followed by digits.`;
  }
  return null;
}

/**
 * Helper to determine whether an academic system or grade string corresponds to A-Levels.
 */
export function checkIsALevel(
  academicSystem?: string | null,
  requestedGrade?: string | null,
  hasALevelDetails?: boolean,
): boolean {
  if (hasALevelDetails) return true;

  const sys = (academicSystem || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const gr = (requestedGrade || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  if (sys.includes('alevel')) return true;

  const aLevelGradeKeys = [
    'a1',
    'a2',
    'as',
    'alevel',
    'alevels',
    'xia',
    'xiia',
  ];
  if (
    aLevelGradeKeys.some(
      (key) =>
        gr === key ||
        gr.startsWith('a1') ||
        gr.startsWith('a2') ||
        gr.startsWith('as') ||
        gr.includes('alevel'),
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Student G.R. prefix for a campus (KF-A / A-N / A- / '' for Johar).
 * Do not use `campuses.campus_prefix` here — that field is for employee codes (e.g. GEJ).
 */
export async function resolveCampusGrPrefix(
  prisma: any,
  campusId: number | null,
  isALevel = false,
  classId?: number | null,
): Promise<string> {
  if (!campusId) return '';
  const series = await resolveGrSeries(prisma, campusId, { classId, isALevel });
  if (series?.mode === 'CONFIGURED') return series.prefix;
  if (isALevel) return 'A-';
  const campus = await prisma.campuses.findUnique({
    where: { id: campusId },
    select: { campus_name: true },
  });
  if (!campus) return '';
  return getPrefixByCampusName(campus.campus_name, campusId);
}

/**
 * Format a raw G.R. number string with the appropriate campus prefix.
 * e.g., for Kaneez Fatima (prefix "KF-A"):
 *   - "1234" -> "KF-A1234"
 *   - "kf-a1234" -> "KF-A1234"
 *   - "KF-A1234" -> "KF-A1234"
 * e.g., for A-Levels (prefix "A-"):
 *   - "1234" -> "A-1234"
 *   - "a1234" -> "A-1234"
 *   - "A-1234" -> "A-1234"
 */
export async function formatGrNumberWithPrefix(
  prisma: any,
  campusId: number | null,
  rawGr: string | null | undefined,
  isALevel = false,
  classId?: number | null,
): Promise<string> {
  const trimmed = rawGr?.trim();
  if (!trimmed) return '';
  if (!campusId) return trimmed;
  const series = await resolveGrSeries(prisma, campusId, { classId, isALevel });
  if (series?.mode === 'CONFIGURED')
    return normalizeGrForSeries(series, trimmed);

  const prefix = await resolveCampusGrPrefix(prisma, campusId, isALevel);
  if (!prefix) return trimmed;

  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const cleanTrimmed = trimmed.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

  // Handle A-Level GRs (e.g. A-1234, A1234, a1234, a-1234)
  if (isALevel) {
    const aMatch = trimmed.match(/^(?:a-?)?(\d+)$/i);
    if (aMatch) {
      return `A-${aMatch[1]}`;
    }
  }

  // If already starts with the prefix (with or without hyphens/spaces)
  if (cleanTrimmed.startsWith(cleanPrefix)) {
    const digits = cleanTrimmed.slice(cleanPrefix.length);
    if (/^\d+$/.test(digits)) {
      return `${prefix}${digits}`;
    }
  }

  // If input is purely numeric digits (e.g. "1234"), prepend campus/level prefix
  if (/^\d+$/.test(trimmed)) {
    return `${prefix}${trimmed}`;
  }

  return trimmed;
}

function resolveDefaultPrefix(
  isALevel: boolean,
  campus: { campus_name: string } | null,
  campusId: number,
): string {
  if (isALevel) return 'A-';
  if (!campus) return '';
  return getPrefixByCampusName(campus.campus_name, campusId);
}

export function grNumericInSeries(
  gr: string,
  campusName: string | undefined | null,
  campusId: number | null | undefined,
  isALevel: boolean,
): number | null {
  const defaultPrefix = studentGrPrefixForCampus(
    campusName,
    campusId,
    isALevel,
  );
  return parseMatchingGrNumber(gr, defaultPrefix, isALevel);
}

function parseMatchingGrNumber(
  gr: string,
  defaultPrefix: string,
  isALevel: boolean,
): number | null {
  const match = gr.match(/^(.*?)([0-9]+)$/);
  if (match) {
    const prefix = match[1];
    const num = parseInt(match[2], 10);
    const isThisGrALevel = prefix === 'A-';
    if (isThisGrALevel !== isALevel) return null;
    if (prefix !== defaultPrefix) return null;
    return Number.isFinite(num) ? num : null;
  }
  if (!isALevel && defaultPrefix === '') {
    const num = parseInt(gr, 10);
    return !isNaN(num) ? num : null;
  }
  return null;
}

/**
 * Load campus GR series once: max numeric value + set of existing GRs in that series.
 */
async function loadCampusGrSeries(
  prisma: PrismaService,
  campusId: number,
  isALevel: boolean,
): Promise<{ defaultPrefix: string; maxNum: number; existing: Set<string> }> {
  const campus = await prisma.campuses.findUnique({
    where: { id: campusId },
    select: { campus_name: true },
  });
  const defaultPrefix = resolveDefaultPrefix(isALevel, campus, campusId);

  const students = await prisma.students.findMany({
    where: {
      campus_id: campusId,
      deleted_at: null,
      ...(isALevel
        ? { gr_number: { startsWith: 'A-' } }
        : defaultPrefix
          ? { gr_number: { startsWith: defaultPrefix } }
          : { gr_number: { not: null } }),
    },
    select: { gr_number: true },
  });

  const existing = new Set<string>();
  let maxNum = 0;

  for (const s of students) {
    if (!s.gr_number) continue;
    existing.add(s.gr_number);
    const num = parseMatchingGrNumber(s.gr_number, defaultPrefix, isALevel);
    if (num != null && num > maxNum) maxNum = num;
  }

  return { defaultPrefix, maxNum, existing };
}

/**
 * Returns the next available GR for a campus/level.
 * Pass `reserved` to avoid duplicates within the same batch (e.g. bulk promotion).
 */
export async function computeNextGrNumber(
  prisma: PrismaService,
  campusId: number | null,
  isALevel = false,
  reserved?: Set<string>,
  classId?: number | null,
): Promise<string> {
  if (!campusId) return '1';
  const series = await resolveGrSeries(prisma, campusId, { classId, isALevel });
  if (series?.mode === 'CONFIGURED')
    return (await allocateInSeries(prisma, series, 1, reserved))[0];

  const { defaultPrefix, maxNum, existing } = await loadCampusGrSeries(
    prisma,
    campusId,
    isALevel,
  );

  let nextNum = maxNum + 1;
  let finalGr = `${defaultPrefix}${nextNum}`;

  while (existing.has(finalGr) || reserved?.has(finalGr)) {
    nextNum++;
    finalGr = `${defaultPrefix}${nextNum}`;
  }

  return finalGr;
}

/** Allocate the next N sequential GR numbers for a campus (e.g. A-101, A-102, …). */
export async function allocateSequentialGrNumbers(
  prisma: PrismaService,
  campusId: number | null,
  count: number,
  isALevel: boolean,
  classId?: number | null,
): Promise<string[]> {
  if (count <= 0) return [];
  if (!campusId) {
    return Array.from({ length: count }, (_, i) => String(i + 1));
  }
  const series = await resolveGrSeries(prisma, campusId, { classId, isALevel });
  if (series?.mode === 'CONFIGURED')
    return allocateInSeries(prisma, series, count);

  const { defaultPrefix, maxNum, existing } = await loadCampusGrSeries(
    prisma,
    campusId,
    isALevel,
  );

  const result: string[] = [];
  let nextNum = maxNum + 1;

  while (result.length < count) {
    const candidate = `${defaultPrefix}${nextNum}`;
    nextNum++;
    if (existing.has(candidate)) continue;
    existing.add(candidate);
    result.push(candidate);
  }

  return result;
}

/** Lowest GR in the campus/level series (ignores employee-prefixed mistaken rows). */
export async function computeMinGrInSeries(
  prisma: PrismaService,
  campusId: number | null,
  isALevel = false,
  classId?: number | null,
): Promise<string | null> {
  if (!campusId) return null;
  const series = await resolveGrSeries(prisma, campusId, { classId, isALevel });
  if (series?.mode === 'CONFIGURED') return minGrInSeries(prisma, series);
  return legacyMinGr(prisma, campusId, isALevel);
}

async function legacyMinGr(
  prisma: any,
  campusId: number,
  isALevel: boolean,
): Promise<string | null> {
  const { defaultPrefix } = await loadCampusGrSeries(
    prisma,
    campusId,
    isALevel,
  );
  const students = await prisma.students.findMany({
    where: { campus_id: campusId, gr_number: { not: null }, deleted_at: null },
    select: { gr_number: true },
  });

  let minNum = Infinity;
  let minGrStr: string | null = null;
  for (const s of students) {
    if (!s.gr_number) continue;
    const num = parseMatchingGrNumber(s.gr_number, defaultPrefix, isALevel);
    if (num != null && num < minNum) {
      minNum = num;
      minGrStr = s.gr_number;
    }
  }
  return minGrStr;
}
