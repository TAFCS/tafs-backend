import {
  addSplit,
  classifyAllocation,
  collectionParts,
  depositMatchesBuckets,
  emptySplit,
  feeMonthsLabel,
  paymentMethodLabel,
  paymentMethodOrder,
  summarizeDeposit,
  type CollectionAllocationInput,
  type CollectionDepositInput,
} from './collections-summary';

// TAFSD-640: every rupee received goes to one place, and the places add back to the money.

const m = (year: number, month: number) => year * 12 + month;
const SEP_2026 = m(2026, 9);

const head = (
  amount: number,
  feeMonth: number,
  headFeeDate: string,
  voucherFeeDate: string | null = headFeeDate,
): CollectionAllocationInput => ({
  type: 'FEE_HEAD',
  amount,
  feeMonth,
  headFeeDate,
  voucherFeeDate,
});

const deposit = (
  allocations: CollectionAllocationInput[],
  over: Partial<CollectionDepositInput> = {},
): CollectionDepositInput => {
  const allocated = allocations
    .filter((a) => a.type !== 'DISCOUNT')
    .reduce((s, a) => s + a.amount, 0);
  return {
    id: 1,
    receivedMonth: SEP_2026,
    totalAmount: allocated,
    excessAmount: 0,
    fromCredit: false,
    allocations,
    ...over,
  };
};

const reconciles = (s: ReturnType<typeof summarizeDeposit>) =>
  expect(s.cash + s.fromCredit).toBeCloseTo(
    s.current +
      s.defaulters +
      s.advance +
      s.lateFee +
      s.toCredit +
      s.unallocated,
    2,
  );

