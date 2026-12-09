import { voucherArrearHeadGroups } from './defaulter-core';

/**
 * TAFSD-709: a split's balance voucher can carry real arrears as fee heads
 * with no surcharge row (the month's Rs 1,000 was paid on the receipt half).
 * The Defaulters report counts those months from the heads.
 */
const NOV = new Date('2026-11-01');
const head = (over: Partial<Record<string, unknown>> = {}) => ({
  student_fees: {
    fee_date: new Date('2026-10-01'),
    academic_year: '2026-2027',
    target_month: 10,
    amount: 9875,
    amount_before_discount: 9875,
    amount_paid: 0,
    status: 'ISSUED',
    is_discount: false,
    is_arrear_surcharge: false,
    ...over,
  } as any,
});

describe('voucherArrearHeadGroups (TAFSD-709)', () => {
  it('counts an unpaid head dated before the voucher fee date (CC 7948, #15643)', () => {
    const heads = [head(), head({ fee_date: NOV, target_month: 11, amount: 14975 })];
    expect(voucherArrearHeadGroups(NOV, heads)).toEqual(['2026-2027_10']);
  });

  it('never counts heads on the voucher’s own fee date: a year billed at once is one bill', () => {
    const year = Array.from({ length: 12 }, (_, i) => head({ fee_date: NOV, target_month: ((i + 7) % 12) + 1 }));
    expect(voucherArrearHeadGroups(NOV, year)).toEqual([]);
  });

  it('skips paid, discount, surcharge, waived and unbilled rows', () => {
    const heads = [
      head({ amount_paid: 9875 }),
      head({ is_discount: true, status: 'DISCOUNT', target_month: 9 }),
      head({ is_arrear_surcharge: true, target_month: 8 }),
      head({ status: 'WAIVED', target_month: 7 }),
      head({ status: 'NOT_ISSUED', target_month: 6 }),
    ];
    expect(voucherArrearHeadGroups(NOV, heads)).toEqual([]);
  });

  it('counts a part-paid month once, and distinct months separately (CC 4012)', () => {
    const heads = [
      head({ fee_date: new Date('2026-09-01'), target_month: 8, amount: 20995, amount_paid: 17995, status: 'PARTIALLY_PAID' }),
      head({ target_month: 10, amount: 20995 }),
      head({ target_month: 10, amount: 1666 }),
      head({ fee_date: NOV, target_month: 11 }),
    ];
    expect(voucherArrearHeadGroups(NOV, heads).sort()).toEqual(['2026-2027_10', '2026-2027_8']);
  });

  it('falls back to amount_before_discount when amount is null', () => {
    expect(voucherArrearHeadGroups(NOV, [head({ amount: null, amount_before_discount: 5000 })])).toEqual(['2026-2027_10']);
  });

  it('returns nothing for a voucher with no fee date', () => {
    expect(voucherArrearHeadGroups(null, [head()])).toEqual([]);
  });
});
