/**
 * TAFSD-749: draft every class's admission test from the plan (TAFSD-733
 * decision 14). Rules and idempotency: src/modules/admission-tests/admission-test-seed.ts.
 * Only classes with no test are filled, so it is safe to run twice.
 *
 * Needs the 20261219120000_tafsd749_admission_tests migration applied first.
 *
 * Dry run (prints the plan):  npx ts-node scripts/seed-admission-tests-tafsd749.ts
 * Write:                      npx ts-node scripts/seed-admission-tests-tafsd749.ts --apply
 */
import { PrismaClient } from '@prisma/client';
import { seedAdmissionTests } from '../src/modules/admission-tests/admission-test-seed';

async function main() {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaClient();
  try {
    const plan = await seedAdmissionTests(prisma, {
      apply,
      by: 'seed:TAFSD-749',
    });
    if (!plan.length)
      console.log('Every class already has an admission test. Nothing to do.');
    for (const r of plan) {
      console.log(
        `${r.class_code.padEnd(8)} ${r.subjects.join(', ')}` +
          (r.disciplines.length
            ? `  | disciplines: ${r.disciplines.join(', ')}`
            : '') +
          (r.missing.length
            ? `  | NOT IN CATALOGUE, left out: ${r.missing.join(', ')}`
            : ''),
      );
    }
    console.log(
      apply
        ? `\nWrote ${plan.length} class test(s).`
        : '\nDry run. Add --apply to write.',
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
