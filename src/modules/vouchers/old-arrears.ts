/**
 * TAFSD-639: the school's voucher rule. A voucher for month M may carry last
 * month's (M-1) unpaid fees as arrears, but a student who still owes anything
 * dated M-2 or earlier gets no voucher until that older balance is cleared.
 *
 * This is a filter over VouchersService.computeArrears() and nothing else: what
 * counts as "owed" stays computeArrears' definition (finance rule 2). It only
 * decides which of those arrears are too old to ride on the new voucher.
 *
 * Months are read from each head's fee_date, the same date computeArrears
 * compares against the voucher's fee date.
 */

/** The parts of computeArrears() this reads. */
export interface ArrearsForOldCheck {
    rows: Array<{
        isSurcharge: boolean;
        fee_date: string;
        outstanding: string;
        academic_year?: string | null;
        target_month?: number | null;
    }>;
}

export interface OldArrears {
    /** Unpaid fees dated before this day block the voucher (YYYY-MM-DD, first of M-1). */
    cutoff: string;
    /** What is still owed on fees dated before the cutoff. */
    amount: number;
    /** Oldest unpaid fee date before the cutoff, or null when nothing is owed. */
    oldest_unpaid_fee_date: string | null;
    /** Distinct (academic_year, target_month) months owed before the cutoff. */
    months: number;
}

/** YYYY-MM-DD of the first day of the month before `feeDate`'s month. */
export function oldArrearsCutoff(feeDate: Date | string): string {
    const key = typeof feeDate === 'string' ? feeDate.slice(0, 10) : feeDate.toISOString().slice(0, 10);
    const year = Number(key.slice(0, 4));
    const month = Number(key.slice(5, 7)); // 1-12
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    return `${prevYear}-${String(prevMonth).padStart(2, '0')}-01`;
}

/** The arrears too old to be carried on a voucher dated `feeDate`. */
export function oldArrears(arrears: ArrearsForOldCheck, feeDate: Date | string): OldArrears {
    const cutoff = oldArrearsCutoff(feeDate);
    let paisa = 0;
    let oldest: string | null = null;
    const months = new Set<string>();
    for (const r of arrears.rows) {
        if (r.isSurcharge) continue;
        // computeArrears only returns dated heads ('undated' cannot pass its
        // fee_date < target filter), but never treat one as old.
        if (!/^\d{4}-\d{2}-\d{2}$/.test(r.fee_date)) continue;
        if (r.fee_date >= cutoff) continue;
        const owed = Math.round(Number(r.outstanding) * 100);
        if (!(owed > 0)) continue;
        paisa += owed;
        if (oldest === null || r.fee_date < oldest) oldest = r.fee_date;
        if (r.academic_year && r.target_month != null) months.add(`${r.academic_year}_${r.target_month}`);
    }
    return { cutoff, amount: paisa / 100, oldest_unpaid_fee_date: oldest, months: months.size };
}

const MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];

/** "December 2026" for a YYYY-MM-DD date. */
export function monthLabel(dateKey: string): string {
    return `${MONTHS[Number(dateKey.slice(5, 7)) - 1]} ${dateKey.slice(0, 4)}`;
}

/** "October 2026", the last month whose unpaid fees count as old for a voucher dated `feeDate`. */
export function lastOldMonthLabel(feeDate: Date | string): string {
    const cutoff = oldArrearsCutoff(feeDate);
    return monthLabel(oldArrearsCutoff(cutoff));
}
