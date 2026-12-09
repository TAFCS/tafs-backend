/**
 * TAFSD-675: the Defaulters eligibility + money logic, lifted out of
 * FinancialReportsService unchanged so the nightly / backfilled defaulter
 * snapshots run exactly the computation the live list runs. The service keeps
 * thin private wrappers with the old names.
 *
 * Takes the Prisma client as an argument so a one-off script can run it
 * against a restored backup instead of the app's database.
 */
import { Prisma, type PrismaClient } from '@prisma/client';

export type DefaulterPrisma = Pick<PrismaClient, 'vouchers' | '$queryRaw'>;

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function toMoney(value: Prisma.Decimal | number | string | null | undefined): number {
  if (value == null) return 0;
  return roundMoney(Number(value));
}

export type DefaulterCategory = 'ARREARS' | 'EXPIRING';

/**
 * Per-student result of loadDefaulterEligibility — whether they belong on the
 * report at all, and if so why. See defaulter-severity.ts for the two
 * qualifying situations.
 */
export type DefaulterEligibility = {
  student_id: number;
  category: DefaulterCategory;
  /** COUNT(DISTINCT arrear_year, arrear_month) across active vouchers' surcharge rows. 0 for EXPIRING. */
  months_behind: number;
  /** "<arrear_year>_<arrear_month>" keys, for the strip's red-cell cross-reference and the oldest-arrear label. */
  arrear_group_keys: string[];
  lps_charged: number;
  lps_paid: number;
  lps_outstanding: number;
  lps_waived: number;
  unreleased_voucher_count: number;
};

/** Raw shape off the money-only $queryRaw, before ::int/::float8 values are normalised. */
type DefaulterMoneyRaw = {
  student_id: number;
  arrears_outstanding: number | null;
  arrear_head_count: number;
  oldest_arrear_fee_date: Date | null;
  newest_arrear_fee_date: Date | null;
};

export type DefaulterMoney = {
  arrears_outstanding: number;
  arrear_head_count: number;
  oldest_arrear_fee_date: Date | null;
  newest_arrear_fee_date: Date | null;
};

export const EMPTY_MONEY: DefaulterMoney = {
  arrears_outstanding: 0,
  arrear_head_count: 0,
  oldest_arrear_fee_date: null,
  newest_arrear_fee_date: null,
};


type ArrearHeadFee = {
  fee_date: Date | null;
  academic_year: string | null;
  target_month: number | null;
  amount: Prisma.Decimal | number | null;
  amount_before_discount: Prisma.Decimal | number | null;
  amount_paid: Prisma.Decimal | number | null;
  status: string | null;
  is_discount: boolean | null;
  is_arrear_surcharge: boolean | null;
};

/**
 * TAFSD-709: the arrear months an active voucher carries as fee heads —
 * "<academic_year>_<target_month>" keys, the same keys as its surcharge rows.
 *
 * A head counts when it is billed (ISSUED / PARTIALLY_PAID), not a discount or
 * surcharge row, still owes money, and is dated BEFORE the voucher's own
 * fee_date. That is the rule create() and splitBalanceSurcharges() use to
 * decide a month is an arrear. A head on the voucher's own fee_date is the
 * current bill, so a year billed on one fee_date still counts as no months
 * behind, as the report has always required.
 */
export function voucherArrearHeadGroups(
  voucherFeeDate: Date | null,
  heads: Array<{ student_fees: ArrearHeadFee | null }>,
): string[] {
  if (!voucherFeeDate) return [];
  const keys = new Set<string>();
  for (const { student_fees: sf } of heads) {
    if (!sf || sf.is_discount || sf.is_arrear_surcharge) continue;
    if (sf.status !== 'ISSUED' && sf.status !== 'PARTIALLY_PAID') continue;
    if (!sf.fee_date || sf.target_month == null || !sf.academic_year) continue;
    if (new Date(sf.fee_date).getTime() >= new Date(voucherFeeDate).getTime()) continue;
    const owed = toMoney(sf.amount ?? sf.amount_before_discount ?? 0) - toMoney(sf.amount_paid);
    if (owed <= 0) continue;
    keys.add(`${sf.academic_year}_${sf.target_month}`);
  }
  return [...keys];
}

