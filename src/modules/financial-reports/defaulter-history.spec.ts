import { Prisma } from '@prisma/client';
import {
  arrearKeysToMonths,
  buildDefaulterSnapshotRows,
  compareSnapshots,
  filterSnapshotRows,
  rowFromStored,
  rowToStored,
  snapshotTotals,
  sortSnapshotRows,
  floorToMinute,
  formatPktTime,
  pktDateOf,
  type DefaulterSnapshotRow,
} from './defaulter-history';
import { sourceLine } from './defaulter-history.service';

const row = (over: Partial<DefaulterSnapshotRow> & { student_id: number }): DefaulterSnapshotRow => ({
  gr_number: `GR${over.student_id}`,
  student_name: `Student ${over.student_id}`,
  family_id: null,
  campus_id: 1,
  campus: 'Gulistan-e-Johar',
  class_id: 10,
  class_name: 'IX',
  section_id: 20,
  section: 'A',
  segment_id: 3,
  student_status: 'ENROLLED',
  category: 'ARREARS',
  months_behind: 1,
  arrear_months: ['2026-10'],
  arrears_outstanding: 10000,
  lps: 1000,
  severity: 'WATCH',
  ...over,
});

describe('arrearKeysToMonths (TAFSD-675)', () => {
  const terms = new Map([
    [10, 8], // Aug-Jul
    [11, 4], // Apr-Mar
  ]);

  it('resolves the academic year by the class term, like the live strip', () => {
    // March of 2025-2026: an Aug-Jul class means March 2026, an Apr-Mar class too.
    expect(arrearKeysToMonths(['2025-2026_3', '2025-2026_9'], 10, terms)).toEqual(['2025-09', '2026-03']);
    // June of 2026-2027: Aug-Jul → June 2027; Apr-Mar → June 2026.
    expect(arrearKeysToMonths(['2026-2027_6'], 10, terms)).toEqual(['2027-06']);
    expect(arrearKeysToMonths(['2026-2027_6'], 11, terms)).toEqual(['2026-06']);
  });

  it('drops junk keys and duplicates', () => {
    expect(arrearKeysToMonths(['bad', '2026-2027_13', '2026-2027_9', '2026-2027_9'], 10, terms)).toEqual(['2026-09']);
  });
});

describe('snapshot filters', () => {
  const rows = [
    row({ student_id: 1, campus_id: 1, months_behind: 1, severity: 'WATCH' }),
    row({ student_id: 2, campus_id: 2, months_behind: 3, severity: 'SEVERE', class_id: 11 }),
    row({ student_id: 3, category: 'EXPIRING', months_behind: 0, severity: 'EXPIRING', arrear_months: [] }),
    row({ student_id: 4, student_status: 'LEFT', months_behind: 5, severity: 'CRITICAL' }),
  ];
  const ids = (r: DefaulterSnapshotRow[]) => r.map((x) => x.student_id);

  it('empty filters keep everyone, EXPIRING included', () => {
    expect(ids(filterSnapshotRows(rows, {}))).toEqual([1, 2, 3, 4]);
  });

  it('multi-select lists match any value', () => {
    expect(ids(filterSnapshotRows(rows, { campus_id: [2] }))).toEqual([2]);
    expect(ids(filterSnapshotRows(rows, { student_status: ['ENROLLED', 'LEFT'] }))).toEqual([1, 2, 3, 4]);
    expect(ids(filterSnapshotRows(rows, { category: ['EXPIRING'] }))).toEqual([3]);
    expect(ids(filterSnapshotRows(rows, { severity: ['SEVERE', 'CRITICAL'] }))).toEqual([2, 4]);
  });

  it('a months range drops EXPIRING, like the live list', () => {
    expect(ids(filterSnapshotRows(rows, { min_months_behind: 3 }))).toEqual([2, 4]);
    expect(ids(filterSnapshotRows(rows, { min_months_behind: 1, max_months_behind: 3 }))).toEqual([1, 2]);
  });

  it('the allowed set (scope, fee endowment, …) narrows the rows', () => {
    expect(ids(filterSnapshotRows(rows, { allowed_student_ids: new Set([1, 4]) }))).toEqual([1, 4]);
    expect(ids(filterSnapshotRows(rows, { allowed_student_ids: null }))).toEqual([1, 2, 3, 4]);
  });
});

