/**
 * TAFSD-736: pure rules of subject trees, shared by the service and the specs.
 *
 * A class tree is a full copy of its segment's template. Each class node keeps
 * `template_node_id` and the list of settings the class changed
 * (`overridden_fields`); a template edit is copied onto every class node that has
 * not overridden that setting. A template node a class does not offer stays as a
 * class node with `is_removed`, so template edits never bring it back.
 */

/** Settings a class can override on a node it inherited. */
export const NODE_FIELDS = [
  'name',
  'sor_label',
  'sort_order',
  'children_on_sor',
  'weight',
  'counts_toward_parent',
  'counts_toward_total',
  'grading_kind',
  'is_compulsory',
  'option_group',
  'short_code',
  'paper_code',
  'is_taught',
  'codes',
  'campuses',
  'parent',
] as const;
export type NodeField = (typeof NODE_FIELDS)[number];

export function isNodeField(v: string): v is NodeField {
  return (NODE_FIELDS as readonly string[]).includes(v);
}

/** Node columns written by each setting (codes, campuses and parent are handled apart). */
export const FIELD_COLUMNS: Record<
  Exclude<NodeField, 'codes' | 'campuses' | 'parent' | 'option_group'>,
  readonly string[]
> = {
  name: ['paper_name'],
  sor_label: ['sor_label'],
  sort_order: ['sort_order'],
  children_on_sor: ['children_on_sor'],
  weight: ['weight'],
  counts_toward_parent: ['counts_toward_parent'],
  counts_toward_total: ['counts_toward_total'],
  grading_kind: ['grading_kind'],
  is_compulsory: ['is_compulsory'],
  short_code: ['short_code'],
  paper_code: ['paper_code'],
  is_taught: ['is_taught'],
};

export interface FlatNode {
  id: number;
  parent_id: number | null;
  sort_order: number;
  is_removed?: boolean;
}

export type Nested<N extends FlatNode> = N & { children: Nested<N>[] };

/** Flat rows to a forest, siblings by sort_order then id. Orphans become roots. */
export function nest<N extends FlatNode>(rows: readonly N[]): Nested<N>[] {
  const byId = new Map<number, Nested<N>>();
  for (const r of rows) byId.set(r.id, { ...r, children: [] });
  const roots: Nested<N>[] = [];
  for (const n of byId.values()) {
    const parent = n.parent_id != null ? byId.get(n.parent_id) : undefined;
    (parent ? parent.children : roots).push(n);
  }
  const sort = (list: Nested<N>[]) => {
    list.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    for (const c of list) sort(c.children);
  };
  sort(roots);
  return roots;
}

/** Whether moving `nodeId` under `newParentId` would put it inside itself. */
export function wouldCycle(
  rows: readonly FlatNode[],
  nodeId: number,
  newParentId: number | null,
): boolean {
  if (newParentId == null) return false;
  const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
  let cur: number | null | undefined = newParentId;
  const seen = new Set<number>();
  while (cur != null && !seen.has(cur)) {
    if (cur === nodeId) return true;
    seen.add(cur);
    cur = parentOf.get(cur);
  }
  return false;
}

/** Ids of a node and everything under it. */
export function subtreeIds(rows: readonly FlatNode[], rootId: number): Set<number> {
  const kids = new Map<number, number[]>();
  for (const r of rows) {
    if (r.parent_id == null) continue;
    const list = kids.get(r.parent_id) ?? [];
    list.push(r.id);
    kids.set(r.parent_id, list);
  }
  const out = new Set<number>([rootId]);
  const stack = [rootId];
  while (stack.length) {
    for (const k of kids.get(stack.pop()!) ?? []) {
      if (!out.has(k)) {
        out.add(k);
        stack.push(k);
      }
    }
  }
  return out;
}

export interface OfferNode extends FlatNode {
  is_compulsory: boolean;
  /** TAFSD-778: an option group's options are picked even when marked compulsory. */
  option_group_id?: number | null;
  is_taught?: boolean;
  excluded_campus_ids: readonly number[];
}

/**
 * Nodes a class offers at a campus: not removed, and neither the node nor any
 * ancestor switched off for that campus or removed. `campusId` null: every campus.
 */
