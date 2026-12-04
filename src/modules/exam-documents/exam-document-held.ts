import { DuesThrough, billedOwed, rosterState, totalOwed } from './exam-document-rules';

/**
 * TAFSD-664: why a student's statement of entry / admit card isn't in the parent
 * app yet, for the card the app shows in its place.
 *
 * DUES: something on a voucher (or a surcharge) is unpaid. Paying it clears the
 * student, and the schedule's automatic release issues and releases the document.
 * NOT_BILLED: only fees never put on a voucher are owed. The family can't pay
 * those yet; the school has to bill them first.
 */
export type HeldReason = 'DUES' | 'NOT_BILLED';

export interface HeldDues {
    reason: HeldReason;
    /** What the family can pay now: billed heads plus surcharges. */
    amount_due: number;
    /** The part owed on fees never put on a voucher. */
    not_billed: number;
    /** Everything owed through the fee date. */
    total_owed: number;
    /** The months owed, 'YYYY-MM-DD' fee dates, oldest first. */
    months: string[];
}

/** The held card's facts for a student with no document yet, or null when nothing holds it. */
export function heldDues(dues: DuesThrough): HeldDues | null {
    const state = rosterState(false, dues);
    if (state === 'CLEARED' || state === 'ISSUED') return null;
    return {
        reason: state === 'BLOCKED' ? 'DUES' : 'NOT_BILLED',
        amount_due: billedOwed(dues),
        not_billed: dues.not_billed_outstanding,
        total_owed: totalOwed(dues),
        months: dues.months.map((m) => m.fee_date),
    };
}