describe('sortSnapshotRows', () => {
  it('worst first: months behind, then amount, then name', () => {
    const rows = [
      row({ student_id: 1, months_behind: 1, arrears_outstanding: 5000 }),
      row({ student_id: 2, months_behind: 3, arrears_outstanding: 1000 }),
      row({ student_id: 3, months_behind: 3, arrears_outstanding: 9000 }),
    ];
    expect(sortSnapshotRows(rows).map((r) => r.student_id)).toEqual([3, 2, 1]);
    expect(sortSnapshotRows(rows, 'arrears_outstanding').map((r) => r.student_id)).toEqual([3, 1, 2]);
    expect(sortSnapshotRows(rows, 'student_name').map((r) => r.student_id)).toEqual([1, 2, 3]);
  });
});

describe('compareSnapshots', () => {
  const from = [
    row({ student_id: 1, arrears_outstanding: 10000 }), // cleared
    row({ student_id: 2, arrears_outstanding: 20000, months_behind: 2 }), // changed amount
    row({ student_id: 3, arrears_outstanding: 5000 }), // unchanged
    row({ student_id: 5, campus_id: 1, arrears_outstanding: 7000 }), // moved campus 1 → 2, same amount
  ];
  const to = [
    row({ student_id: 2, arrears_outstanding: 35000, months_behind: 3 }),
    row({ student_id: 3, arrears_outstanding: 5000 }),
    row({ student_id: 4, arrears_outstanding: 12000 }), // became
    row({ student_id: 5, campus_id: 2, arrears_outstanding: 7000 }),
  ];

  it('splits into became / cleared / changed and leaves the unchanged out', () => {
    const r = compareSnapshots(from, to);
    expect(r.became.map((c) => c.student_id)).toEqual([4]);
    expect(r.cleared.map((c) => c.student_id)).toEqual([1]);
    expect(r.changed.map((c) => c.student_id)).toEqual([2]);
    expect(r.changed[0]).toMatchObject({ arrears_change: 15000, months_change: 1 });
    expect(r.became[0]).toMatchObject({ from: null, arrears_change: 12000 });
    expect(r.cleared[0]).toMatchObject({ to: null, arrears_change: -10000 });
    expect(r.totals).toEqual({ became: 1, cleared: 1, changed: 1, net_arrears_change: 17000 });
  });

  it('a category change alone counts as changed', () => {
    const a = [row({ student_id: 9, category: 'EXPIRING', months_behind: 0, severity: 'EXPIRING' })];
    const b = [row({ student_id: 9, category: 'ARREARS', months_behind: 0 })];
    expect(compareSnapshots(a, b).changed.map((c) => c.student_id)).toEqual([9]);
  });

  it('keeps a student when either side matches the filters', () => {
    const r = compareSnapshots(from, to, { campus_id: [2] });
    // Student 5 moved to campus 2 but owes the same: in scope, not a change.
    expect(r.became).toHaveLength(0);
    expect(r.changed).toHaveLength(0);
    const moved = compareSnapshots(
      [row({ student_id: 6, campus_id: 1, arrears_outstanding: 100 })],
      [row({ student_id: 6, campus_id: 2, arrears_outstanding: 300 })],
      { campus_id: [1] },
    );
    expect(moved.changed.map((c) => c.student_id)).toEqual([6]);
  });
});

describe('stored row round trip', () => {
  it('rowToStored → rowFromStored keeps every field', () => {
    const r = row({ student_id: 7, arrear_months: ['2026-09', '2026-10'], arrears_outstanding: 1234.5 });
    const stored = rowToStored(42, r);
    expect(stored.run_id).toBe(42);
    const back = rowFromStored({
      ...stored,
      arrears_outstanding: new Prisma.Decimal(stored.arrears_outstanding),
      lps: new Prisma.Decimal(stored.lps),
    });
    expect(back).toEqual(r);
  });

  it('totals add up', () => {
    expect(snapshotTotals([row({ student_id: 1 }), row({ student_id: 2, arrears_outstanding: 0.1, lps: 0.2 })])).toEqual({
      students: 2,
      arrears_outstanding: 10000.1,
      lps: 1000.2,
    });
  });
});

