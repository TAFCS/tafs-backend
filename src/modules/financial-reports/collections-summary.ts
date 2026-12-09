/**
 * TAFSD-640: Collections Summary — the money received in a period, each rupee
 * split by what it paid for. Pure, so the money rules are tested apart from
 * the database (collections-summary.spec.ts); the queries and sheets live in
 * FinancialReportsService.listCollections / exportCollections.
 *
 * Per deposit_allocations row:
 *   SURCHARGE                                         -> DEFAULTERS
 *   FEE_HEAD carried onto the voucher as an arrear    -> DEFAULTERS
 *     (head fee_date < voucher fee_date, as VouchersService.computeArrears)
 *   FEE_HEAD for a month after the month received     -> ADVANCE
 *   any other FEE_HEAD                                -> CURRENT
 *   LATE_FEE                                          -> late fee, its own column
 *   DISCOUNT                                          -> not money; counted apart
 *
 * A single-month voucher paid late stays CURRENT: it carried no arrears.
 * An allocation with no voucher (old data) falls back to comparing the fee
 * month with the month received.
 *
 * Per deposit, and so for any sum of deposits:
 *   cash + fromCredit = current + defaulters + advance + lateFee + toCredit + unallocated
 *
 * TAFSD-710: each payment is also listed under exactly one group (paymentGroupOf),
 * so N payments are N rows; the row still shows how its money splits.
 */

export const COLLECTION_BUCKETS = ['CURRENT', 'DEFAULTERS', 'ADVANCE'] as const;
export type CollectionBucket = (typeof COLLECTION_BUCKETS)[number];

export const COLLECTION_BUCKET_LABELS: Record<CollectionBucket, string> = {
  CURRENT: 'Current month',
  DEFAULTERS: 'Defaulters (arrears)',
  ADVANCE: 'Advance',
};

/** The Summary table's rows: one per day, campus, class or payment method. */
export const COLLECTION_SUMMARY_BY = [
  'day',
  'campus',
  'class',
  'payment_method',
] as const;
export type CollectionSummaryBy = (typeof COLLECTION_SUMMARY_BY)[number];

/**
 * The payments list's groups, as on the other reports: a heading per group,
 * its payments, a subtotal. Each payment is in one group. `money` is the
 * payment's PaymentGroup.
 */
export const COLLECTION_GROUP_BY = [
  'none',
  'money',
  'class',
  'section',
  'family',
] as const;
export type CollectionGroupBy = (typeof COLLECTION_GROUP_BY)[number];

/**
 * TAFSD-710: the one group a payment is listed under.
 *   DEFAULTERS  it paid arrears, even if it also paid months ahead
 *   ADVANCE     no arrears, but it paid a month after the month received
 *   CURRENT     only the voucher's own month
 *   OTHER       none of those: a late fee alone, money kept as family credit,
 *               or old data with no allocation
 */
export const PAYMENT_GROUPS = [
  'CURRENT',
  'DEFAULTERS',
  'ADVANCE',
  'OTHER',
] as const;
export type PaymentGroup = (typeof PAYMENT_GROUPS)[number];

export const PAYMENT_GROUP_LABELS: Record<PaymentGroup, string> = {
  ...COLLECTION_BUCKET_LABELS,
  OTHER: 'Other (late fee or family credit only)',
};

export function paymentGroupOf(
  s: Pick<CollectionSplit, 'current' | 'defaulters' | 'advance'>,
): PaymentGroup {
  if (s.defaulters > 0) return 'DEFAULTERS';
  if (s.advance > 0) return 'ADVANCE';
  if (s.current > 0) return 'CURRENT';
  return 'OTHER';
}

export interface CollectionAllocationInput {
  /** deposit_allocations.type: FEE_HEAD, LATE_FEE, SURCHARGE or DISCOUNT. */
  type: string;
  amount: number;
  /** The head's fee month as monthAbsoluteIndex: year * 12 + month (1-12). Null when unknown. */
  feeMonth: number | null;
  /** The head's fee_date, YYYY-MM-DD. */
  headFeeDate: string | null;
  /** The fee_date of the voucher the money was paid on, YYYY-MM-DD. */
  voucherFeeDate: string | null;
}

export interface CollectionDepositInput {
  id: number;
  /** Month the money was received, Pakistan time, as year * 12 + month (1-12). */
  receivedMonth: number;
  /** Cash for a cash deposit; the credit spent for a credit payment (Rule E). */
  totalAmount: number;
  /** What went to family credit. */
  excessAmount: number;
  fromCredit: boolean;
  allocations: CollectionAllocationInput[];
}

export interface CollectionSplit {
  cash: number;
  fromCredit: number;
  current: number;
  defaulters: number;
  advance: number;
  lateFee: number;
  /** current + defaulters + advance + lateFee: what reached fees. */
  collected: number;
  toCredit: number;
  /** Money on a deposit with no allocation behind it (old data only). */
  unallocated: number;
  /** DISCOUNT allocations: not money. */
  discountApplied: number;
}

