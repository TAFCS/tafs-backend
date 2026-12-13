/**
 * Pakistan time (Asia/Karachi, UTC+5, no DST) for code that must not depend on
 * the server's own clock zone. The container runs on UTC (TZ=UTC in the
 * Dockerfile), so `setHours`, `getDate`, `new Date(y, m, d)` and
 * `toISOString().slice(0, 10)` all read UTC, which is 5 hours behind PKT.
 *
 * Conventions:
 * - A "key" is a PKT calendar date as 'YYYY-MM-DD'.
 * - A @db.Date column holds that calendar date at 00:00 UTC; `pktToday()`
 *   returns today's PKT date in that same form, so it compares directly.
 * - `pktDayStart` / `pktDayAfter` are real instants (PKT midnight), for
 *   filtering timestamp columns by PKT calendar day.
 */

export const PKT_TZ = 'Asia/Karachi';
const PKT_OFFSET = '+05:00';

/** PKT calendar date of an instant, as 'YYYY-MM-DD'. Defaults to now. */
export function pktDateKey(instant: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: PKT_TZ }).format(instant);
}

/** Today's PKT date at 00:00 UTC — the shape a @db.Date column stores. */
export function pktToday(now: Date = new Date()): Date {
  return new Date(`${pktDateKey(now)}T00:00:00.000Z`);
}

/** The calendar date of a @db.Date value, at 00:00 UTC (drops any time part). */
export function dateOnly(value: Date | string): Date {
  const d = new Date(value);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** The instant a PKT day starts (00:00 PKT), for a 'YYYY-MM-DD' key. */
export function pktDayStart(key: string): Date {
  return new Date(`${key}T00:00:00.000${PKT_OFFSET}`);
}

/** The instant the PKT day after `key` starts: the exclusive end of that day. */
export function pktDayAfter(key: string): Date {
  return new Date(pktDayStart(key).getTime() + 24 * 60 * 60 * 1000);
}

/** The instant of a PKT wall-clock time ('HH:mm' or 'HH:mm:ss') on a PKT date key. */
export function pktWallTime(key: string, time: string): Date {
  const [h, m = 0, s = 0] = time.split(':').map(Number);
  const hh = String(h).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return new Date(`${key}T${hh}:${mm}:${ss}.000${PKT_OFFSET}`);
}
