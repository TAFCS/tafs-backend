/**
 * TAFSD-778 one-off: copy the teaching-group enrolments that existed before
 * groups wrote to Subjects into student_subject_choices.
 *
 * - Every enrolment in an active group becomes an open choice for the group's
 *   subject, on the top-level node of that class's tree for the enrolment's
 *   year. starts_on = the enrolment's created_at, as a Pakistan date.
 * - A student in two groups of one subject (theory and practical) gets one
 *   choice, from the earlier enrolment.
 * - No node with that subject in the tree: reported as unmatched, nothing written.
 * - Idempotent: a (student, node) that already has any choice row is left alone
 *   (open: already done; ended: someone ended it on purpose, reported).
 *
 * Dry run unless `apply`. Never run against the repo's .env (production) from a
 * test; see scripts/backfill-student-subject-choices-tafsd-778.ts.
 */
import type { PrismaClient } from '@prisma/client';
import { pktDateKey } from '../../common/utils/pkt-time.util';
import { subjectNodeKey, subjectNodesFor } from './student-subjects.sync';

export const BACKFILL_BY = 'TAFSD-778 backfill';

export interface BackfillPair {
  student_id: number;
  student: string | null;
  student_status: string | null;
  student_class_id: number | null;
  class_id: number;
  class: string;
  subject: string;
  node_id: number;
  starts_on: string;
  group_ids: number[];
}

export interface BackfillUnmatched {
  enrollment_id: number;
  student_id: number;
  student: string | null;
  class: string;
  subject: string;
  academic_year: string;
  group_id: number;
  reason: string;
}

export interface BackfillReport {
  apply: boolean;
  enrollments_total: number;
  enrollments_inactive_group: number;
  enrollments_considered: number;
  matched_enrollments: number;
  unmatched: BackfillUnmatched[];
  pairs: number;
  to_create: BackfillPair[];
  already_open: BackfillPair[];
  ended_left_alone: BackfillPair[];
  created: number;
}

export async function backfillChoicesFromEnrollments(
  db: PrismaClient,
  opts: { apply: boolean },
): Promise<BackfillReport> {
  const all = await db.student_subject_enrollments.findMany({
    select: {
      id: true,
      student_id: true,
      academic_year: true,
      created_at: true,
      teaching_group_id: true,
      students: { select: { full_name: true, status: true, class_id: true } },
      teaching_groups: {
        select: {
          is_active: true,
          class_id: true,
          subject_id: true,
          classes: { select: { description: true } },
          subjects: { select: { name: true } },
        },
      },
    },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
  });
  const active = all.filter((e) => e.teaching_groups.is_active);
  const keys = active.map((e) => ({
    class_id: e.teaching_groups.class_id,
    academic_year: e.academic_year,
    subject_id: e.teaching_groups.subject_id,
  }));
  const nodes = await subjectNodesFor(db, keys);
  const trees = await db.subject_trees.findMany({
    where: {
      kind: 'CLASS',
      OR: [...new Set(keys.map((k) => `${k.class_id}|${k.academic_year}`))].map(
        (k) => ({
          class_id: Number(k.split('|')[0]),
          academic_year: k.split('|')[1],
        }),
      ),
    },
    select: { class_id: true, academic_year: true },
  });
  const hasTree = new Set(trees.map((t) => `${t.class_id}|${t.academic_year}`));

  const unmatched: BackfillUnmatched[] = [];
  const pairs = new Map<string, BackfillPair>();
  for (const e of active) {
    const g = e.teaching_groups;
    const nodeId =
      nodes.get(
        subjectNodeKey({
          class_id: g.class_id,
          academic_year: e.academic_year,
          subject_id: g.subject_id,
        }),
      ) ?? null;
    if (nodeId == null) {
      unmatched.push({
        enrollment_id: e.id,
        student_id: e.student_id,
        student: e.students.full_name,
        class: g.classes.description,
        subject: g.subjects.name,
        academic_year: e.academic_year,
        group_id: e.teaching_group_id,
        reason: hasTree.has(`${g.class_id}|${e.academic_year}`)
          ? 'no top-level node with that subject in the class tree'
          : 'the class has no subject tree for that year',
      });
      continue;
    }
    const k = `${e.student_id}|${nodeId}`;
    const day = pktDateKey(e.created_at);
    const p = pairs.get(k);
    if (p) {
      if (day < p.starts_on) p.starts_on = day;
      p.group_ids.push(e.teaching_group_id);
    } else {
      pairs.set(k, {
        student_id: e.student_id,
        student: e.students.full_name,
        student_status: e.students.status ?? null,
        student_class_id: e.students.class_id,
        class_id: g.class_id,
        class: g.classes.description,
        subject: g.subjects.name,
        node_id: nodeId,
        starts_on: day,
        group_ids: [e.teaching_group_id],
      });
    }
  }

  const list = [...pairs.values()];
  const existing = list.length
    ? await db.student_subject_choices.findMany({
        where: {
          OR: list.map((p) => ({
            student_id: p.student_id,
            node_id: p.node_id,
          })),
        },
        select: { student_id: true, node_id: true, ends_on: true },
      })
    : [];
  const to_create: BackfillPair[] = [];
  const already_open: BackfillPair[] = [];
  const ended_left_alone: BackfillPair[] = [];
  for (const p of list) {
    const mine = existing.filter(
      (c) => c.student_id === p.student_id && c.node_id === p.node_id,
    );
    if (!mine.length) to_create.push(p);
    else if (mine.some((c) => c.ends_on == null)) already_open.push(p);
    else ended_left_alone.push(p);
  }

  let created = 0;
  if (opts.apply && to_create.length) {
    created = (
      await db.student_subject_choices.createMany({
        data: to_create.map((p) => ({
          student_id: p.student_id,
          node_id: p.node_id,
          starts_on: new Date(`${p.starts_on}T00:00:00Z`),
          created_by: BACKFILL_BY,
          note: `From teaching group${p.group_ids.length > 1 ? 's' : ''} #${p.group_ids.join(', #')}`,
        })),
      })
    ).count;
  }

  return {
    apply: opts.apply,
    enrollments_total: all.length,
    enrollments_inactive_group: all.length - active.length,
    enrollments_considered: active.length,
    matched_enrollments: active.length - unmatched.length,
    unmatched,
    pairs: list.length,
    to_create,
    already_open,
    ended_left_alone,
    created,
  };
}

