/**
 * TAFSD-668: the money totals on Payment History, kept pure so they are tested
 * apart from the database (payment-history-totals.spec.ts).
 *
 * Same rules as the Fee Heads report (backend CLAUDE.md, rules 5, 6 and 13):
 *
 *   TOTAL DUE    = heads' amount - discount rows' amount
 *                  (a discount is its own row, stored positive, and subtracts)
 *   TOTAL PAID   = heads' amount_paid - discount rows' amount_paid
 *                  (a discount that settles a head is written into that head's
 *                  amount_paid and into its own amount_paid as consumed, so
 *                  paid is cash only: FinancialReportsService.netPaid)
 *   OUTSTANDING  = signed: the past-due part of TOTAL DUE - TOTAL PAID. It goes
 *                  below zero when more was collected than owed, so an
 *                  over-collection shows instead of reading "0".
 *   DEPOSITED    = what reached the selected year's fees: cash allocations
 *                  (not DISCOUNT ones) on heads of that year, credit payments
 *                  included, an excess (family credit) excluded (Rule E).
 *
 * A WAIVED head is written off: only what was paid on it before the waiver
 * counts as due, so it adds nothing to outstanding (Rule 9).
 */

type Money = number | string | { toString(): string } | null | undefined;

const toMoney = (v: Money): number => (v == null ? 0 : Number(v.toString()));
const round = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

export interface PaymentHistoryFeeRow {
  is_discount?: boolean | null;
  status?: string | null;
  amount: Money;
  amount_paid: Money;
  fee_date: Date | null;
  /** The row sits on at least one voucher that is not VOID. */
  on_live_voucher: boolean;
}

export interface PaymentHistoryTotals {
  total_due: number;
  total_paid: number;
  still_outstanding: number;
}

export function paymentHistoryTotals(rows: PaymentHistoryFeeRow[], today: Date): PaymentHistoryTotals {
  let due = 0;
  let paid = 0;
  let outstanding = 0;

  for (const row of rows) {
    // Not yet on a voucher, or only on a VOID one: not billed.
    if (!row.on_live_voucher) continue;

    const amountPaid = toMoney(row.amount_paid);
    if (row.is_discount) {
      const discount = toMoney(row.amount);
      due -= discount;
      paid -= amountPaid;
      if (row.fee_date && row.fee_date < today) outstanding -= discount - amountPaid;
      continue;
    }

    const amount = row.status === 'WAIVED' ? amountPaid : toMoney(row.amount);
    due += amount;
    paid += amountPaid;
    if (row.fee_date && row.fee_date < today) outstanding += amount - amountPaid;
  }

  return { total_due: round(due), total_paid: round(paid), still_outstanding: round(outstanding) };
}

export interface PaymentHistoryAllocation {
  amount: Money;
  type?: string | null;
  student_fees?: { academic_year?: string | null } | null;
  vouchers?: { academic_year?: string | null } | null;
}

/**
 * The part of one deposit that went to the given academic year's fees. A
 * head's own year decides; a late fee or surcharge (no head) goes by its
 * voucher's year. DISCOUNT allocations are not money.
 */
export function depositAmountInYear(allocations: PaymentHistoryAllocation[], academicYear: string): number {
  let total = 0;
  for (const a of allocations) {
    if (a.type === 'DISCOUNT') continue;
    const year = a.student_fees?.academic_year ?? a.vouchers?.academic_year ?? null;
    if (year === academicYear) total += toMoney(a.amount);
  }
  return round(total);
}