/**
 * The eligibility test and its by-products (months_behind, LPS) for the
 * whole scoped set. See the listDefaulters docstring for what "eligible"
 * means and why it isn't just "some fee_date is in the past".
 *
 * A student who does not qualify is simply absent from the returned map —
 * there is no "0 months, not eligible" entry.
 *
 * status <> 'VOID' AND status <> 'PAID' ("active") is the same voucher set
 * throughout: VOID vouchers were superseded and their surcharge rows are
 * stale re-charges of the same arrear month (never cascade-deleted on
 * void, only on hard delete); PAID vouchers are resolved, their arrears
 * are no longer current. WAIVED vouchers are written off the same way —
 * their surcharge rows are all waived and nothing on them is owed.
 */
export async function loadDefaulterEligibility(
  prisma: DefaulterPrisma,
  ids: number[],
): Promise<Map<number, DefaulterEligibility>> {
  const result = new Map<number, DefaulterEligibility>();
  if (ids.length === 0) return result;

  const vouchers = await prisma.vouchers.findMany({
    where: { student_id: { in: ids }, status: { notIn: ['VOID', 'PAID', 'WAIVED'] } },
    select: {
      student_id: true,
      status: true,
      fee_date: true,
      released_to_parent_at: true,
      voucher_heads: {
        select: {
          student_fees: {
            select: {
              fee_date: true,
              academic_year: true,
              target_month: true,
              amount: true,
              amount_before_discount: true,
              amount_paid: true,
              status: true,
              is_discount: true,
              is_arrear_surcharge: true,
            },
          },
        },
      },
      voucher_arrear_surcharges: {
        select: {
          arrear_year: true,
          arrear_month: true,
          amount: true,
          amount_paid: true,
          waived: true,
        },
      },
    },
  });

  type Acc = {
    groups: Map<string, true>;
    hasExpiringSingleVoucher: boolean;
    lpsCharged: number;
    lpsPaid: number;
    lpsWaived: number;
    unreleasedVoucherCount: number;
  };
  const byStudent = new Map<number, Acc>();

  for (const voucher of vouchers) {
    const acc = byStudent.get(voucher.student_id) ?? {
      groups: new Map<string, true>(),
      hasExpiringSingleVoucher: false,
      lpsCharged: 0,
      lpsPaid: 0,
      lpsWaived: 0,
      unreleasedVoucherCount: 0,
    };
    byStudent.set(voucher.student_id, acc);

    if (voucher.released_to_parent_at == null) {
      // Billed but never shown to the parent. Still counts toward
      // eligibility and LPS (it IS charged) — surfaced separately so staff
      // can see whose arrears are the office's fault, not the family's.
      acc.unreleasedVoucherCount += 1;
    }

    // TAFSD-709: arrears the voucher carries as fees, not only as surcharge
    // rows. A split's balance voucher gets no surcharge row for a month whose
    // Rs 1,000 was already paid on the receipt half, yet that month's fees are
    // still owed on it (CC 7948, #15643).
    const headGroups = voucherArrearHeadGroups(voucher.fee_date, voucher.voucher_heads);
    for (const key of headGroups) acc.groups.set(key, true);

    if (voucher.voucher_arrear_surcharges.length === 0) {
      // A single-fee_date voucher: nothing was rolled forward into it.
      // Only EXPIRED means "expired" literally — OVERDUE (due date passed,
      // still inside the validity window) is not the same thing yet.
      if (voucher.status === 'EXPIRED' && headGroups.length === 0) acc.hasExpiringSingleVoucher = true;
      continue;
    }
    for (const s of voucher.voucher_arrear_surcharges) {
      acc.groups.set(`${s.arrear_year}_${s.arrear_month}`, true);
      if (s.waived) {
        acc.lpsWaived = roundMoney(acc.lpsWaived + toMoney(s.amount));
      } else {
        acc.lpsCharged = roundMoney(acc.lpsCharged + toMoney(s.amount));
        acc.lpsPaid = roundMoney(acc.lpsPaid + toMoney(s.amount_paid));
      }
    }
  }

  for (const [studentId, acc] of byStudent) {
    const monthsBehind = acc.groups.size;
    const category: DefaulterCategory | null =
      monthsBehind > 0 ? 'ARREARS' : acc.hasExpiringSingleVoucher ? 'EXPIRING' : null;
    if (!category) continue;
    result.set(studentId, {
      student_id: studentId,
      category,
      months_behind: monthsBehind,
      arrear_group_keys: [...acc.groups.keys()],
      lps_charged: acc.lpsCharged,
      lps_paid: acc.lpsPaid,
      lps_outstanding: roundMoney(Math.max(0, acc.lpsCharged - acc.lpsPaid)),
      lps_waived: acc.lpsWaived,
      unreleased_voucher_count: acc.unreleasedVoucherCount,
    });
  }
  return result;
}