export interface CollectionDepositSummary extends CollectionSplit {
  id: number;
  /** Fee months the FEE_HEAD money paid, ascending, as year * 12 + month. */
  feeMonths: number[];
  /** The one group the payment is listed under. */
  group: PaymentGroup;
}

const round = (n: number) => Math.round(n * 100) / 100;

export function emptySplit(): CollectionSplit {
  return {
    cash: 0,
    fromCredit: 0,
    current: 0,
    defaulters: 0,
    advance: 0,
    lateFee: 0,
    collected: 0,
    toCredit: 0,
    unallocated: 0,
    discountApplied: 0,
  };
}

/** Where one allocation's money goes; null for a discount or an unknown type. */
export function classifyAllocation(
  a: CollectionAllocationInput,
  receivedMonth: number,
): CollectionBucket | 'LATE_FEE' | null {
  if (a.type === 'SURCHARGE') return 'DEFAULTERS';
  if (a.type === 'LATE_FEE') return 'LATE_FEE';
  if (a.type !== 'FEE_HEAD') return null;

  if (a.headFeeDate && a.voucherFeeDate) {
    if (a.headFeeDate < a.voucherFeeDate) return 'DEFAULTERS';
  } else if (a.feeMonth != null && a.feeMonth < receivedMonth) {
    return 'DEFAULTERS';
  }
  if (a.feeMonth != null && a.feeMonth > receivedMonth) return 'ADVANCE';
  return 'CURRENT';
}

export function summarizeDeposit(
  d: CollectionDepositInput,
): CollectionDepositSummary {
  const s = emptySplit();
  const months = new Set<number>();
  if (d.fromCredit) s.fromCredit = round(d.totalAmount);
  else s.cash = round(d.totalAmount);
  s.toCredit = round(d.excessAmount);

  for (const a of d.allocations) {
    const bucket = classifyAllocation(a, d.receivedMonth);
    if (bucket === null) {
      if (a.type === 'DISCOUNT')
        s.discountApplied = round(s.discountApplied + a.amount);
      continue;
    }
    if (bucket === 'LATE_FEE') s.lateFee = round(s.lateFee + a.amount);
    else if (bucket === 'CURRENT') s.current = round(s.current + a.amount);
    else if (bucket === 'DEFAULTERS')
      s.defaulters = round(s.defaulters + a.amount);
    else s.advance = round(s.advance + a.amount);
    if (a.type === 'FEE_HEAD' && a.feeMonth != null) months.add(a.feeMonth);
  }
  s.collected = round(s.current + s.defaulters + s.advance + s.lateFee);
  s.unallocated = round(s.cash + s.fromCredit - s.collected - s.toCredit);

  return {
    id: d.id,
    ...s,
    feeMonths: [...months].sort((x, y) => x - y),
    group: paymentGroupOf(s),
  };
}

/** Adds one split into a running total, in place. */
export function addSplit(
  into: CollectionSplit,
  s: CollectionSplit,
): CollectionSplit {
  for (const key of Object.keys(into) as (keyof CollectionSplit)[]) {
    into[key] = round(into[key] + s[key]);
  }
  return into;
}

/** Empty `wanted` = every payment (Rule 1: an untouched filter hides nothing). */
export function depositMatchesBuckets(
  d: { group: PaymentGroup },
  wanted?: readonly CollectionBucket[],
): boolean {
  if (!wanted?.length) return true;
  return (wanted as readonly string[]).includes(d.group);
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** year * 12 + month (1-12) -> "Sep 2026". */
export function monthLabel(index: number): string {
  const year = Math.floor((index - 1) / 12);
  const month = index - year * 12;
  return `${MONTHS[month - 1]} ${year}`;
}

/** Ascending fee months as runs: "Jul 2026 – Sep 2026, Dec 2026". */
export function feeMonthsLabel(months: readonly number[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < months.length) {
    let j = i;
    while (j + 1 < months.length && months[j + 1] === months[j] + 1) j++;
    parts.push(
      i === j
        ? monthLabel(months[i])
        : `${monthLabel(months[i])} – ${monthLabel(months[j])}`,
    );
    i = j + 1;
  }
  return parts.join(', ');
}

/**
 * deposits.payment_method as the school writes it: the webapp's
 * PAYMENT_METHODS labels (src/lib/payment-methods.ts), in that order.
 */
export const PAYMENT_METHOD_LABELS: ReadonlyArray<[string, string]> = [
  ['cash', 'CASH'],
  ['bank_transfer', 'BANK TRANSFER'],
  ['cheque', 'CHEQUE'],
  ['online', 'IBFT'],
  ['pos', 'POS'],
  ['pay_order', 'PAY ORDER'],
  ['meezan', 'MEEZAN BANK'],
  ['family_credit', 'FAMILY CREDIT'],
  ['ubl', 'UBL'],
];

export function paymentMethodLabel(method: string | null | undefined): string {
  const m = method?.trim() ?? '';
  if (!m) return 'NOT RECORDED';
  return (
    PAYMENT_METHOD_LABELS.find(([v]) => v === m)?.[1] ??
    m.replace(/_/g, ' ').toUpperCase()
  );
}