describe('buildDefaulterSnapshotRows', () => {
  const surcharge = (year: string, month: number, amount: number, paid = 0, waived = false) => ({
    arrear_year: year,
    arrear_month: month,
    amount: new Prisma.Decimal(amount),
    amount_paid: new Prisma.Decimal(paid),
    waived,
  });

  function mockPrisma() {
    return {
      students: {
        findMany: jest.fn().mockResolvedValue([
          {
            cc: 101, gr_number: 'G1', full_name: 'Ali', family_id: 7, status: 'ENROLLED',
            campus_id: 1, class_id: 10, section_id: 20, graduated_from_class_id: null,
            campuses: { campus_name: 'GJ' }, classes: { description: 'IX', segment_id: 3 },
            graduated_from_class: null, sections: { description: 'A' },
          },
          {
            cc: 102, gr_number: 'G2', full_name: 'Sara', family_id: null, status: 'GRADUATED',
            campus_id: 1, class_id: null, section_id: null, graduated_from_class_id: 11,
            campuses: { campus_name: 'GJ' }, classes: null,
            graduated_from_class: { description: 'A2' }, sections: null,
          },
          {
            cc: 103, gr_number: 'G3', full_name: 'Paid up', family_id: null, status: 'ENROLLED',
            campus_id: 1, class_id: 10, section_id: 20, graduated_from_class_id: null,
            campuses: { campus_name: 'GJ' }, classes: { description: 'IX', segment_id: 3 },
            graduated_from_class: null, sections: { description: 'A' },
          },
        ]),
      },
      classes: {
        findMany: jest.fn().mockResolvedValue([
          { id: 10, term_start_month: 8 },
          { id: 11, term_start_month: 8 },
        ]),
      },
      vouchers: {
        findMany: jest.fn().mockResolvedValue([
          {
            student_id: 101, status: 'OVERDUE', released_to_parent_at: new Date(),
            voucher_arrear_surcharges: [surcharge('2026-2027', 9, 1000), surcharge('2026-2027', 10, 1000, 1000)],
          },
          { student_id: 102, status: 'EXPIRED', released_to_parent_at: new Date(), voucher_arrear_surcharges: [] },
          // A stale EXPIRED voucher that owes nothing: not a defaulter (TAFSD-336).
          { student_id: 103, status: 'EXPIRED', released_to_parent_at: new Date(), voucher_arrear_surcharges: [] },
        ]),
      },
      $queryRaw: jest.fn().mockResolvedValue([
        { student_id: 101, arrears_outstanding: 37990, arrear_head_count: 2, oldest_arrear_fee_date: null, newest_arrear_fee_date: null },
        { student_id: 102, arrears_outstanding: 18995, arrear_head_count: 1, oldest_arrear_fee_date: null, newest_arrear_fee_date: null },
      ]),
    };
  }

  it('builds one row per defaulter with category, months, money and LPS', async () => {
    const prisma = mockPrisma();
    const rows = await buildDefaulterSnapshotRows(prisma as never, '2026-11-15');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      student_id: 101, category: 'ARREARS', months_behind: 2, arrear_months: ['2026-09', '2026-10'],
      arrears_outstanding: 37990, lps: 1000, severity: 'DEFAULTER', campus: 'GJ', class_name: 'IX', section: 'A',
      segment_id: 3, family_id: 7,
    });
    // A graduated student is filed under the class they graduated from.
    expect(rows[1]).toMatchObject({
      student_id: 102, category: 'EXPIRING', months_behind: 0, severity: 'EXPIRING', class_id: 11, class_name: 'A2',
    });
    // Money is asked as of the given day, not the server's today.
    const sql = prisma.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.values).toContain('2026-11-15');
    expect(prisma.students.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { deleted_at: null } }));
  });
});

describe('exact times (TAFSD-675 v2)', () => {
  // 19:00:43Z on 5 Dec = 00:00:43 PKT on 6 Dec: the midnight backup that starts 6 Dec.
  const midnightBackup = new Date('2026-12-05T19:00:43.355Z');

  it('the Pakistan day of an instant, not the UTC one', () => {
    expect(pktDateOf(midnightBackup)).toBe('2026-12-06');
    expect(pktDateOf(new Date('2026-11-15T11:00:12Z'))).toBe('2026-11-15');
  });

  it('prints Pakistan time as "15 Nov 2026, 4:00 PM"', () => {
    expect(formatPktTime(new Date('2026-11-15T11:00:12Z'))).toBe('15 Nov 2026, 4:00 PM');
    expect(formatPktTime(floorToMinute(midnightBackup))).toBe('6 Dec 2026, 12:00 AM');
    expect(formatPktTime(new Date('2026-11-15T18:30:00Z'))).toBe('15 Nov 2026, 11:30 PM');
  });

  it('floors to the minute', () => {
    expect(floorToMinute(midnightBackup).toISOString()).toBe('2026-12-05T19:00:00.000Z');
  });

  it('names where a list came from', () => {
    const at = new Date('2026-11-15T11:00:00Z');
    expect(sourceLine({ source: 'backup', taken_at: at })).toBe('FROM THE 4:00 PM BACKUP');
    expect(sourceLine({ source: 'nightly', taken_at: at })).toBe('SAVED NIGHTLY');
    expect(sourceLine({ source: 'live', taken_at: at })).toBe('LIVE');
  });
});
