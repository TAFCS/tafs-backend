import { depositAmountInYear, paymentHistoryTotals, type PaymentHistoryFeeRow } from './payment-history-totals';

const TODAY = new Date('2026-12-06');
const NOV = new Date('2026-11-01');
const FUTURE = new Date('2027-01-01');

const head = (amount: number, paid: number, extra: Partial<PaymentHistoryFeeRow> = {}): PaymentHistoryFeeRow => ({
  amount,
  amount_paid: paid,
  fee_date: NOV,
  status: paid >= amount ? 'PAID' : paid > 0 ? 'PARTIALLY_PAID' : 'ISSUED',
  on_live_voucher: true,
  ...extra,
});
const discount = (amount: number, consumed: number, extra: Partial<PaymentHistoryFeeRow> = {}): PaymentHistoryFeeRow => ({
  amount,
  amount_paid: consumed,
  fee_date: NOV,
  status: 'DISCOUNT',
  is_discount: true,
  on_live_voucher: true,
  ...extra,
});

// CC 7165, 2026-27: voucher #10635 (Rs 13,995 of fees) and #14176 (12 months,
// Rs 272,599, with a Rs 39,656 advance discount). Fee Heads report: net billed
// Rs 246,938.
const cc7165Heads = (): PaymentHistoryFeeRow[] => [
  head(13995, 13995, { fee_date: new Date('2026-09-01') }),
  head(11415, 11415),
  ...Array.from({ length: 11 }, () => head(23744, 23744)),
];

describe('paymentHistoryTotals (TAFSD-668)', () => {
  it('subtracts a discount row from total due and its consumed amount from paid', () => {
    const t = paymentHistoryTotals([...cc7165Heads(), discount(39656, 39656)], TODAY);
    expect(t).toEqual({ total_due: 246938, total_paid: 246938, still_outstanding: 0 });
  });

  it('shows an over-collection as negative outstanding (discount left unused, heads paid in full)', () => {
    // The state deposit #7135 left CC 7165 in before it was corrected.
    const t = paymentHistoryTotals([...cc7165Heads(), discount(39656, 0)], TODAY);
    expect(t.total_due).toBe(246938);
    expect(t.total_paid).toBe(286594);
    expect(t.still_outstanding).toBe(-39656);
  });

  it('owes the net amount on an unpaid discounted voucher', () => {
    const t = paymentHistoryTotals([head(10000, 0), head(10000, 0), discount(4000, 0)], TODAY);
    expect(t).toEqual({ total_due: 16000, total_paid: 0, still_outstanding: 16000 });
  });

  it('owes the remainder after a part payment, discount not yet applied', () => {
    const t = paymentHistoryTotals([head(10000, 10000), head(10000, 0), discount(4000, 0)], TODAY);
    expect(t).toEqual({ total_due: 16000, total_paid: 10000, still_outstanding: 6000 });
  });

  it('leaves out rows that are not on a live voucher, discounts included', () => {
    const t = paymentHistoryTotals(
      [head(10000, 0), head(5000, 0, { on_live_voucher: false }), discount(2000, 0, { on_live_voucher: false })],
      TODAY,
    );
    expect(t).toEqual({ total_due: 10000, total_paid: 0, still_outstanding: 10000 });
  });

  it('counts only the paid part of a WAIVED head, and nothing outstanding on it', () => {
    const t = paymentHistoryTotals([head(10000, 3000, { status: 'WAIVED' })], TODAY);
    expect(t).toEqual({ total_due: 3000, total_paid: 3000, still_outstanding: 0 });
  });

  it('keeps fees not yet due out of outstanding, but in total due', () => {
    const t = paymentHistoryTotals([head(10000, 0, { fee_date: FUTURE }), discount(1000, 0, { fee_date: FUTURE })], TODAY);
    expect(t).toEqual({ total_due: 9000, total_paid: 0, still_outstanding: 0 });
  });

  it('reads Prisma Decimals and strings', () => {
    const t = paymentHistoryTotals(
      [head(0, 0, { amount: '100.50', amount_paid: { toString: () => '0.25' } as any })],
      TODAY,
    );
    expect(t).toEqual({ total_due: 100.5, total_paid: 0.25, still_outstanding: 100.25 });
  });
});

describe('depositAmountInYear (TAFSD-668)', () => {
  const Y = '2026-2027';
  const PREV = '2025-2026';

  it('counts the allocations on the selected year only', () => {
    expect(
      depositAmountInYear(
        [
          { amount: 1000, type: 'FEE_HEAD', student_fees: { academic_year: Y } },
          { amount: 2500, type: 'FEE_HEAD', student_fees: { academic_year: PREV } },
        ],
        Y,
      ),
    ).toBe(1000);
  });

  it('does not count DISCOUNT allocations as money', () => {
    expect(
      depositAmountInYear(
        [
          { amount: 232943, type: 'FEE_HEAD', student_fees: { academic_year: Y } },
          { amount: 39656, type: 'DISCOUNT', student_fees: { academic_year: Y } },
        ],
        Y,
      ),
    ).toBe(232943);
  });

  it('places a late fee or surcharge by its voucher year', () => {
    expect(
      depositAmountInYear(
        [
          { amount: 1000, type: 'LATE_FEE', student_fees: null, vouchers: { academic_year: Y } },
          { amount: 1000, type: 'SURCHARGE', student_fees: null, vouchers: { academic_year: PREV } },
        ],
        Y,
      ),
    ).toBe(1000);
  });

  it("lets a head's own year win over its voucher's", () => {
    expect(
      depositAmountInYear(
        [{ amount: 5000, type: 'FEE_HEAD', student_fees: { academic_year: PREV }, vouchers: { academic_year: Y } }],
        Y,
      ),
    ).toBe(0);
  });
});
