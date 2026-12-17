/**
 * TAFSD-762: exam runs. Pure rules, no database: which rows a run shows, the
 * added-up marks, where each paper's date comes from, the publish checks and the
 * row matching used by "Copy to classes". The service loads rows and calls these.
 */

export type GradingKind = 'MARKS' | 'GRADES' | 'REMARKS';

export type RunNode = {
  id: number;
  parent_id: number | null;
  name: string;
  grading_kind: GradingKind;
  is_removed: boolean;
  sort_order: number;
  counts_toward_parent: boolean;
  counts_toward_total: boolean;
  excluded_campus_ids: number[];
  /** Subjects' share of the parent, in percent (TAFSD-780 uses it only to suggest Counts as). */
  weight?: number | null;
};

/** counts_as (TAFSD-780): what a paper adds to its parent's total. Null or absent: its own max_marks. */
export type RunItem = { node_id: number; max_marks: number | null; counts_as?: number | null };

/** paper_date is YYYY-MM-DD; times are HH:MM or null. campus_id null = every campus. */
export type RunSlot = {
  node_id: number;
  campus_id: number | null;
  paper_date: string;
  start_time: string | null;
  end_time: string | null;
};

export type SlotSource = 'own' | 'campus' | 'parent';

export type EffectiveSlot = {
  paper_date: string;
  start_time: string | null;
  end_time: string | null;
  /** own: this row's all-campus date. campus: this campus's own date. parent: sits in an ancestor's paper. */
  source: SlotSource;
  /** The row whose paper this is (itself unless source is parent). */
  paper_node_id: number;
};

export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** "08:00" → 480. */
export const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** A slot's times must be HH:MM, and the end after the start when both are given. */
export function slotTimeError(start: string | null | undefined, end: string | null | undefined): string | null {
  if (start != null && !TIME.test(start)) return `Start time "${start}" is not HH:MM.`;
  if (end != null && !TIME.test(end)) return `End time "${end}" is not HH:MM.`;
  if (start && end && minutes(end) <= minutes(start)) return 'The paper must end after it starts.';
  return null;
}

