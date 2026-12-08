/**
 * TAFSD-699: a break is only the part of an OUT -> IN gap that falls inside the
 * scheduled shift (reporting time to leaving time). Before, every gap counted
 * in full, so a stray punch after the shift ended turned the evening into a
 * break: 07:23 / 14:24 / 19:07 with a 14:20 shift end was charged 283 minutes.
 *
 * Scan times and expected times are both wall-clock values in UTC fields, so
 * the shift bounds are placed on the gap's own date by hours and minutes.
 * A missing bound leaves that side of the gap unclipped. A shift whose end is
 * not after its start (bad or overnight timings) clips nothing, which is the
 * behaviour before this existed.
 */
export function clipGapToShift(
  out: Date,
  nextIn: Date,
  shiftStart: Date | null | undefined,
  shiftEnd: Date | null | undefined,
): { start: Date; end: Date } | null {
  const onDay = (t: Date) => {
    const d = new Date(out);
    d.setUTCHours(t.getUTCHours(), t.getUTCMinutes(), 0, 0);
    return d;
  };
  const lo = shiftStart ? onDay(shiftStart) : null;
  const hi = shiftEnd ? onDay(shiftEnd) : null;
  let start = out;
  let end = nextIn;
  if (!(lo && hi && hi.getTime() <= lo.getTime())) {
    if (lo && lo.getTime() > start.getTime()) start = lo;
    if (hi && hi.getTime() < end.getTime()) end = hi;
  }
  return end.getTime() > start.getTime() ? { start, end } : null;
}

/**
 * Break minutes for one day of punches, paired the ZK way (even index = IN,
 * odd = OUT; a break is OUT at i to IN at i + 1), counting only time inside
 * the shift. Not rounded.
 */
export function shiftBreakMinutes(
  scansForOneDay: { scan_time: Date }[],
  shiftStart: Date | null | undefined,
  shiftEnd: Date | null | undefined,
): number {
  let minutes = 0;
  for (let i = 1; i + 1 < scansForOneDay.length; i += 2) {
    const gap = clipGapToShift(
      scansForOneDay[i].scan_time,
      scansForOneDay[i + 1].scan_time,
      shiftStart,
      shiftEnd,
    );
    if (gap) minutes += (gap.end.getTime() - gap.start.getTime()) / 60000;
  }
  return minutes;
}