/**
 * The defaulter money predicate on `sf`: a head counts when it was dated
 * before as_of, or when it sits on an EXPIRED voucher. The second covers a
 * bill issued ahead of its month (November tuition billed in October) that
 * lapsed unpaid: the family is on the report for it, so its amount must be
 * too (TAFSD-336 — those rows showed a defaulting amount of 0).
 */
export function owedByAsOfSql(asOfDate: string) {
  return Prisma.sql`(
    sf.fee_date < ${asOfDate}::date
    OR EXISTS (
      SELECT 1 FROM public.voucher_heads vh
      JOIN public.vouchers v ON v.id = vh.voucher_id
      WHERE vh.student_fee_id = sf.id AND v.status = 'EXPIRED'
    )
  )`;
}

/**
 * Money for a set of already-eligible students: every billed, unpaid,
 * non-discount head dated before as_of, or on an expired voucher
 * (owedByAsOfSql). A NOT_ISSUED head was never billed and is left out
 * (TAFSD-663). Independent of months_behind —
 * loadDefaulterEligibility answers "does this student belong on the report
 * and how many months"; this answers "how much".
 */
export async function loadDefaulterMoney(
  prisma: DefaulterPrisma,
  ids: number[],
  asOfDate: string,
): Promise<Map<number, DefaulterMoney>> {
  const result = new Map<number, DefaulterMoney>();
  if (ids.length === 0) return result;

  const rows = await prisma.$queryRaw<DefaulterMoneyRaw[]>(Prisma.sql`
    SELECT sf.student_id,
           SUM(COALESCE(sf.amount, sf.amount_before_discount, 0) - COALESCE(sf.amount_paid, 0))::float8
             AS arrears_outstanding,
           COUNT(*)::int AS arrear_head_count,
           MIN(sf.fee_date) AS oldest_arrear_fee_date,
           MAX(sf.fee_date) AS newest_arrear_fee_date
    FROM public.student_fees sf
    WHERE sf.student_id IN (${Prisma.join(ids)})
      AND sf.fee_date IS NOT NULL
      AND ${owedByAsOfSql(asOfDate)}
      AND sf.is_arrear_surcharge = false
      AND sf.is_discount = false
      AND sf.status <> 'PAID'
      AND sf.status <> 'DISCOUNT'
      AND sf.status <> 'WAIVED'
      AND sf.status <> 'NOT_ISSUED' -- TAFSD-663: never billed, so not defaulted
      AND COALESCE(sf.amount, sf.amount_before_discount, 0) - COALESCE(sf.amount_paid, 0) > 0
    GROUP BY sf.student_id
  `);

  for (const r of rows) {
    result.set(Number(r.student_id), {
      arrears_outstanding: roundMoney(Number(r.arrears_outstanding ?? 0)),
      arrear_head_count: Number(r.arrear_head_count),
      oldest_arrear_fee_date: r.oldest_arrear_fee_date,
      newest_arrear_fee_date: r.newest_arrear_fee_date,
    });
  }
  return result;
}
