/**
 * TAFSD-665: renumber every student's G.R. to the K-series, and switch the campuses to it.
 *
 *   K-1-  Gulistan-e-Johar (GEJ), and its sub-campuses Campus 2/3/4 (they inherit)
 *   K-2-  TAFSAL, Johar's sub-campus for AS / A2 (legacy A- G.R.s)
 *   K-3-  North Nazimabad (NNZ, legacy A-N)
 *   K-4-  Kaneez Fatima (KNF, legacy KF-A)
 *
 * Each student keeps their number; only the prefix changes (6581 → K-1-6581). The plan is
 * `planGrRenumber` (src/modules/campuses/gr-renumber.plan.ts). The old G.R. goes into
 * `students.old_gr_number`, which student search still matches.
 *
 * Usage:
 *   npx ts-node -r dotenv/config scripts/tafsd-665-renumber-gr.ts --out plan.json      # preview, read-only
 *   TAFSD665_APPLY=hassan-approved npx ts-node -r dotenv/config \
 *     scripts/tafsd-665-renumber-gr.ts --apply --backup backup.json                     # apply
 *
 * --apply, in one transaction:
 *   1. sets campuses.gr_prefix (GEJ K-1-, NNZ K-3-, KNF K-4-) and TAFSAL's sub-campus gr_prefix (K-2-);
 *   2. for every planned student, old_gr_number = their current G.R. and gr_number = the new one
 *      (only where gr_number still equals what the plan read, so a concurrent edit aborts it);
 *   3. clears the cached issued-challan PDF (`vouchers.pdf_url`) of their live vouchers so a reprint
 *      shows the new G.R. Frozen PAID / WAIVED receipts keep the G.R. they were issued with;
 *   4. writes one audit log with a child row per student.
 * It refuses if any two students would share a new G.R., and writes --backup first.
 * Flagged rows (no G.R., unrecognised G.R.) are left exactly as they are.
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import {
  RenumberCampus,
  RenumberStudent,
  planGrRenumber,
} from '../src/modules/campuses/gr-renumber.plan';
import { studentGrPrefixForCampus } from '../src/common/utils/gr-number.util';

const TARGET_CAMPUS: Record<string, string> = {
  GEJ: 'K-1-',
  NNZ: 'K-3-',
  KNF: 'K-4-',
};
const TARGET_SUB_CAMPUS: Record<string, string> = { TAFSAL: 'K-2-' };

const prisma = new PrismaClient();
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = args.includes('--apply');
const OUT = arg('--out');
const BACKUP = arg('--backup');
const LIVE_VOUCHER_STATUSES = [
  'UNPAID',
  'OVERDUE',
  'PARTIALLY_PAID',
  'EXPIRED',
];

async function load() {
  const campusRows = await prisma.campuses.findMany({
    orderBy: { id: 'asc' },
    select: {
      id: true,
      campus_code: true,
      campus_name: true,
      gr_prefix: true,
      sub_campuses: {
        orderBy: { id: 'asc' },
        select: {
          id: true,
          code: true,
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
    },
  });

  const campuses: RenumberCampus[] = [];
  for (const c of campusRows) {
    const target = TARGET_CAMPUS[c.campus_code];
    if (!target)
      throw new Error(
        `No K-series prefix agreed for campus ${c.campus_code} (${c.campus_name}).`,
      );
    campuses.push({
      id: c.id,
      code: c.campus_code,
      name: c.campus_name,
      legacyPrefix: studentGrPrefixForCampus(c.campus_name, c.id, false),
      targetPrefix: target,
      subCampuses: c.sub_campuses.map((s) => ({
        id: s.id,
        code: s.code,
        name: s.name,
        targetPrefix: TARGET_SUB_CAMPUS[s.code] ?? null,
        classIds: s.sub_campus_classes.map((x) => x.class_id),
        coversALevel: s.sub_campus_classes.some((x) =>
          /a-?level/i.test(x.classes.academic_system),
        ),
      })),
    });
  }
  const tafsal = campuses
    .flatMap((c) => c.subCampuses)
    .find((s) => s.code === 'TAFSAL');
  if (!tafsal || !tafsal.coversALevel) {
    throw new Error(
      'TAFSAL sub-campus with AS/A2 not found: run the 20261205120000 migration first.',
    );
  }

  const studentRows = await prisma.students.findMany({
    where: { deleted_at: null },
    select: {
      cc: true,
      full_name: true,
      status: true,
      campus_id: true,
      gr_number: true,
      class_id: true,
      graduated_from_class_id: true,
      classes: { select: { description: true } },
      graduated_from_class: { select: { description: true } },
    },
  });
  const students: RenumberStudent[] = studentRows.map((s) => ({
    cc: s.cc,
    full_name: s.full_name,
    status: String(s.status),
    campus_id: s.campus_id,
    class_id: s.class_id ?? s.graduated_from_class_id,
    class_label:
      s.classes?.description ??
      (s.graduated_from_class
        ? `${s.graduated_from_class.description} (graduated)`
        : null),
    gr_number: s.gr_number,
  }));
  return { campuses, students, campusRows };
}

async function main() {
  if (APPLY && process.env.TAFSD665_APPLY !== 'hassan-approved') {
    throw new Error(
      '--apply needs TAFSD665_APPLY=hassan-approved (after the preview is signed off).',
    );
  }
  if (APPLY && !BACKUP) throw new Error('--apply needs --backup <file>.');

  const { campuses, students, campusRows } = await load();
  const plan = planGrRenumber(campuses, students);

  const byFlag = (f: string) =>
    plan.flagged.filter((r) => r.flags.includes(f as any)).length;
  console.log(
    `Students: ${plan.rows.length}. Renumbered: ${plan.changes.length}.`,
  );
  for (const s of plan.series) {
    console.log(
      `  ${s.prefix.padEnd(5)} ${s.name.padEnd(28)} ${String(s.count).padStart(5)}  ${s.min ?? '-'}..${s.max ?? '-'}  next ${s.next}`,
    );
  }
  console.log(
    `Flagged: no G.R. ${byFlag('NO_GR')}, unrecognised ${byFlag('UNRECOGNISED')}, class mismatch ${byFlag('CLASS_MISMATCH')}, duplicate ${byFlag('DUPLICATE')}, no campus ${byFlag('NO_CAMPUS')}.`,
  );

  if (OUT) {
    fs.writeFileSync(
      OUT,
      JSON.stringify(
        { generated_at: new Date().toISOString(), campuses, ...plan },
        null,
        2,
      ),
    );
    console.log(`Plan written to ${OUT}`);
  }
  if (!APPLY) return;

  if (plan.blocking.length)
    throw new Error(
      `${plan.blocking.length} students would share a G.R.; resolve before applying.`,
    );
  if (
    campusRows.some((c) => c.gr_prefix) ||
    campusRows.some((c) => c.sub_campuses.some((s) => s.gr_prefix))
  ) {
    throw new Error(
      'A G.R. prefix is already configured; this script runs once, on the legacy series.',
    );
  }

  const ccs = plan.changes.map((c) => c.cc);
  const liveVouchers = await prisma.vouchers.findMany({
    where: {
      student_id: { in: ccs },
      status: { in: LIVE_VOUCHER_STATUSES },
      pdf_url: { not: null },
    },
    select: { id: true, student_id: true, pdf_url: true },
  });
  fs.writeFileSync(
    BACKUP!,
    JSON.stringify(
      {
        taken_at: new Date().toISOString(),
        campuses: campusRows.map((c) => ({
          id: c.id,
          gr_prefix: c.gr_prefix,
          sub_campuses: c.sub_campuses.map((s) => ({
            id: s.id,
            gr_prefix: s.gr_prefix,
          })),
        })),
        students: plan.changes,
        voucher_pdf_cache: liveVouchers,
      },
      null,
      2,
    ),
  );
  console.log(`Backup written to ${BACKUP}`);

  await prisma.$transaction(
    async (tx) => {
      for (const c of campuses) {
        await tx.campuses.update({
          where: { id: c.id },
          data: { gr_prefix: c.targetPrefix },
        });
        for (const s of c.subCampuses) {
          if (s.targetPrefix)
            await tx.sub_campuses.update({
              where: { id: s.id },
              data: { gr_prefix: s.targetPrefix },
            });
        }
      }

      const updated = await tx.$executeRaw`
        UPDATE students s
        SET old_gr_number = COALESCE(s.old_gr_number, s.gr_number), gr_number = v.new_gr
        FROM unnest(${ccs}::int[], ${plan.changes.map((c) => c.old_gr)}::text[], ${plan.changes.map((c) => c.new_gr)}::text[]) AS v(cc, old_gr, new_gr)
        WHERE s.cc = v.cc AND s.gr_number = v.old_gr AND s.deleted_at IS NULL`;
      if (updated !== plan.changes.length) {
        throw new Error(
          `Expected to renumber ${plan.changes.length} students but matched ${updated}; a G.R. changed since the plan was read. Nothing was applied.`,
        );
      }

      if (liveVouchers.length) {
        await tx.vouchers.updateMany({
          where: { id: { in: liveVouchers.map((v) => v.id) } },
          data: { pdf_url: null },
        });
      }

      const parent = await tx.audit_logs.create({
        data: {
          entity_type: 'CAMPUS',
          entity_id: 'ALL',
          action: 'UPDATED',
          section: 'school-setup',
          changed_by: 'TAFSD-665 renumber script',
          note: `G.R.s renumbered to the K-series (K-1 GEJ, K-2 TAFSAL, K-3 NNZ, K-4 KNF): ${plan.changes.length} students; ${liveVouchers.length} cached challan PDFs cleared.`,
        },
        select: { id: true },
      });
      await tx.audit_logs.createMany({
        data: plan.changes.map((c) => ({
          entity_type: 'STUDENT',
          entity_id: String(c.cc),
          action: 'UPDATED',
          field: 'gr_number',
          old_value: c.old_gr,
          new_value: c.new_gr,
          student_id: c.cc,
          section: 'school-setup',
          parent_id: parent.id,
          changed_by: 'TAFSD-665 renumber script',
          note: `G.R. ${c.old_gr} → ${c.new_gr}`,
        })),
      });
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
  console.log(
    `Applied: ${plan.changes.length} students renumbered, ${liveVouchers.length} challan PDF caches cleared.`,
  );
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
