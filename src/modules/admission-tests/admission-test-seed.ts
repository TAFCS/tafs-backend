/**
 * TAFSD-749: the first draft of every class's admission test, from the plan
 * (TAFSD-733 decision 14). Academic staff then edit it on the settings page and
 * type the syllabi; this only fills classes that have no test yet, so running
 * it twice changes nothing and never overwrites what staff saved.
 *
 * - Subjects for every class: English, Mathematics, Science and Computer (the
 *   catalogue's COMPUTER STUDIES in the Secondary wing, COMPUTER SCIENCE
 *   elsewhere), each out of 100. Urdu from VI (Secondary) and SR-I (Senior
 *   Cambridge, O-Levels, A-Levels).
 * - Disciplines as used on prod: O-I to O-III Pre-Engineering, Pre-Medical,
 *   Commerce; IX and X Computer, Biology.
 * - Marks mode, no pass mark, syllabus empty.
 */
import type { PrismaClient } from '@prisma/client';

const URDU_SEGMENTS = new Set([
  'SECONDARY',
  'SENIOR_CAMBRIDGE',
  'OLEVELS',
  'ALEVELS',
]);
const DISCIPLINES_BY_CODE: Record<string, string[]> = {
  OI: ['Pre-Engineering', 'Pre-Medical', 'Commerce'],
  OII: ['Pre-Engineering', 'Pre-Medical', 'Commerce'],
  OIII: ['Pre-Engineering', 'Pre-Medical', 'Commerce'],
  IX: ['Computer', 'Biology'],
  X: ['Computer', 'Biology'],
};
export const SEED_MAX_MARKS = 100;

export type SeedClass = {
  id: number;
  class_code: string;
  segment_code: string | null;
};
export type SeedPlanRow = {
  class_id: number;
  class_code: string;
  subjects: string[];
  disciplines: string[];
  /** Catalogue names the plan wanted but the catalogue lacks; left out. */
  missing: string[];
};

const codeKey = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** What each class without a test would get. Pure: the catalogue is passed in by name. */
export function planAdmissionTestSeed(
  classes: readonly SeedClass[],
  catalogue: ReadonlySet<string>,
  alreadySetUp: ReadonlySet<number>,
): SeedPlanRow[] {
  return classes
    .filter((c) => !alreadySetUp.has(c.id))
    .map((c) => {
      const wanted = [
        'ENGLISH',
        'MATHEMATICS',
        'SCIENCE',
        c.segment_code === 'SECONDARY'
          ? 'COMPUTER STUDIES'
          : 'COMPUTER SCIENCE',
        ...(c.segment_code && URDU_SEGMENTS.has(c.segment_code)
          ? ['URDU']
          : []),
      ];
      return {
        class_id: c.id,
        class_code: c.class_code,
        subjects: wanted.filter((n) => catalogue.has(n)),
        disciplines: DISCIPLINES_BY_CODE[codeKey(c.class_code)] ?? [],
        missing: wanted.filter((n) => !catalogue.has(n)),
      };
    });
}

/** Read the school, plan, and (with apply) write the plan. Returns the plan either way. */
export async function seedAdmissionTests(
  prisma: PrismaClient,
  opts: { apply: boolean; by: string },
): Promise<SeedPlanRow[]> {
  const [classes, subjects, setups] = await Promise.all([
    prisma.classes.findMany({
      select: {
        id: true,
        class_code: true,
        segments: { select: { code: true } },
      },
      orderBy: { id: 'asc' },
    }),
    prisma.subjects.findMany({
      where: { is_active: true },
      select: { id: true, name: true },
    }),
    prisma.admission_test_setups.findMany({
      where: { discipline: null },
      select: { class_id: true },
    }),
  ]);
  const idByName = new Map(subjects.map((s) => [s.name, s.id]));
  const plan = planAdmissionTestSeed(
    classes.map((c) => ({
      id: c.id,
      class_code: c.class_code,
      segment_code: c.segments?.code ?? null,
    })),
    new Set(idByName.keys()),
    new Set(setups.map((s) => s.class_id)),
  );
  if (!opts.apply) return plan;

  for (const row of plan) {
    await prisma.$transaction(async (tx) => {
      // Checked again inside the transaction: another run may have filled it since the plan was read.
      const exists = await tx.admission_test_setups.findFirst({
        where: { class_id: row.class_id, discipline: null },
        select: { id: true },
      });
      if (exists) return;
      await tx.admission_test_setups.create({
        data: {
          class_id: row.class_id,
          discipline: null,
          result_mode: 'MARKS',
          pass_mark: null,
          disciplines: row.disciplines,
          created_by: opts.by,
          updated_by: opts.by,
          subjects: {
            create: row.subjects.map((name, i) => ({
              subject_id: idByName.get(name)!,
              max_marks: SEED_MAX_MARKS,
              syllabus_text: null,
              sort: i,
            })),
          },
        },
      });
    });
  }
  return plan;
}
