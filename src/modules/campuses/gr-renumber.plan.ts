/**
 * TAFSD-665: the K-series G.R. renumber, as a pure plan. `scripts/tafsd-665-renumber-gr.ts`
 * builds the preview from it (read-only) and applies exactly what it returns.
 *
 * Agreed in #kaam-waam (105), 3–5 Dec:
 *  - every student keeps their number and only the prefix changes (Johar 6581 → K-1-6581,
 *    KF-A12 → K-4-12, A-N45 → K-3-45, A-505 → K-2-505), with no zero-padding;
 *  - everyone is renumbered: enrolled, left, graduated, expelled;
 *  - TAFSAL (K-2) is a sub-campus of Johar reached through the classes it covers (AS, A2).
 *
 * A G.R. belongs to the series its legacy prefix says (`A-` = the A-Level series, served by the
 * sub-campus that covers A-Level classes; otherwise the campus's own). The student's class is
 * cross-checked against that and any disagreement is flagged, not silently moved.
 */

export type RenumberCampus = {
  id: number;
  code: string;
  name: string;
  /** The legacy non-A-Level prefix ('' = digits only, 'KF-A', 'A-N'). */
  legacyPrefix: string;
  /** The K-series prefix this campus gets, e.g. 'K-1-'. */
  targetPrefix: string;
  subCampuses: Array<{
    id: number;
    code: string;
    name: string;
    /** Its own target prefix, or null to inherit the campus's. */
    targetPrefix: string | null;
    classIds: number[];
    /** Covers at least one A-Level class: legacy `A-` G.R.s of this campus move here. */
    coversALevel: boolean;
  }>;
};

export type RenumberStudent = {
  cc: number;
  full_name: string;
  status: string;
  campus_id: number | null;
  /** class_id, or the class they graduated from. */
  class_id: number | null;
  class_label: string | null;
  gr_number: string | null;
};

export type RenumberFlag =
  | 'NO_GR'
  | 'NO_CAMPUS'
  | 'UNRECOGNISED'
  | 'CLASS_MISMATCH'
  | 'DUPLICATE';

export type RenumberRow = {
  cc: number;
  full_name: string;
  status: string;
  campus_id: number | null;
  campus_code: string | null;
  class_label: string | null;
  old_gr: string | null;
  new_gr: string | null;
  /** 'GEJ', 'TAFSAL', … : the campus or sub-campus whose series it lands in. */
  series: string | null;
  flags: RenumberFlag[];
  note: string | null;
};

export type SeriesSummary = {
  series: string;
  name: string;
  prefix: string;
  count: number;
  min: number | null;
  max: number | null;
  /** What the next new admission in this series gets. */
  next: string;
};

export type RenumberPlan = {
  rows: RenumberRow[];
  changes: Array<{ cc: number; old_gr: string; new_gr: string }>;
  series: SeriesSummary[];
  flagged: RenumberRow[];
  blocking: RenumberRow[];
};

/** Parse a legacy G.R. on a campus: which series it is in and its number. */
export function parseLegacyGr(
  gr: string,
  legacyPrefix: string,
): { aLevel: boolean; num: number } | null {
  const t = gr.trim();
  const a = t.match(/^A-(\d+)$/i);
  if (a) return { aLevel: true, num: parseInt(a[1], 10) };
  if (legacyPrefix === '') {
    return /^\d+$/.test(t) ? { aLevel: false, num: parseInt(t, 10) } : null;
  }
  const m = t.match(/^(.*?)(\d+)$/);
  if (!m) return null;
  const clean = (x: string) => x.replace(/[-\s]/g, '').toUpperCase();
  if (clean(m[1]) !== clean(legacyPrefix)) return null;
  return { aLevel: false, num: parseInt(m[2], 10) };
}

