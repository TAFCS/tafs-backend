/**
 * TAFSD-778 one-off: copy existing teaching-group enrolments into
 * student_subject_choices, so Subjects knows who takes which A-level subject.
 * The rules live in src/modules/subject-trees/student-subjects.backfill.ts.
 *
 * DRY RUN by default: reads, prints the report, writes nothing.
 *
 *   # dry run against a local copy of the tables (recommended first)
 *   DATABASE_URL=postgresql://postgres@localhost:55778/tafs778_prodcopy_test \
 *     npx ts-node scripts/backfill-student-subject-choices-tafsd-778.ts --out /tmp/778-dryrun.txt
 *
 *   # write: only once the dry run has been checked and the go-ahead given.
 *   # --confirm-host must name the database host, so a stray DATABASE_URL can't be written to.
 *   DATABASE_URL=... npx ts-node scripts/backfill-student-subject-choices-tafsd-778.ts --apply --confirm-host <host>
 *
 * Safe to re-run: a (student, subject) that already has a choice is left alone.
 * Never prints credentials.
 */
import { PrismaClient } from '@prisma/client';
import { writeFileSync } from 'fs';
import {
  backfillChoicesFromEnrollments,
  formatBackfillReport,
} from '../src/modules/subject-trees/student-subjects.backfill';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL must be set explicitly.');
  const parsed = new URL(url);
  const host = parsed.hostname;
  const db = parsed.pathname.slice(1);
  const apply = process.argv.includes('--apply');
  if (apply && arg('--confirm-host') !== host) {
    throw new Error(
      `--apply needs --confirm-host ${host} (the database host this would write to).`,
    );
  }

  // Prisma's datasource also reads DIRECT_URL; pin it to the same database.
  process.env.DIRECT_URL = url;
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  try {
    const report = await backfillChoicesFromEnrollments(prisma, { apply });
    const text = formatBackfillReport(report, [
      'TAFSD-778: teaching-group enrolments -> student subject choices',
      `Database: ${host}/${db}`,
      `Run at: ${new Date().toISOString()}`,
    ]);
    const out = arg('--out');
    if (out) writeFileSync(out, text);
    process.stdout.write(text);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
