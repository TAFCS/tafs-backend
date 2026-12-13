/**
 * TAFSD-729: dates for a voucher issued late by a Run.
 *
 * A held student who clears their dues gets the dates of the Run job that held
 * them, unless the job's due date is less than 4 days away (or already gone).
 * Then due date and expiry are both 4 days from today, moved forward past any
 * Saturday, Sunday or campus-wide student holiday.
 *
 * This differs on purpose from PAY IMMEDIATELY (src/modules/vouchers/CLAUDE.md),
 * which moves only a Sunday.
 *
 * All dates are YYYY-MM-DD Pakistan calendar dates.
 */

export const LATE_PAYER_DAYS = 4;

const DAY_MS = 24 * 60 * 60 * 1000;
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;

export function todayPktKey(now = new Date()): string {
  return new Date(now.getTime() + PKT_OFFSET_MS).toISOString().slice(0, 10);
}

export function dateKey(d: Date | string): string {
  return (typeof d === 'string' ? new Date(d) : d).toISOString().slice(0, 10);
}

export function addDaysKey(key: string, days: number): string {
  return new Date(new Date(`${key}T00:00:00.000Z`).getTime() + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function isWeekend(key: string): boolean {
  const dow = new Date(`${key}T00:00:00.000Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

/** First day on or after `key` that is not a weekend or one of `holidays`. */
export function nextWorkingDay(
  key: string,
  holidays: ReadonlySet<string>,
): string {
  let d = key;
  // A run of off days is bounded; 60 is a safety stop, not a rule.
  for (let i = 0; i < 60 && (isWeekend(d) || holidays.has(d)); i++)
    d = addDaysKey(d, 1);
  return d;
}

/** Today + 4, moved past weekends and holidays. */
export function latePayerDate(
  today: string,
  holidays: ReadonlySet<string>,
): string {
  return nextWorkingDay(addDaysKey(today, LATE_PAYER_DAYS), holidays);
}

export interface LateVoucherDates {
  issue_date: string;
  due_date: string;
  validity_date: string;
  /** true when the job's dates were replaced by today + 4. */
  shifted: boolean;
}

/**
 * Keep the job's due date and expiry while at least 4 days remain until the
 * due date; otherwise both become today + 4 (working day).
 */
export function lateVoucherDates(
  today: string,
  job: { due_date: Date | string; validity_date?: Date | string | null },
  holidays: ReadonlySet<string>,
): LateVoucherDates {
  const due = dateKey(job.due_date);
  const validity = job.validity_date ? dateKey(job.validity_date) : due;
  const daysLeft = Math.round(
    (new Date(`${due}T00:00:00.000Z`).getTime() -
      new Date(`${today}T00:00:00.000Z`).getTime()) /
      DAY_MS,
  );
  if (daysLeft >= LATE_PAYER_DAYS) {
    return {
      issue_date: today,
      due_date: due,
      validity_date: validity < due ? due : validity,
      shifted: false,
    };
  }
  const late = latePayerDate(today, holidays);
  return {
    issue_date: today,
    due_date: late,
    validity_date: late,
    shifted: true,
  };
}
