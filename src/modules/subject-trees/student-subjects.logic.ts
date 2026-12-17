/**
 * TAFSD-778: who takes a subject. Subjects is the one record.
 *
 * A student takes a top-level node of their class tree when it is offered at
 * their campus and either
 *   - it is compulsory and not in an option group, or
 *   - they have an open student_subject_choices row for it.
 * A choice is open on a day when it has started (starts_on <= day) and has not
 * ended (ends_on is null or after that day): unticking ends it on today, so it
 * no longer counts today.
 * Child papers follow their top-level subject.
 *
 * Marks entry and, later, the SOR ask through `studentsTaking` in
 * student-subjects.service.ts, which applies these rules.
 */
import { offeredNodeIds, type OfferNode } from './subject-tree.logic';

export interface TakesNode extends OfferNode {
  option_group_id: number | null;
}

export interface OpenSpan {
  node_id: number;
  starts_on: Date;
  ends_on: Date | null;
}

/** A node a student must pick: not compulsory, or one of an option group's options. */
export function isElective(
  n: Pick<TakesNode, 'is_compulsory' | 'option_group_id'>,
): boolean {
  return !n.is_compulsory || n.option_group_id != null;
}

function key(d: Date | string): string {
  return typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
}

/** Whether a choice counts on `day` ('YYYY-MM-DD' or a @db.Date value). */
export function choiceOpenOn(
  c: Pick<OpenSpan, 'starts_on' | 'ends_on'>,
  day: Date | string,
): boolean {
  const d = key(day);
  return key(c.starts_on) <= d && (c.ends_on == null || key(c.ends_on) > d);
}

/** Node id → its top-level ancestor's id (a top-level node maps to itself). */
export function topLevelIds(
  rows: readonly Pick<TakesNode, 'id' | 'parent_id'>[],
): Map<number, number> {
  const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
  const out = new Map<number, number>();
  for (const r of rows) {
    let cur = r.id;
    let guard = 0;
    while (guard++ < 64) {
      const p = parentOf.get(cur);
      if (p == null || !parentOf.has(p)) break;
      cur = p;
    }
    out.set(r.id, cur);
  }
  return out;
}

/**
 * Whether one student takes `nodeId` (any depth) in one class tree.
 * `openChoiceNodeIds`: the nodes the student has a choice open for today.
 */
export function takesNode(
  rows: readonly TakesNode[],
  nodeId: number,
  campusId: number | null,
  openChoiceNodeIds: ReadonlySet<number>,
  cache?: { offered?: Set<number>; top?: Map<number, number> },
): boolean {
  const offered = cache?.offered ?? offeredNodeIds(rows, campusId);
  if (!offered.has(nodeId)) return false;
  const top = (cache?.top ?? topLevelIds(rows)).get(nodeId);
  const node = rows.find((r) => r.id === top);
  if (!node) return false;
  return !isElective(node) || openChoiceNodeIds.has(node.id);
}

export interface GroupCount {
  group_id: number;
  name: string;
  pick_count: number;
  picked: number;
  ok: boolean;
}

/**
 * Option-group counts for one student, against each group's pick_count. A
 * warning only: the grid never blocks a tick.
 */
export function optionGroupCounts(
  topNodes: readonly Pick<TakesNode, 'id' | 'option_group_id'>[],
  takenIds: ReadonlySet<number>,
  groups: readonly { id: number; name: string; pick_count: number }[],
): GroupCount[] {
  return groups.map((g) => {
    const picked = topNodes.filter(
      (n) => n.option_group_id === g.id && takenIds.has(n.id),
    ).length;
    return {
      group_id: g.id,
      name: g.name,
      pick_count: g.pick_count,
      picked,
      ok: picked === g.pick_count,
    };
  });
}

// ------------------------------------------------------------ bulk (TAFSD-782)

export type BulkAction = 'tick' | 'untick';
export type BulkSkipReason =
  | 'not_offered'
  | 'already_ticked'
  | 'not_ticked'
  | 'in_teaching_group';

/** One student's state for one elective, as the bulk tick/untick sees it. */
export interface BulkCell {
  cc: number;
  /** Offered at the student's campus. */
  offered: boolean;
  /** Has a choice with no end: a tick would change nothing (as openChoices counts it). */
  open: boolean;
  /** Has a choice that an untick would end (no end, or ending after today). */
  endable: boolean;
  /** An active teaching group of the subject holds the student. */
  in_group: boolean;
}

/**
 * Who a bulk tick / untick acts on and who it skips, with the single cell's
 * rules: a tick needs the subject offered at the student's campus; an untick
 * takes a student out of a teaching group only when asked to (otherwise they
 * are left as they are).
 */
export function planBulk(
  action: BulkAction,
  cells: readonly BulkCell[],
  removeFromGroups: boolean,
): {
  act: number[];
  leave_groups: number[];
  skipped: { cc: number; reason: BulkSkipReason }[];
} {
  const act: number[] = [];
  const leaveGroups: number[] = [];
  const skipped: { cc: number; reason: BulkSkipReason }[] = [];
  for (const c of cells) {
    if (action === 'tick') {
      if (!c.offered) skipped.push({ cc: c.cc, reason: 'not_offered' });
      else if (c.open) skipped.push({ cc: c.cc, reason: 'already_ticked' });
      else act.push(c.cc);
      continue;
    }
    if (!c.endable && !c.in_group)
      skipped.push({ cc: c.cc, reason: 'not_ticked' });
    else if (c.in_group && !removeFromGroups)
      skipped.push({ cc: c.cc, reason: 'in_teaching_group' });
    else {
      act.push(c.cc);
      if (c.in_group) leaveGroups.push(c.cc);
    }
  }
  return { act, leave_groups: leaveGroups, skipped };
}

/** A G.R. compared loosely: case, spaces and hyphens ignored (as gr-number.util compares them). */
export function grKey(gr: string): string {
  return gr.replace(/[-\s]/g, '').toUpperCase();
}

/**
 * Pasted G.R. numbers matched against one class's students. An exact match
 * (loosely compared) wins; a bare number matches the one student whose G.R.
 * ends in that number ("123" finds "K-1-123"), and is not found when none or
 * several do. Students come back once each, in the order first pasted.
 */
export function matchGrNumbers<
  T extends { cc: number; gr_number: string | null },
>(
  students: readonly T[],
  pasted: readonly string[],
): { matched: T[]; not_found: string[] } {
  const byKey = new Map<string, T[]>();
  const byTail = new Map<number, T[]>();
  for (const s of students) {
    const gr = s.gr_number?.trim();
    if (!gr) continue;
    const k = grKey(gr);
    byKey.set(k, [...(byKey.get(k) ?? []), s]);
    const tail = /(\d+)$/.exec(gr)?.[1];
    if (tail) {
      const n = Number(tail);
      byTail.set(n, [...(byTail.get(n) ?? []), s]);
    }
  }
  const seen = new Set<number>();
  const seenRaw = new Set<string>();
  const matched: T[] = [];
  const notFound: string[] = [];
  for (const raw of pasted) {
    const token = raw.trim();
    if (!token) continue;
    const k = grKey(token);
    if (seenRaw.has(k)) continue;
    seenRaw.add(k);
    let hit = byKey.get(k);
    if ((!hit || hit.length !== 1) && /^\d+$/.test(token))
      hit = byTail.get(Number(token));
    if (!hit || hit.length !== 1) {
      notFound.push(token);
      continue;
    }
    if (!seen.has(hit[0].cc)) {
      seen.add(hit[0].cc);
      matched.push(hit[0]);
    }
  }
  return { matched, not_found: notFound };
}