export function planGrRenumber(
  campuses: RenumberCampus[],
  students: RenumberStudent[],
): RenumberPlan {
  const byId = new Map(campuses.map((c) => [c.id, c]));

  const seriesOf = (
    c: RenumberCampus,
    sub: RenumberCampus['subCampuses'][number] | null,
  ) => ({
    key: sub && sub.targetPrefix ? sub.code : c.code,
    name: sub && sub.targetPrefix ? sub.name : c.name,
    prefix: (sub?.targetPrefix ?? null) || c.targetPrefix,
  });

  const rows: RenumberRow[] = students
    .slice()
    .sort((a, b) => a.cc - b.cc)
    .map((s) => {
      const c = s.campus_id != null ? byId.get(s.campus_id) : undefined;
      const base: RenumberRow = {
        cc: s.cc,
        full_name: s.full_name,
        status: s.status,
        campus_id: s.campus_id,
        campus_code: c?.code ?? null,
        class_label: s.class_label,
        old_gr: s.gr_number?.trim() || null,
        new_gr: null,
        series: null,
        flags: [],
        note: null,
      };
      if (!base.old_gr)
        return {
          ...base,
          flags: ['NO_GR'],
          note: 'No G.R. yet; it gets one in the new series when enrolled.',
        };
      if (!c)
        return {
          ...base,
          flags: ['NO_CAMPUS'],
          note: 'No campus, so no series.',
        };

      const parsed = parseLegacyGr(base.old_gr, c.legacyPrefix);
      if (!parsed) {
        return {
          ...base,
          flags: ['UNRECOGNISED'],
          note: `"${base.old_gr}" is not a ${c.legacyPrefix || 'digits-only'} or A- G.R.; left unchanged.`,
        };
      }

      const aLevelSub = parsed.aLevel
        ? (c.subCampuses.find((x) => x.coversALevel) ?? null)
        : null;
      const series = seriesOf(c, aLevelSub);
      const row: RenumberRow = {
        ...base,
        new_gr: `${series.prefix}${parsed.num}`,
        series: series.key,
      };

      // Cross-check against the class.
      const classSub =
        s.class_id != null
          ? (c.subCampuses.find((x) => x.classIds.includes(s.class_id!)) ??
            null)
          : null;
      const byClass = seriesOf(c, classSub);
      if (s.class_id != null && byClass.prefix !== series.prefix) {
        row.flags.push('CLASS_MISMATCH');
        row.note = `Class ${s.class_label ?? s.class_id} is in the ${byClass.name} series (${byClass.prefix}) but the G.R. is ${parsed.aLevel ? 'A-Level' : "the campus's"}; kept in ${series.prefix}.`;
      }
      return row;
    });

  // Duplicates: two students landing on the same new G.R.
  const seen = new Map<string, RenumberRow[]>();
  for (const r of rows) {
    if (!r.new_gr) continue;
    const k = r.new_gr.toUpperCase();
    if (!seen.has(k)) seen.set(k, []);
    seen.get(k)!.push(r);
  }
  for (const group of seen.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      r.flags.push('DUPLICATE');
      r.note = `${r.new_gr} would be shared by CC ${group.map((g) => g.cc).join(', ')}.`;
    }
  }

  // Series summary, including the next number for new admissions.
  const summary = new Map<string, SeriesSummary>();
  for (const c of campuses) {
    const all = [
      seriesOf(c, null),
      ...c.subCampuses.filter((x) => x.targetPrefix).map((x) => seriesOf(c, x)),
    ];
    for (const s of all) {
      if (!summary.has(s.prefix))
        summary.set(s.prefix, {
          series: s.key,
          name: s.name,
          prefix: s.prefix,
          count: 0,
          min: null,
          max: null,
          next: '',
        });
    }
  }
  for (const r of rows) {
    if (!r.new_gr || !r.series) continue;
    const s = [...summary.values()].find((x) => x.series === r.series);
    if (!s) continue;
    const n = parseInt(r.new_gr.slice(s.prefix.length), 10);
    s.count++;
    s.min = s.min == null ? n : Math.min(s.min, n);
    s.max = s.max == null ? n : Math.max(s.max, n);
  }
  for (const s of summary.values()) s.next = `${s.prefix}${(s.max ?? 0) + 1}`;

  const changes = rows
    .filter(
      (r) =>
        r.new_gr &&
        r.old_gr &&
        r.new_gr !== r.old_gr &&
        !r.flags.includes('DUPLICATE'),
    )
    .map((r) => ({ cc: r.cc, old_gr: r.old_gr!, new_gr: r.new_gr! }));

  return {
    rows,
    changes,
    series: [...summary.values()].sort((a, b) =>
      a.prefix.localeCompare(b.prefix, undefined, { numeric: true }),
    ),
    flagged: rows.filter((r) => r.flags.length),
    blocking: rows.filter((r) => r.flags.includes('DUPLICATE')),
  };
}
