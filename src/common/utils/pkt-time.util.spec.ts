import { dateOnly, pktDateKey, pktDayAfter, pktDayStart, pktToday, pktWallTime } from './pkt-time.util';

describe('pkt-time.util', () => {
  // 02:30 PKT on 13 Dec is still 12 Dec in UTC — the window the UTC clock got wrong.
  const earlyMorningPkt = new Date('2026-12-12T21:30:00.000Z');

  it('reads the PKT calendar date, not the UTC one', () => {
    expect(earlyMorningPkt.toISOString().slice(0, 10)).toBe('2026-12-12');
    expect(pktDateKey(earlyMorningPkt)).toBe('2026-12-13');
  });

  it('pktToday is the PKT date at 00:00 UTC, like a @db.Date value', () => {
    expect(pktToday(earlyMorningPkt).toISOString()).toBe('2026-12-13T00:00:00.000Z');
  });

  it('a voucher due 12 Dec is overdue at 02:30 PKT on 13 Dec', () => {
    const due = new Date('2026-12-12T00:00:00.000Z');
    expect(pktToday(earlyMorningPkt) > dateOnly(due)).toBe(true);
  });

  it('a voucher valid until 13 Dec is still valid all of 13 Dec PKT', () => {
    const validity = new Date('2026-12-13T00:00:00.000Z');
    const lateEveningPkt = new Date('2026-12-13T18:59:00.000Z'); // 23:59 PKT
    expect(pktToday(lateEveningPkt) > dateOnly(validity)).toBe(false);
  });

  it('a PKT day runs from 00:00 PKT to the next 00:00 PKT', () => {
    expect(pktDayStart('2026-12-13').toISOString()).toBe('2026-12-12T19:00:00.000Z');
    expect(pktDayAfter('2026-12-13').toISOString()).toBe('2026-12-13T19:00:00.000Z');
    expect(pktDayAfter('2026-12-31').toISOString()).toBe('2026-12-31T19:00:00.000Z');
  });

  it('pktWallTime places a cutoff at PKT wall-clock time', () => {
    expect(pktWallTime('2026-12-13', '16:00').toISOString()).toBe('2026-12-13T11:00:00.000Z');
    expect(pktWallTime('2026-12-13', '9:5').toISOString()).toBe('2026-12-13T04:05:00.000Z');
  });
});