describe('Collections Summary', () => {
  it('a September voucher paid in September is current month', () => {
    const s = summarizeDeposit(deposit([head(10_000, SEP_2026, '2026-09-01')]));
    expect(s).toMatchObject({
      cash: 10_000,
      current: 10_000,
      defaulters: 0,
      advance: 0,
      collected: 10_000,
    });
    expect(s.buckets).toEqual(['CURRENT']);
    reconciles(s);
  });

  it('splits arrears carried onto the voucher from the current month', () => {
    const s = summarizeDeposit(
      deposit([
        head(7_500, m(2026, 7), '2026-07-01', '2026-09-01'),
        head(7_500, m(2026, 8), '2026-08-01', '2026-09-01'),
        head(10_000, SEP_2026, '2026-09-01'),
        {
          type: 'SURCHARGE',
          amount: 2_000,
          feeMonth: null,
          headFeeDate: null,
          voucherFeeDate: '2026-09-01',
        },
      ]),
    );
    expect(s).toMatchObject({
      current: 10_000,
      defaulters: 17_000,
      advance: 0,
    });
    expect(s.buckets).toEqual(['CURRENT', 'DEFAULTERS']);
    reconciles(s);
  });

  it('a quarterly voucher paid in its first month is current, then advance', () => {
    const s = summarizeDeposit(
      deposit([
        head(10_000, SEP_2026, '2026-09-01'),
        head(10_000, m(2026, 10), '2026-09-01'),
        head(10_000, m(2026, 11), '2026-09-01'),
      ]),
    );
    expect(s).toMatchObject({
      current: 10_000,
      advance: 20_000,
      defaulters: 0,
    });
    expect(feeMonthsLabel(s.feeMonths)).toBe('Sep 2026 – Nov 2026');
    reconciles(s);
  });

  it('a whole year paid up front is advance past the month received, across the year end', () => {
    const allocations = Array.from({ length: 12 }, (_, i) => {
      const month = ((8 + i) % 12) + 1; // Sep .. Aug
      const year = month >= 9 ? 2026 : 2027;
      return head(10_000, m(year, month), '2026-09-01');
    });
    const s = summarizeDeposit(deposit(allocations));
    expect(s).toMatchObject({
      current: 10_000,
      advance: 110_000,
      defaulters: 0,
      collected: 120_000,
    });
    reconciles(s);
  });

  it('a single-month voucher paid late stays current: it carried no arrears', () => {
    const s = summarizeDeposit(
      deposit([head(10_000, SEP_2026, '2026-09-01')], {
        receivedMonth: m(2026, 10),
      }),
    );
    expect(s).toMatchObject({ current: 10_000, defaulters: 0 });
  });

  it('with no voucher on record, an earlier fee month is an arrear', () => {
    expect(
      classifyAllocation(head(1, m(2026, 8), '2026-08-01', null), SEP_2026),
    ).toBe('DEFAULTERS');
    expect(
      classifyAllocation(head(1, SEP_2026, '2026-09-01', null), SEP_2026),
    ).toBe('CURRENT');
    expect(
      classifyAllocation(head(1, m(2026, 10), '2026-10-01', null), SEP_2026),
    ).toBe('ADVANCE');
  });

  it('a late fee is its own column, and a discount is not money', () => {
    const s = summarizeDeposit(
      deposit([
        head(10_000, SEP_2026, '2026-09-01'),
        {
          type: 'LATE_FEE',
          amount: 500,
          feeMonth: null,
          headFeeDate: null,
          voucherFeeDate: '2026-09-01',
        },
        {
          type: 'DISCOUNT',
          amount: 2_000,
          feeMonth: null,
          headFeeDate: null,
          voucherFeeDate: '2026-09-01',
        },
      ]),
    );
    expect(s).toMatchObject({
      current: 10_000,
      lateFee: 500,
      collected: 10_500,
      discountApplied: 2_000,
      cash: 10_500,
    });
    expect(s.buckets).toEqual(['CURRENT']);
    reconciles(s);
  });

  it('a credit payment is not cash, and an overpayment goes to family credit', () => {
    const credit = summarizeDeposit(
      deposit([head(10_000, SEP_2026, '2026-09-01')], { fromCredit: true }),
    );
    expect(credit).toMatchObject({
      cash: 0,
      fromCredit: 10_000,
      current: 10_000,
    });
    reconciles(credit);

    const over = summarizeDeposit(
      deposit([head(10_000, SEP_2026, '2026-09-01')], {
        totalAmount: 12_000,
        excessAmount: 2_000,
      }),
    );
    expect(over).toMatchObject({
      cash: 12_000,
      toCredit: 2_000,
      collected: 10_000,
      unallocated: 0,
    });
    reconciles(over);
  });

  it('old money with no allocation is unallocated, not lost', () => {
    const s = summarizeDeposit(deposit([], { totalAmount: 5_000 }));
    expect(s).toMatchObject({ cash: 5_000, collected: 0, unallocated: 5_000 });
    expect(s.buckets).toEqual([]);
    reconciles(s);
  });

  it('totals add up across deposits', () => {
    const total = [
      summarizeDeposit(deposit([head(10_000, SEP_2026, '2026-09-01')])),
      summarizeDeposit(
        deposit([head(5_000, m(2026, 10), '2026-09-01')], { fromCredit: true }),
      ),
    ].reduce((t, s) => addSplit(t, s), emptySplit());
    expect(total).toMatchObject({
      cash: 10_000,
      fromCredit: 5_000,
      current: 10_000,
      advance: 5_000,
      collected: 15_000,
    });
  });

  it('an empty bucket filter keeps every deposit', () => {
    expect(depositMatchesBuckets({ buckets: [] }, [])).toBe(true);
    expect(depositMatchesBuckets({ buckets: ['CURRENT'] }, undefined)).toBe(
      true,
    );
    expect(
      depositMatchesBuckets({ buckets: ['CURRENT', 'ADVANCE'] }, ['ADVANCE']),
    ).toBe(true);
    expect(
      depositMatchesBuckets({ buckets: ['CURRENT'] }, ['DEFAULTERS']),
    ).toBe(false);
  });

  it('labels gapped fee months as separate runs', () => {
    expect(
      feeMonthsLabel([m(2026, 7), m(2026, 8), m(2026, 12), m(2027, 1)]),
    ).toBe('Jul 2026 – Aug 2026, Dec 2026 – Jan 2027');
    expect(feeMonthsLabel([m(2026, 12)])).toBe('Dec 2026');
    expect(feeMonthsLabel([])).toBe('');
  });

  describe('money parts (group by money)', () => {
    const mixed = () =>
      summarizeDeposit(
        deposit(
          [
            head(7_500, m(2026, 8), '2026-08-01', '2026-09-01'),
            head(10_000, SEP_2026, '2026-09-01'),
            head(10_000, m(2026, 10), '2026-09-01'),
            head(10_000, m(2026, 11), '2026-09-01'),
            {
              type: 'LATE_FEE',
              amount: 500,
              feeMonth: null,
              headFeeDate: null,
              voucherFeeDate: '2026-09-01',
            },
          ],
          { totalAmount: 40_000, excessAmount: 2_000 },
        ),
      );

    it('puts each rupee in one part, with the months that part paid', () => {
      const parts = collectionParts(mixed());
      expect(parts).toEqual([
        { part: 'CURRENT', amount: 10_000, feeMonths: [SEP_2026] },
        { part: 'DEFAULTERS', amount: 7_500, feeMonths: [m(2026, 8)] },
        {
          part: 'ADVANCE',
          amount: 20_000,
          feeMonths: [m(2026, 10), m(2026, 11)],
        },
        { part: 'LATE_FEE', amount: 500, feeMonths: [] },
        { part: 'TO_CREDIT', amount: 2_000, feeMonths: [] },
      ]);
      expect(parts.reduce((t, p) => t + p.amount, 0)).toBe(40_000);
    });

    it('a bucket filter keeps only those buckets', () => {
      expect(
        collectionParts(mixed(), ['ADVANCE', 'DEFAULTERS']).map((p) => p.part),
      ).toEqual(['DEFAULTERS', 'ADVANCE']);
    });

    it('money with no allocation is its own part', () => {
      const s = summarizeDeposit(deposit([], { totalAmount: 5_000 }));
      expect(collectionParts(s)).toEqual([
        { part: 'UNALLOCATED', amount: 5_000, feeMonths: [] },
      ]);
    });
  });

  it('names payment methods as the webapp does, in its order', () => {
    expect(paymentMethodLabel('online')).toBe('IBFT');
    expect(paymentMethodLabel('bank_transfer')).toBe('BANK TRANSFER');
    expect(paymentMethodLabel('new_channel')).toBe('NEW CHANNEL');
    expect(paymentMethodLabel(null)).toBe('NOT RECORDED');
    expect(paymentMethodOrder('cash')).toBeLessThan(
      paymentMethodOrder('online'),
    );
    expect(paymentMethodOrder('new_channel')).toBeGreaterThan(
      paymentMethodOrder('ubl'),
    );
  });
});