/** The report as plain text, for the dry-run file. */
export function formatBackfillReport(
  r: BackfillReport,
  header: string[] = [],
): string {
  const out: string[] = [...header];
  out.push(
    `Mode: ${r.apply ? 'APPLY (rows written)' : 'DRY RUN (nothing written)'}`,
  );
  out.push('');
  out.push(`Enrolments in total:                    ${r.enrollments_total}`);
  out.push(
    `  in inactive groups (skipped):         ${r.enrollments_inactive_group}`,
  );
  out.push(
    `  in active groups (considered):        ${r.enrollments_considered}`,
  );
  out.push(`    matched to a class-tree subject:    ${r.matched_enrollments}`);
  out.push(`    unmatched:                          ${r.unmatched.length}`);
  out.push(`Distinct (student, subject) pairs:      ${r.pairs}`);
  out.push(`  choices to create:                    ${r.to_create.length}`);
  out.push(`  already open (left alone):            ${r.already_open.length}`);
  out.push(
    `  ended on purpose (left alone):        ${r.ended_left_alone.length}`,
  );
  out.push(`Choices written:                        ${r.created}`);
  out.push('');

  const byClassSubject = new Map<string, number>();
  for (const p of r.to_create)
    byClassSubject.set(
      `${p.class} / ${p.subject}`,
      (byClassSubject.get(`${p.class} / ${p.subject}`) ?? 0) + 1,
    );
  out.push('Choices to create, by class / subject:');
  for (const [k, n] of [...byClassSubject].sort())
    out.push(`  ${k.padEnd(36)} ${n}`);
  out.push('');

  out.push(`Unmatched enrolments (${r.unmatched.length}):`);
  if (!r.unmatched.length) out.push('  none');
  for (const u of r.unmatched) {
    out.push(
      `  enrolment #${u.enrollment_id}  CC ${u.student_id}  ${u.student ?? ''}  ${u.class} ${u.academic_year}  ${u.subject}  group #${u.group_id}: ${u.reason}`,
    );
  }
  out.push('');

  const odd = [...r.to_create, ...r.already_open].filter(
    (p) => p.student_status !== 'ENROLLED' || p.student_class_id !== p.class_id,
  );
  out.push(
    `Students no longer enrolled in the group's class (${odd.length}; copied anyway, the choice sits on that class's tree):`,
  );
  if (!odd.length) out.push('  none');
  for (const p of odd)
    out.push(
      `  CC ${p.student_id}  ${p.student ?? ''}  status ${p.student_status ?? '?'}  class now #${p.student_class_id ?? '-'}  (group class ${p.class})  ${p.subject}`,
    );
  out.push('');

  out.push(`Ended choices left alone (${r.ended_left_alone.length}):`);
  if (!r.ended_left_alone.length) out.push('  none');
  for (const p of r.ended_left_alone)
    out.push(
      `  CC ${p.student_id}  ${p.student ?? ''}  ${p.class}  ${p.subject}`,
    );
  out.push('');

  out.push('Every choice to create:');
  for (const p of [...r.to_create].sort(
    (a, b) =>
      a.class.localeCompare(b.class) ||
      a.subject.localeCompare(b.subject) ||
      a.student_id - b.student_id,
  )) {
    out.push(
      `  ${p.class.padEnd(6)} ${p.subject.padEnd(18)} CC ${String(p.student_id).padEnd(6)} node #${String(p.node_id).padEnd(5)} from ${p.starts_on}  groups #${p.group_ids.join(', #')}  ${p.student ?? ''}`,
    );
  }
  return out.join('\n') + '\n';
}