export function offeredNodeIds(
  rows: readonly OfferNode[],
  campusId: number | null,
): Set<number> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const memo = new Map<number, boolean>();
  const offered = (id: number, depth = 0): boolean => {
    if (memo.has(id)) return memo.get(id)!;
    const n = byId.get(id);
    let ok = !!n && !n.is_removed && depth < 64;
    if (ok && campusId != null && n!.excluded_campus_ids.includes(campusId)) ok = false;
    if (ok && n!.parent_id != null) ok = offered(n!.parent_id, depth + 1);
    memo.set(id, ok);
    return ok;
  };
  return new Set(rows.filter((r) => offered(r.id)).map((r) => r.id));
}

export interface ChoiceSpan {
  node_id: number;
  starts_on: Date;
  ends_on: Date | null;
}

/**
 * Whether a dated choice covers `on`: started on or before it, and not ended
 * (TAFSD-778: `ends_on` is the day it stops counting, so a choice ended today no
 * longer counts today).
 */
export function choiceActiveOn(c: ChoiceSpan, on: Date): boolean {
  const day = dayKey(on);
  return dayKey(c.starts_on) <= day && (c.ends_on == null || dayKey(c.ends_on) > day);
}

export function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * The nodes one student studies on a date: every offered compulsory node, plus
 * offered electives they chose for that date. A chosen elective brings its
 * ancestors (so a chosen paper's subject appears) and its compulsory descendants.
 */
export function studentNodeIds(
  rows: readonly OfferNode[],
  campusId: number | null,
  choices: readonly ChoiceSpan[],
  on: Date,
): Set<number> {
  const offered = offeredNodeIds(rows, campusId);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const chosen = new Set(
    choices.filter((c) => choiceActiveOn(c, on)).map((c) => c.node_id),
  );
  const out = new Set<number>();
  // A node counts when it is offered, and it and every ancestor is compulsory or chosen.
  const takes = (id: number, depth = 0): boolean => {
    const n = byId.get(id);
    if (!n || !offered.has(id) || depth > 64) return false;
    const automatic = n.is_compulsory && n.option_group_id == null;
    if (!automatic && !chosen.has(id)) return false;
    return n.parent_id == null || takes(n.parent_id, depth + 1) || chosen.has(id);
  };
  for (const r of rows) if (takes(r.id)) out.add(r.id);
  // A chosen node also brings its ancestors.
  for (const id of chosen) {
    if (!offered.has(id)) continue;
    let cur = byId.get(id)?.parent_id ?? null;
    while (cur != null && !out.has(cur)) {
      out.add(cur);
      cur = byId.get(cur)?.parent_id ?? null;
    }
  }
  return out;
}

export interface GroupRule {
  id: number;
  name: string;
  pick_count: number;
}

export interface Warning {
  code: 'OPTION_GROUP' | 'MIN_SUBJECTS' | 'MAX_SUBJECTS' | 'WEIGHTS';
  message: string;
  node_id?: number;
  group_id?: number;
}

/**
 * Rule breaks for one student (warn, never block): each option group must have
 * exactly `pick_count` of its nodes taken, and the number of top-level subjects
 * taken must sit within the class's min/max.
 */
export function studentWarnings(
  rows: readonly (OfferNode & { option_group_id: number | null })[],
  taken: ReadonlySet<number>,
  groups: readonly GroupRule[],
  minSubjects: number | null,
  maxSubjects: number | null,
): Warning[] {
  const out: Warning[] = [];
  for (const g of groups) {
    const picked = rows.filter((r) => r.option_group_id === g.id && taken.has(r.id)).length;
    if (picked !== g.pick_count) {
      out.push({
        code: 'OPTION_GROUP',
        group_id: g.id,
        message: `${g.name}: picks ${picked}, should pick ${g.pick_count}`,
      });
    }
  }
  const topLevel = rows.filter((r) => r.parent_id == null && taken.has(r.id)).length;
  if (minSubjects != null && topLevel < minSubjects) {
    out.push({ code: 'MIN_SUBJECTS', message: `Takes ${topLevel} subjects, fewer than the class minimum of ${minSubjects}` });
  }
  if (maxSubjects != null && topLevel > maxSubjects) {
    out.push({ code: 'MAX_SUBJECTS', message: `Takes ${topLevel} subjects, more than the class maximum of ${maxSubjects}` });
  }
  return out;
}

export interface WeightNode extends FlatNode {
  weight: number | null;
  counts_toward_parent: boolean;
  label: string;
}

/**
 * Parents whose counted children carry weights that do not add up to 100.
 * Children without a weight are split evenly, so a parent whose counted children
 * have no weights at all is fine.
 */
export function weightWarnings(rows: readonly WeightNode[]): Warning[] {
  const live = rows.filter((r) => !r.is_removed);
  const byParent = new Map<number, WeightNode[]>();
  for (const r of live) {
    if (r.parent_id == null || !r.counts_toward_parent) continue;
    const list = byParent.get(r.parent_id) ?? [];
    list.push(r);
    byParent.set(r.parent_id, list);
  }
  const out: Warning[] = [];
  const label = new Map(live.map((r) => [r.id, r.label]));
  for (const [parentId, kids] of byParent) {
    const weighted = kids.filter((k) => k.weight != null);
    if (!weighted.length) continue;
    const sum = weighted.reduce((s, k) => s + Number(k.weight), 0);
    if (weighted.length < kids.length) {
      out.push({
        code: 'WEIGHTS',
        node_id: parentId,
        message: `${label.get(parentId) ?? 'A subject'}: ${kids.length - weighted.length} of its counted parts have no weight`,
      });
    } else if (Math.abs(sum - 100) > 0.001) {
      out.push({
        code: 'WEIGHTS',
        node_id: parentId,
        message: `${label.get(parentId) ?? 'A subject'}: its parts' weights add up to ${round2(sum)}%, not 100%`,
      });
    }
  }
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** "2026-2027" → "2027-2028". */
export function nextAcademicYear(year: string): string | null {
  const m = /^(\d{4})-(\d{4})$/.exec(year);
  if (!m) return null;
  return `${Number(m[1]) + 1}-${Number(m[2]) + 1}`;
}

export const ACADEMIC_YEAR = /^\d{4}-\d{4}$/;

/** Fields whose values differ between two settings records. */
export function changedFields<T extends Record<string, unknown>>(
  before: T,
  after: Partial<T>,
  keys: readonly (keyof T)[],
): (keyof T)[] {
  return keys.filter(
    (k) => k in after && normalise(after[k]) !== normalise(before[k]),
  );
}

function normalise(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'object' && 'toString' in (v as object)) return String(v);
  return String(v);
}

// ------------------------------------------------ TAFSD-783: add from a sister class

/** Ids in the order the tree shows them: each node before its children, siblings by sort_order then id. */
export function treeOrder(rows: readonly FlatNode[]): number[] {
  const out: number[] = [];
  const walk = (list: Nested<FlatNode>[]) => {
    for (const n of list) {
      out.push(n.id);
      walk(n.children);
    }
  };
  walk(nest(rows));
  return out;
}

/** Nodes that show: not removed, and nothing above them removed. */
export function liveIds(rows: readonly FlatNode[]): Set<number> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Set<number>();
  for (const r of rows) {
    let cur: FlatNode | undefined = r;
    let ok = true;
    let guard = 0;
    while (cur && guard++ < 100) {
      if (cur.is_removed) {
        ok = false;
        break;
      }
      cur = cur.parent_id != null ? byId.get(cur.parent_id) : undefined;
    }
    if (ok) out.add(r.id);
  }
  return out;
}

/**
 * The chosen nodes plus every node above them that is missing too (a paper
 * cannot go in without its subject), in tree order so parents come first.
 * Chosen ids outside `rows` are dropped.
 */
export function withMissingAncestors(rows: readonly FlatNode[], chosen: Iterable<number>, missing: ReadonlySet<number>): number[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const want = new Set<number>();
  for (const id of chosen) {
    if (!byId.has(id)) continue;
    want.add(id);
    let p = byId.get(id)!.parent_id;
    let guard = 0;
    while (p != null && missing.has(p) && guard++ < 100) {
      want.add(p);
      p = byId.get(p)?.parent_id ?? null;
    }
  }
  return treeOrder(rows).filter((id) => want.has(id));
}