/** Valid calendar date in YYYY-MM-DD. */
export function isDate(s: string) {
  if (!DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

function childrenOf(nodes: RunNode[]) {
  const kids = new Map<number | null, RunNode[]>();
  for (const n of nodes) {
    const list = kids.get(n.parent_id) ?? [];
    list.push(n);
    kids.set(n.parent_id, list);
  }
  for (const list of kids.values()) list.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  return kids;
}

/**
 * Rows the run does not show: removed rows, rows excluded at the campus, and
 * everything under either. campusId null: only removal counts.
 */
export function hiddenIds(nodes: RunNode[], campusId: number | null): Set<number> {
  const kids = childrenOf(nodes);
  const hidden = new Set<number>();
  const walk = (parent: number | null, parentHidden: boolean) => {
    for (const n of kids.get(parent) ?? []) {
      const h = parentHidden || n.is_removed || (campusId != null && n.excluded_campus_ids.includes(campusId));
      if (h) hidden.add(n.id);
      walk(n.id, h);
    }
  };
  walk(null, false);
  return hidden;
}

/** Every row under a node (not the node itself). */
export function descendantIds(nodes: RunNode[], id: number): number[] {
  const kids = childrenOf(nodes);
  const out: number[] = [];
  const walk = (p: number) => {
    for (const k of kids.get(p) ?? []) {
      out.push(k.id);
      walk(k.id);
    }
  };
  walk(id);
  return out;
}

/** The node's ancestors, nearest first. */
export function ancestorIds(nodes: RunNode[], id: number): number[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: number[] = [];
  let cur = byId.get(id)?.parent_id ?? null;
  while (cur != null && !out.includes(cur)) {
    out.push(cur);
    cur = byId.get(cur)?.parent_id ?? null;
  }
  return out;
}

export type RunRow = {
  node_id: number;
  parent_id: number | null;
  depth: number;
  name: string;
  grading_kind: GradingKind;
  ticked: boolean;
  /** The figure stored on this row (only on a lowest ticked MARKS row). */
  max_marks: number | null;
  /** TAFSD-780: what this row adds to its parent's total, when it differs from its max. */
  counts_as: number | null;
  /** True when Counts as can be typed on this row (marks are typed here and it has a ticked parent). */
  counts_as_editable: boolean;
  /**
   * TAFSD-780: on a parent whose ticked parts all have max marks and a Subjects weight,
   * the Counts as each part would get from those weights. Null otherwise, or when already applied.
   */
  weight_suggestion: { node_id: number; counts_as: number }[] | null;
  /** Its marks: the stored figure, or the sum of its ticked children's Counts as. Null: no marks. */
  total: number | null;
  /** True when marks are typed on this row (ticked, MARKS, no ticked children). */
  marks_editable: boolean;
  /** This row's all-campus date, if it has one. */
  own_slot: RunSlot | null;
  /** The chosen campus's own date for this row, if it has one. */
  campus_slot: RunSlot | null;
  effective: EffectiveSlot | null;
};

export type RunView = { rows: RunRow[]; grand_total: number | null; ticked_count: number };

/**
 * The run as one campus (or every campus, campusId null) sees it: visible rows in
 * tree order with their ticks, totals and dates.
 */
export function buildRun(nodes: RunNode[], items: RunItem[], slots: RunSlot[], campusId: number | null): RunView {
  const hidden = hiddenIds(nodes, campusId);
  const kids = childrenOf(nodes.filter((n) => !hidden.has(n.id)));
  const itemBy = new Map(items.map((i) => [i.node_id, i]));
  const ownBy = new Map(slots.filter((s) => s.campus_id == null).map((s) => [s.node_id, s]));
  const campusBy = new Map(campusId == null ? [] : slots.filter((s) => s.campus_id === campusId).map((s) => [s.node_id, s]));
  const rows: RunRow[] = [];

  const isLeaf = (n: RunNode) => itemBy.has(n.id) && n.grading_kind === 'MARKS' && !(kids.get(n.id) ?? []).some((k) => itemBy.has(k.id));
  /** What a ticked row adds to its parent: its Counts as when it is a marked part, else its total. */
  const contribution = (k: RunNode): number | null => {
    const c = itemBy.get(k.id)?.counts_as;
    if (c != null && isLeaf(k)) return c;
    return totalOf(k);
  };
  const totalOf = (n: RunNode): number | null => {
    if (!itemBy.has(n.id)) return null;
    const ticked = (kids.get(n.id) ?? []).filter((k) => itemBy.has(k.id));
    if (ticked.length) {
      let sum: number | null = null;
      for (const k of ticked) {
        if (!k.counts_toward_parent) continue;
        const t = contribution(k);
        if (t != null) sum = (sum ?? 0) + t;
      }
      return sum;
    }
    return n.grading_kind === 'MARKS' ? (itemBy.get(n.id)!.max_marks ?? null) : null;
  };
  const suggestionFor = (n: RunNode): RunRow['weight_suggestion'] => {
    const parts = (kids.get(n.id) ?? []).filter((k) => itemBy.has(k.id) && k.counts_toward_parent);
    if (parts.length < 2 || !parts.every((k) => isLeaf(k) && itemBy.get(k.id)!.max_marks != null && k.weight != null)) return null;
    const sumMax = parts.reduce((a, k) => a + itemBy.get(k.id)!.max_marks!, 0);
    const out = parts.map((k) => ({ node_id: k.id, counts_as: Math.round(((k.weight! / 100) * sumMax) * 100) / 100 }));
    if (out.some((o) => !(o.counts_as > 0))) return null;
    // Already in those proportions (50 / 50 matches weights 50 / 50 whatever the subject's total): nothing to offer.
    const shares = parts.map((k) => itemBy.get(k.id)!.counts_as ?? itemBy.get(k.id)!.max_marks!);
    const sumShares = shares.reduce((a, b) => a + b, 0);
    const sumWeights = parts.reduce((a, k) => a + k.weight!, 0);
    const applied = parts.every((k, i) => Math.abs(shares[i] / sumShares - k.weight! / sumWeights) < 0.0005);
    return applied ? null : out;
  };

  const walk = (parent: number | null, depth: number, inherited: EffectiveSlot | null) => {
    for (const n of kids.get(parent) ?? []) {
      const item = itemBy.get(n.id);
      const own = ownBy.get(n.id) ?? null;
      const camp = campusBy.get(n.id) ?? null;
      const pick = camp ?? own;
      const effective: EffectiveSlot | null = pick
        ? { paper_date: pick.paper_date, start_time: pick.start_time, end_time: pick.end_time, source: camp ? 'campus' : 'own', paper_node_id: n.id }
        : inherited
          ? { ...inherited, source: 'parent' }
          : null;
      const tickedKids = (kids.get(n.id) ?? []).filter((k) => itemBy.has(k.id));
      rows.push({
        node_id: n.id,
        parent_id: n.parent_id,
        depth,
        name: n.name,
        grading_kind: n.grading_kind,
        ticked: !!item,
        max_marks: item?.max_marks ?? null,
        counts_as: item?.counts_as ?? null,
        counts_as_editable: isLeaf(n) && n.parent_id != null && itemBy.has(n.parent_id),
        weight_suggestion: item && tickedKids.length ? suggestionFor(n) : null,
        total: totalOf(n),
        marks_editable: !!item && n.grading_kind === 'MARKS' && tickedKids.length === 0,
        own_slot: own,
        campus_slot: camp,
        effective: item ? effective : null,
      });
      walk(n.id, depth + 1, item ? effective : null);
    }
  };
  walk(null, 0, null);

  let grand: number | null = null;
  for (const r of rows) {
    if (r.depth !== 0 || !r.ticked || r.total == null) continue;
    const n = nodes.find((x) => x.id === r.node_id)!;
    if (!n.counts_toward_total) continue;
    grand = (grand ?? 0) + r.total;
  }
  return { rows, grand_total: grand, ticked_count: rows.filter((r) => r.ticked).length };
}

export type Paper = {
  node_id: number;
  /** "ENGLISH › Computer Practical" for a row with a parent. */
  label: string;
  paper_date: string;
  start_time: string | null;
  end_time: string | null;
  /** Ticked rows under it that sit in this paper. */
  includes: string[];
  total: number | null;
  campus_date: boolean;
};

/** The papers one campus sits: every ticked row with its own date, in date and time order. */
export function papersFor(nodes: RunNode[], items: RunItem[], slots: RunSlot[], campusId: number | null): Paper[] {
  const { rows } = buildRun(nodes, items, slots, campusId);
  const byId = new Map(rows.map((r) => [r.node_id, r]));
  const path = (r: RunRow) => {
    const names = [r.name];
    let p = r.parent_id != null ? byId.get(r.parent_id) : undefined;
    while (p) {
      names.unshift(p.name);
      p = p.parent_id != null ? byId.get(p.parent_id) : undefined;
    }
    return names.join(' › ');
  };
  const papers: Paper[] = [];
  for (const r of rows) {
    if (!r.ticked || !r.effective || r.effective.source === 'parent') continue;
    papers.push({
      node_id: r.node_id,
      label: path(r),
      paper_date: r.effective.paper_date,
      start_time: r.effective.start_time,
      end_time: r.effective.end_time,
      includes: rows.filter((x) => x.node_id !== r.node_id && x.ticked && x.effective?.source === 'parent' && x.effective.paper_node_id === r.node_id).map((x) => x.name),
      total: paperMarks(rows, r.node_id),
      campus_date: r.effective.source === 'campus',
    });
  }
  return papers.sort(
    (a, b) => a.paper_date.localeCompare(b.paper_date) || (a.start_time ?? '').localeCompare(b.start_time ?? '') || a.label.localeCompare(b.label),
  );
}

/**
 * Marks sat in one paper: the marked rows that sit in it (itself, or parts with
 * no date of their own). A subject whose parts all have their own papers has none.
 */
function paperMarks(rows: RunRow[], paperNodeId: number): number | null {
  let sum: number | null = null;
  for (const x of rows) {
    if (!x.ticked || !x.marks_editable || x.max_marks == null || x.effective?.paper_node_id !== paperNodeId) continue;
    sum = (sum ?? 0) + x.max_marks;
  }
  return sum;
}

export type CheckCampus = { id: number; name: string };
export type ClosedDay = { campus_id: number; date: string; label: string };
export type CheckWarning = { code: 'MISSING_MARKS' | 'COUNTS_AS_NO_MARKS' | 'NO_DATE' | 'OVERLAP' | 'SUNDAY' | 'CLOSED_DAY'; message: string; node_id?: number; campus_id?: number | null };
export type CheckResult = { blocked: string[]; warnings: CheckWarning[] };

const fmtDate = (d: string) => {
  const dt = new Date(`${d}T00:00:00Z`);
  return dt.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
};

/**
 * What publishing would let through. Blocked only when nothing is ticked;
 * everything else warns. campuses: those that run this class (none: checked once
 * for every campus, without closed days).
 */
export function checkRun(
  nodes: RunNode[],
  items: RunItem[],
  slots: RunSlot[],
  campuses: CheckCampus[],
  closedDays: ClosedDay[],
): CheckResult {
  const all = buildRun(nodes, items, slots, null);
  const blocked: string[] = [];
  const warnings: CheckWarning[] = [];
  if (all.ticked_count === 0) blocked.push('Nothing is ticked. Tick at least one subject first.');

  const pathOf = (rows: RunRow[], id: number) => {
    const byId = new Map(rows.map((r) => [r.node_id, r]));
    const names: string[] = [];
    let r = byId.get(id);
    while (r) {
      names.unshift(r.name);
      r = r.parent_id != null ? byId.get(r.parent_id) : undefined;
    }
    return names.join(' › ');
  };

  for (const r of all.rows) {
    if (r.marks_editable && r.max_marks == null) {
      warnings.push({ code: 'MISSING_MARKS', node_id: r.node_id, message: `${pathOf(all.rows, r.node_id)} has no marks.` });
    }
    if (r.counts_as != null && r.max_marks == null) {
      warnings.push({
        code: 'COUNTS_AS_NO_MARKS',
        node_id: r.node_id,
        message: `${pathOf(all.rows, r.node_id)} counts as ${r.counts_as} but has no max marks.`,
      });
    }
  }

  const views: { campus: CheckCampus | null }[] = campuses.length ? campuses.map((c) => ({ campus: c })) : [{ campus: null }];
  const undated = new Map<number, string[]>();
  for (const { campus } of views) {
    const cid = campus?.id ?? null;
    const view = buildRun(nodes, items, slots, cid);
    const kids = new Map<number, RunRow[]>();
    for (const r of view.rows) if (r.parent_id != null) kids.set(r.parent_id, [...(kids.get(r.parent_id) ?? []), r]);
    const dated = (r: RunRow): boolean => {
      if (r.effective) return true;
      const t = (kids.get(r.node_id) ?? []).filter((k) => k.ticked);
      return t.length > 0 && t.every(dated);
    };
    for (const r of view.rows) {
      if (r.depth === 0 && r.ticked && !dated(r)) undated.set(r.node_id, [...(undated.get(r.node_id) ?? []), campus?.name ?? '']);
    }

    const papers = papersFor(nodes, items, slots, cid);
    const where = campus ? ` at ${campus.name}` : '';
    for (let i = 0; i < papers.length; i++) {
      const a = papers[i];
      for (let j = i + 1; j < papers.length; j++) {
        const b = papers[j];
        if (a.paper_date !== b.paper_date || !a.start_time || !a.end_time || !b.start_time || !b.end_time) continue;
        if (minutes(a.start_time) < minutes(b.end_time) && minutes(b.start_time) < minutes(a.end_time)) {
          warnings.push({
            code: 'OVERLAP',
            node_id: b.node_id,
            campus_id: cid,
            message: `${a.label} and ${b.label} overlap on ${fmtDate(a.paper_date)}${where}.`,
          });
        }
      }
    }
    const seen = new Set<string>();
    for (const p of papers) {
      if (weekday(p.paper_date) === 0) {
        warnings.push({ code: 'SUNDAY', node_id: p.node_id, campus_id: cid, message: `${p.label} is on a Sunday (${fmtDate(p.paper_date)})${where}.` });
      }
      const closed = cid == null ? undefined : closedDays.find((d) => d.campus_id === cid && d.date === p.paper_date);
      const key = `${p.node_id}:${p.paper_date}`;
      if (closed && !seen.has(key)) {
        seen.add(key);
        warnings.push({ code: 'CLOSED_DAY', node_id: p.node_id, campus_id: cid, message: `${p.label} falls on ${closed.label} (${fmtDate(p.paper_date)})${where}.` });
      }
    }
  }
  for (const [nodeId, names] of undated) {
    const label = pathOf(all.rows, nodeId);
    const everywhere = names.length === views.length;
    warnings.push({
      code: 'NO_DATE',
      node_id: nodeId,
      message: everywhere ? `${label} has no date.` : `${label} has no date at ${names.join(', ')}.`,
    });
  }
  return { blocked, warnings };
}

/** "  English  ›  grammar" and "ENGLISH › Grammar" are the same row. */
export const pathKey = (names: string[]) => names.map((n) => n.trim().replace(/\s+/g, ' ').toUpperCase()).join(' › ');

/** Each visible row's name path, keyed by node id. */
export function namePaths(nodes: RunNode[]): Map<number, string[]> {
  const hidden = hiddenIds(nodes, null);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Map<number, string[]>();
  for (const n of nodes) {
    if (hidden.has(n.id)) continue;
    const names = [n.name];
    let p = n.parent_id != null ? byId.get(n.parent_id) : undefined;
    while (p) {
      names.unshift(p.name);
      p = p.parent_id != null ? byId.get(p.parent_id) : undefined;
    }
    out.set(n.id, names);
  }
  return out;
}

/**
 * Copy matching: each source row to the target row with the same name path.
 * Returns the matches and the source rows with no match (as "ENGLISH › Grammar").
 */
export function matchByPath(source: RunNode[], target: RunNode[], sourceIds: number[]) {
  const targetByKey = new Map<string, number>();
  for (const [id, names] of namePaths(target)) {
    const k = pathKey(names);
    if (!targetByKey.has(k)) targetByKey.set(k, id);
  }
  const srcPaths = namePaths(source);
  const matched = new Map<number, number>();
  const unmatched: string[] = [];
  for (const id of sourceIds) {
    const names = srcPaths.get(id);
    if (!names) continue;
    const t = targetByKey.get(pathKey(names));
    if (t != null) matched.set(id, t);
    else unmatched.push(names.join(' › '));
  }
  return { matched, unmatched };
}
