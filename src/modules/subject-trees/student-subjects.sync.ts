/**
 * TAFSD-778: teaching groups write to Subjects. Plain functions over a Prisma
 * client or transaction, so TeachingGroupsService (which SubjectTreesModule
 * imports) can call them without a module cycle, and the backfill script can run
 * them without booting Nest.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

type Db = Prisma.TransactionClient | PrismaClient;

export interface SubjectKey {
  class_id: number;
  academic_year: string;
  subject_id: number;
}

const keyOf = (k: SubjectKey) =>
  `${k.class_id}|${k.academic_year}|${k.subject_id}`;

/**
 * The top-level node teaching `subject_id` in each class's tree for that year,
 * or null where the tree is missing or has no such top-level subject. Batched:
 * one query whatever the number of keys.
 */
export async function subjectNodesFor(
  db: Db,
  keys: readonly SubjectKey[],
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const uniq = [...new Map(keys.map((k) => [keyOf(k), k])).values()];
  if (!uniq.length) return out;
  const rows = await db.subject_tree_nodes.findMany({
    where: {
      parent_id: null,
      is_removed: false,
      OR: uniq.map((k) => ({
        subject_id: k.subject_id,
        subject_trees: {
          kind: 'CLASS' as const,
          class_id: k.class_id,
          academic_year: k.academic_year,
        },
      })),
    },
    select: {
      id: true,
      subject_id: true,
      subject_trees: { select: { class_id: true, academic_year: true } },
    },
    orderBy: { id: 'asc' },
  });
  for (const k of uniq) out.set(keyOf(k), null);
  for (const r of rows) {
    const k = keyOf({
      class_id: r.subject_trees.class_id!,
      academic_year: r.subject_trees.academic_year,
      subject_id: r.subject_id!,
    });
    if (out.get(k) == null) out.set(k, r.id);
  }
  return out;
}

export function subjectNodeKey(k: SubjectKey): string {
  return keyOf(k);
}

export interface ChoiceWrite {
  student_id: number;
  node_id: number;
}

/**
 * Opens a choice for each (student, node) on `startsOn`, unless one is open.
 * A choice that ends on or after `startsOn` (unticked today, say) is reopened
 * rather than duplicated.
 */
export async function openChoices(
  db: Db,
  items: readonly ChoiceWrite[],
  startsOn: Date,
  by: string,
  note?: string | null,
): Promise<{ opened: number; reopened: number; already: number }> {
  const pairs = dedupe(items);
  const res = { opened: 0, reopened: 0, already: 0 };
  if (!pairs.length) return res;
  const existing = await db.student_subject_choices.findMany({
    where: {
      OR: pairs.map((p) => ({ student_id: p.student_id, node_id: p.node_id })),
      AND: [{ OR: [{ ends_on: null }, { ends_on: { gte: startsOn } }] }],
    },
    orderBy: [{ ends_on: { sort: 'desc', nulls: 'first' } }, { id: 'desc' }],
  });
  const reopen: number[] = [];
  const create: ChoiceWrite[] = [];
  for (const p of pairs) {
    const mine = existing.filter(
      (c) => c.student_id === p.student_id && c.node_id === p.node_id,
    );
    if (mine.some((c) => c.ends_on == null)) res.already++;
    else if (mine.length) reopen.push(mine[0].id);
    else create.push(p);
  }
  if (reopen.length) {
    res.reopened = (
      await db.student_subject_choices.updateMany({
        where: { id: { in: reopen } },
        data: { ends_on: null, ended_by: null },
      })
    ).count;
  }
  if (create.length) {
    res.opened = (
      await db.student_subject_choices.createMany({
        data: create.map((p) => ({
          student_id: p.student_id,
          node_id: p.node_id,
          starts_on: startsOn,
          created_by: by,
          note: note ?? null,
        })),
      })
    ).count;
  }
  return res;
}

/**
 * Ends each (student, node)'s open choice on `endsOn` (a choice that only
 * starts later is ended on its start day). Returns how many were ended.
 */
export async function endChoices(
  db: Db,
  items: readonly ChoiceWrite[],
  endsOn: Date,
  by: string,
): Promise<number> {
  const pairs = dedupe(items);
  if (!pairs.length) return 0;
  const open = await db.student_subject_choices.findMany({
    where: {
      OR: pairs.map((p) => ({ student_id: p.student_id, node_id: p.node_id })),
      AND: [{ OR: [{ ends_on: null }, { ends_on: { gt: endsOn } }] }],
    },
  });
  const later = open.filter((c) => c.starts_on > endsOn);
  const now = open.filter((c) => c.starts_on <= endsOn).map((c) => c.id);
  if (now.length)
    await db.student_subject_choices.updateMany({
      where: { id: { in: now } },
      data: { ends_on: endsOn, ended_by: by },
    });
  for (const c of later) {
    await db.student_subject_choices.update({
      where: { id: c.id },
      data: { ends_on: c.starts_on, ended_by: by },
    });
  }
  return open.length;
}

interface GroupRef {
  id: number;
  class_id: number;
  subject_id: number;
  academic_year: string;
}

/** After students join an active group: open their choice for its subject. */
export async function openChoicesForGroup(
  db: Db,
  group: GroupRef,
  studentIds: readonly number[],
  academicYear: string,
  today: Date,
  by: string,
) {
  const key = {
    class_id: group.class_id,
    academic_year: academicYear,
    subject_id: group.subject_id,
  };
  const nodeId = (await subjectNodesFor(db, [key])).get(keyOf(key)) ?? null;
  if (nodeId == null || !studentIds.length)
    return { node_id: nodeId, opened: 0, reopened: 0, already: 0 };
  const r = await openChoices(
    db,
    studentIds.map((s) => ({ student_id: s, node_id: nodeId })),
    today,
    by,
    `Teaching group #${group.id}`,
  );
  return { node_id: nodeId, ...r };
}

/**
 * After students leave a group (or it is deactivated): end their choice for its
 * subject, except for students another active group of the same class, subject
 * and year still holds. `sharedList` drops that exception: in AS/A2 those groups
 * are one list, so leaving one leaves the subject (TAFSD-787).
 */
export async function endChoicesForGroup(
  db: Db,
  group: GroupRef,
  studentIds: readonly number[],
  academicYear: string,
  today: Date,
  by: string,
  { sharedList = false }: { sharedList?: boolean } = {},
) {
  const key = {
    class_id: group.class_id,
    academic_year: academicYear,
    subject_id: group.subject_id,
  };
  const nodeId = (await subjectNodesFor(db, [key])).get(keyOf(key)) ?? null;
  if (nodeId == null || !studentIds.length)
    return { node_id: nodeId, ended: 0, kept: 0 };
  const held = sharedList
    ? []
    : await db.student_subject_enrollments.findMany({
        where: {
          student_id: { in: [...studentIds] },
          academic_year: academicYear,
          teaching_group_id: { not: group.id },
          teaching_groups: {
            is_active: true,
            class_id: group.class_id,
            subject_id: group.subject_id,
          },
        },
        select: { student_id: true },
      });
  const keep = new Set(held.map((h) => h.student_id));
  const leaving = studentIds.filter((s) => !keep.has(s));
  const ended = await endChoices(
    db,
    leaving.map((s) => ({ student_id: s, node_id: nodeId })),
    today,
    by,
  );
  return { node_id: nodeId, ended, kept: keep.size };
}

function dedupe(items: readonly ChoiceWrite[]): ChoiceWrite[] {
  return [
    ...new Map(items.map((i) => [`${i.student_id}|${i.node_id}`, i])).values(),
  ];
}
