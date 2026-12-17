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
