/**
 * TAFSD-668: what the parent app's fee summary shows as charged and paid for a
 * year, from student_fees grouped by (is_discount, status). Same rules as the
 * Fee Heads report (backend CLAUDE.md, rules 5, 6 and 9):
 *
 *   charged = heads' amount - discount rows' amount, a WAIVED head counting
 *             only what was paid on it before the waiver
 *   paid    = heads' amount_paid - discount rows' amount_paid (cash only,
 *             FinancialReportsService.netPaid)
 *
 * Before this, charged summed every row, adding the positive-stored discount
 * instead of subtracting it, and paid read vouchers' total_deposited, which a
 * PAID or VOID voucher never carries, so it showed about 0.
 */

type Money = number | string | { toString(): string } | null | undefined;

const toMoney = (v: Money): number => (v == null ? 0 : Number(v.toString()));
const round = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

export interface FeeSumGroup {
  is_discount: boolean;
  status: string | null;
  _sum: { amount: Money; amount_paid: Money };
}

export function parentFeeTotals(groups: FeeSumGroup[]): { totalCharged: number; totalPaid: number } {
  let charged = 0;
  let paid = 0;
  for (const g of groups) {
    const amount = toMoney(g._sum.amount);
    const amountPaid = toMoney(g._sum.amount_paid);
    if (g.is_discount) {
      charged -= amount;
      paid -= amountPaid;
    } else {
      charged += g.status === 'WAIVED' ? amountPaid : amount;
      paid += amountPaid;
    }
  }
  return { totalCharged: round(charged), totalPaid: round(paid) };
}
