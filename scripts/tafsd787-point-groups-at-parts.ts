/**
 * TAFSD-787 step 3, data: point the AS practical teaching groups at their Paper 3.
 *
 * Groups 95, 96 and 97 teach the practical of AS Physics, Chemistry and
 * Biology. Today they read as a second whole-subject teacher. Pointing each at
 * its Paper 3 (`teaching_groups.paper_node_id`) makes the practical teacher the
 * teacher of Paper 3 only, as the resolver's climbing rule expects.
 *
 * Each target names a group and its part's paper code. The part is looked up in
 * the group's own class tree for the group's own year: exactly one node with
 * that code, not removed, under the group's subject. Node ids are never
 * hard-coded. If any target does not resolve, nothing is written.
 *
 * Nothing else about a group changes: its students, lessons, timetable and
 * label stay. Undo puts the groups back to the whole subject.
 *
 * Needs migration 20261218120000_tafsd787_teaching_group_part.
 *
 *   npx ts-node scripts/tafsd787-point-groups-at-parts.ts            # dry run
 *   npx ts-node scripts/tafsd787-point-groups-at-parts.ts --apply    # write
 *   npx ts-node scripts/tafsd787-point-groups-at-parts.ts --undo --apply
 */
import { PrismaClient } from '@prisma/client';

export type Target = { groupId: number; paperCode: string };

export const TARGETS: Target[] = [
  { groupId: 95, paperCode: '9702/33' }, // AS Physics practical
  { groupId: 96, paperCode: '9701/33' }, // AS Chemistry practical
  { groupId: 97, paperCode: '9700/33' }, // AS Biology practical
];

export type Row = {
  groupId: number;
  label: string | null;
  className: string;
  subject: string;
  teacher: string;
  year: string;
  /** paper_node_id before and after. */
  from: number | null;
  to: number | null;
  part: string | null;
  action: 'SET' | 'ALREADY' | 'CLEAR' | 'ALREADY_CLEAR';
};

export type Result = { rows: Row[]; errors: string[]; written: number };

export async function pointGroupsAtParts(
  prisma: PrismaClient,
  targets: Target[],
  opts: { apply: boolean; undo?: boolean },
): Promise<Result> {
  const rows: Row[] = [];
  const errors: string[] = [];

  const groups = await prisma.teaching_groups.findMany({
    where: { id: { in: targets.map((t) => t.groupId) } },
    select: {
      id: true,
      label: true,
      is_active: true,
      class_id: true,
      subject_id: true,
      academic_year: true,
      paper_node_id: true,
      classes: { select: { description: true } },
      subjects: { select: { name: true } },
      employee_profiles: { select: { full_name: true } },
    },
  });
  const groupById = new Map(groups.map((g) => [g.id, g]));

  for (const t of targets) {
    const g = groupById.get(t.groupId);
    if (!g) {
      errors.push(`Group ${t.groupId}: not found.`);
      continue;
    }
    if (!g.is_active) {
      errors.push(`Group ${g.id}: switched off.`);
      continue;
    }
    const tree = await prisma.subject_trees.findFirst({
      where: {
        kind: 'CLASS',
        class_id: g.class_id,
        academic_year: g.academic_year,
      },
      select: {
        nodes: {
          select: {
            id: true,
            parent_id: true,
            subject_id: true,
            paper_name: true,
            paper_code: true,
            is_removed: true,
          },
        },
      },
    });
    if (!tree) {
      errors.push(
        `Group ${g.id}: ${g.classes.description} has no subject tree for ${g.academic_year}.`,
      );
      continue;
    }
    const byId = new Map(tree.nodes.map((n) => [n.id, n]));
    const topSubject = (id: number): number | null => {
      let cur = byId.get(id);
      for (let i = 0; cur && cur.parent_id != null && i < 20; i++)
        cur = byId.get(cur.parent_id);
      return cur && cur.parent_id == null ? cur.subject_id : null;
    };
    const matches = tree.nodes.filter(
      (n) =>
        n.paper_code === t.paperCode &&
        !n.is_removed &&
        n.parent_id != null &&
        topSubject(n.id) === g.subject_id,
    );
    if (matches.length !== 1) {
      errors.push(
        `Group ${g.id} (${g.subjects.name}): ${matches.length} parts with code ${t.paperCode} in ${g.classes.description} ${g.academic_year}; expected 1.`,
      );
      continue;
    }
    const part = matches[0];
    const base = {
      groupId: g.id,
      label: g.label,
      className: g.classes.description,
      subject: g.subjects.name,
      teacher: g.employee_profiles.full_name ?? `#${g.id}`,
      year: g.academic_year,
      part: part.paper_name ?? t.paperCode,
    };
    if (opts.undo) {
      if (g.paper_node_id === part.id)
        rows.push({ ...base, from: part.id, to: null, action: 'CLEAR' });
      else if (g.paper_node_id == null)
        rows.push({ ...base, from: null, to: null, action: 'ALREADY_CLEAR' });
      else
        errors.push(
          `Group ${g.id}: points at part ${g.paper_node_id}, not ${part.id}; left alone.`,
        );
    } else if (g.paper_node_id === part.id) {
      rows.push({ ...base, from: part.id, to: part.id, action: 'ALREADY' });
    } else if (g.paper_node_id == null) {
      rows.push({ ...base, from: null, to: part.id, action: 'SET' });
    } else {
      errors.push(
        `Group ${g.id}: already points at part ${g.paper_node_id}; left alone.`,
      );
    }
  }

  const changes = rows.filter(
    (r) => r.action === 'SET' || r.action === 'CLEAR',
  );
  if (errors.length || !opts.apply || !changes.length)
    return { rows, errors, written: 0 };

  // Each row changes only if it still holds what was read; otherwise nothing is written.
  const written = await prisma.$transaction(async (tx) => {
    let n = 0;
    for (const r of changes) {
      const res = await tx.teaching_groups.updateMany({
        where: { id: r.groupId, paper_node_id: r.from },
        data: { paper_node_id: r.to },
      });
      if (res.count !== 1)
        throw new Error(
          `Group ${r.groupId} changed while running; nothing written.`,
        );
      n += res.count;
    }
    return n;
  });
  return { rows, errors, written };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const undo = process.argv.includes('--undo');
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://unset/unset');
  console.log(
    `Database: ${url.hostname}/${url.pathname.slice(1)}  ${apply ? 'APPLY' : 'dry run'}${undo ? ' (undo)' : ''}`,
  );
  const prisma = new PrismaClient();
  try {
    const result = await pointGroupsAtParts(prisma, TARGETS, { apply, undo });
    console.table(
      result.rows.map((r) => ({
        group: r.groupId,
        class: r.className,
        subject: r.subject,
        teacher: r.teacher,
        label: r.label,
        part: r.part,
        from: r.from,
        to: r.to,
        action: r.action,
      })),
    );
    for (const e of result.errors) console.error(`ERROR ${e}`);
    console.log(
      result.errors.length
        ? 'Nothing written.'
        : apply
          ? `Written: ${result.written} group(s).`
          : 'Dry run: nothing written. Add --apply to write.',
    );
    if (result.errors.length) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main();
}
