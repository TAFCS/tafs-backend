import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { getMonthlyFeeDates } from '../bulk-voucher-jobs/utils/bulk-date.utils';

/**
 * TAFSD-729: the writes a bulk job makes to its voucher Run, and the open-Run
 * rule every bulk job obeys. Plain functions over Prisma so BulkVoucherJobsService
 * can call them without depending on the Run module (which depends on it).
 */

type Db = Prisma.TransactionClient | { $executeRaw: any; voucher_runs: any };

export const RUN_LATE_JOB_TYPE = 'RUN_LATE';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** "January 2027" for a fee date. */
export function runMonthLabel(feeDate: Date | string): string {
  const d =
    typeof feeDate === 'string'
      ? new Date(`${feeDate.slice(0, 10)}T00:00:00.000Z`)
      : feeDate;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Decide which Run a new bulk job belongs to, or refuse it.
 *
 * - A Run's month can only be issued from inside that Run: a job whose fee-date
 *   range bills a Run's month must belong to that Run, and must bill that month
 *   only (any range inside the month, e.g. the 1st to the 31st). That holds for an open Run (join it) and a closed
 *   one (refused: held students get their voucher when they pay).
 * - A job inside a Run always holds back students with arrears.
 * - A RUN_LATE job (the Run issuing one student who has paid) is the Run's own
 *   and skips these checks.
 *
 * Returns the Run id to stamp on the job, or null.
 */
export async function resolveJobVoucherRun(
  db: Db,
  dto: {
    fee_date_from: string;
    fee_date_to: string;
    voucher_run_id?: number;
    hold_back_arrears?: boolean;
    job_type?: string;
  },
  opts: { runLateRunId?: number } = {},
): Promise<number | null> {
  if (opts.runLateRunId != null) return opts.runLateRunId;
  if (dto.job_type === RUN_LATE_JOB_TYPE) {
    throw new BadRequestException(
      'RUN_LATE jobs are started by a voucher Run only.',
    );
  }

  // The months the job bills, as bulk jobs count them (1st of each month in range).
  const months = getMonthlyFeeDates(dto.fee_date_from, dto.fee_date_to);
  const runs: Array<{ id: number; fee_date: Date; status: string }> =
    await db.voucher_runs.findMany({
      where: { fee_date: { in: months.map((m) => new Date(`${m}T00:00:00.000Z`)) } },
      select: { id: true, fee_date: true, status: true },
      orderBy: { fee_date: 'asc' },
    });

  if (runs.length === 0) {
    if (dto.voucher_run_id != null) {
      throw new BadRequestException(
        `Voucher Run #${dto.voucher_run_id} is not for this fee date.`,
      );
    }
    return null;
  }

  const run = runs[0];
  const month = runMonthLabel(run.fee_date);
  if (run.status !== 'OPEN') {
    throw new BadRequestException(
      `The ${month} voucher Run is closed. Students it held get their voucher when they pay; issue anyone else from Single Voucher Issuance.`,
    );
  }
  const runKey = run.fee_date.toISOString().slice(0, 10);
  if (months.length !== 1 || months[0] !== runKey) {
    throw new BadRequestException(
      `A voucher Run is open for ${month}. Jobs inside it must bill ${month} only: set the fee-date range within that month.`,
    );
  }
  if (dto.voucher_run_id != null && dto.voucher_run_id !== run.id) {
    throw new BadRequestException(
      `The open Run for ${month} is #${run.id}, not #${dto.voucher_run_id}.`,
    );
  }
  return run.id;
}

/** A Run job held this student back for arrears. Never downgrades a GOOD / LATE_ISSUED / EXCLUDED row. */
export async function recordRunHeld(
  db: Db,
  runId: number,
  jobId: number,
  cc: number,
  arrears: number,
): Promise<void> {
  await db.$executeRaw`
        INSERT INTO voucher_run_students (run_id, student_id, status, job_id, held_arrears, held_at, created_at, updated_at)
        VALUES (${runId}, ${cc}, 'HELD', ${jobId}, ${arrears}, now(), now(), now())
        ON CONFLICT (run_id, student_id) DO UPDATE
           SET job_id = EXCLUDED.job_id, held_arrears = EXCLUDED.held_arrears, held_at = now(), updated_at = now()
         WHERE voucher_run_students.status = 'HELD'`;
}

/** A Run job issued this student their voucher. */
export async function recordRunGood(
  db: Db,
  runId: number,
  jobId: number,
  cc: number,
  voucherId: number,
): Promise<void> {
  await db.$executeRaw`
        INSERT INTO voucher_run_students (run_id, student_id, status, job_id, voucher_id, created_at, updated_at)
        VALUES (${runId}, ${cc}, 'GOOD', ${jobId}, ${voucherId}, now(), now())
        ON CONFLICT (run_id, student_id) DO UPDATE
           SET status = 'GOOD', job_id = EXCLUDED.job_id, voucher_id = EXCLUDED.voucher_id, updated_at = now()
         WHERE voucher_run_students.status IN ('HELD', 'EXCLUDED')`;
}

/**
 * A RUN_LATE job finished one student: issued, or not (back to HELD with the reason).
 * Matches on the ISSUING rows rather than late_job_id alone, because the job can
 * finish before the Run has stamped its id on them.
 */
export async function recordRunLateOutcome(
  db: Db,
  lateJobId: number,
  cc: number,
  outcome: { voucherId: number } | { error: string },
): Promise<void> {
  if ('voucherId' in outcome) {
    await db.$executeRaw`
            UPDATE voucher_run_students
               SET status = 'LATE_ISSUED', voucher_id = ${outcome.voucherId}, late_job_id = ${lateJobId}, last_error = NULL, updated_at = now()
             WHERE student_id = ${cc} AND status = 'ISSUING' AND (late_job_id = ${lateJobId} OR late_job_id IS NULL)`;
  } else {
    await db.$executeRaw`
            UPDATE voucher_run_students
               SET status = 'HELD', late_job_id = ${lateJobId}, last_error = ${outcome.error.slice(0, 1000)}, updated_at = now()
             WHERE student_id = ${cc} AND status = 'ISSUING' AND (late_job_id = ${lateJobId} OR late_job_id IS NULL)`;
  }
}
