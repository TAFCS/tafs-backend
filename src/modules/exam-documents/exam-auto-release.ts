import { issueWindowOpen } from './exam-document-rules';
import { cleanReleaseMessage } from './exam-document-release';

/**
 * TAFSD-630: when a counter or bank deposit clears a student through their fee
 * date, their statement of entry / admit card is issued and released to the
 * parent app without staff pressing Issue and Release. Pure, so the service,
 * the sweep and the specs share one definition.
 */

/** How the system signs what it issues and releases: "System (deposit #7016)". */
export const SYSTEM_PREFIX = 'System';
export const systemActor = (depositId: number) => `${SYSTEM_PREFIX} (deposit #${depositId})`;

/** A release made by a person, not by this automation. */
export const isManualRelease = (releasedBy: string | null | undefined) =>
    Boolean(releasedBy) && !releasedBy!.startsWith(`${SYSTEM_PREFIX} (`);

/** The sweep looks back this far over counter and bank deposits. Repeats are harmless. */
export const SWEEP_LOOKBACK_MINUTES = 120;

/** Payment methods that never start an automatic release. Family credit is not a payment. */
export const NON_TRIGGER_METHODS = ['family_credit'];

/**
 * Whether a schedule auto-releases at all today: switched on, published, open
 * for issue, and a person has released at least one document from it.
 */
export function scheduleAutoReleaseOpen(s: {
    autoRelease: boolean;
    status: string;
    issueFrom: string | null;
    hasManualRelease: boolean;
    today: string;
}): boolean {
    return s.autoRelease && s.status === 'PUBLISHED' && issueWindowOpen(s.issueFrom, s.today) && s.hasManualRelease;
}

/**
 * A class stops auto-releasing the day after its last paper. A class with no
 * papers on the schedule has no cutoff yet.
 */
export function classStillOpen(lastPaperDate: string | null, today: string): boolean {
    return !lastPaperDate || today.slice(0, 10) <= lastPaperDate.slice(0, 10);
}

/** Each class's last paper date, 'YYYY-MM-DD'. */
export function lastPaperByClass(papers: { class_id: number; paper_date: Date }[]): Map<number, string> {
    const out = new Map<number, string>();
    for (const p of papers) {
        const d = p.paper_date.toISOString().slice(0, 10);
        if (!out.has(p.class_id) || out.get(p.class_id)! < d) out.set(p.class_id, d);
    }
    return out;
}

/** The schedule's auto-release message, trimmed, or null. */
export const cleanAutoReleaseMessage = cleanReleaseMessage;

/** The daily report's label: "Auto-release, 1 Dec". */
export function autoRunLabel(karachiDate: string): string {
    const [y, m, d] = karachiDate.slice(0, 10).split('-').map(Number);
    const month = new Date(Date.UTC(y, m - 1, d)).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
    return `Auto-release, ${d} ${month}`;
}

/** What the automation did for one student on one schedule. */
export type AutoOutcome =
    /** Issued and released to the parent app. */
    | 'RELEASED'
    /** Issued at the counter with "Don't release yet": printed, not pushed. */
    | 'HELD'
    /** Issued, but no parent account to release to. */
    | 'NO_FAMILY'
    /** Not issued: still owes, or never billed. */
    | 'NOT_CLEARED'
    /** Someone else issued it first. */
    | 'ALREADY_ISSUED'
    /** Issue or release failed; the sweep tries again. */
    | 'FAILED';

export interface AutoResult {
    schedule_id: number;
    schedule_title: string;
    doc_type: string;
    outcome: AutoOutcome;
    serial: string | null;
    document_id: number | null;
    reason: string | null;
}

/** The report line for an issued document. */
export function autoIssuedReason(outcome: AutoOutcome, depositId: number): string {
    if (outcome === 'HELD') return `Issued at the counter (deposit #${depositId}), not released yet`;
    if (outcome === 'NO_FAMILY') return `Issued (deposit #${depositId}), not released: no parent account linked`;
    return `Issued and released to the parent app (deposit #${depositId})`;
}

/**
 * Merge today's report rows: one row per student, the newest wins, except that an
 * issued row is never replaced by a skip (the sweep re-checks issued students and
 * finds "Already has a document").
 */
export function mergeAutoRows<T extends { cc: number; outcome: string }>(old: T[], add: T[]): T[] {
    const byCc = new Map(old.map((r) => [r.cc, r]));
    for (const r of add) {
        const prev = byCc.get(r.cc);
        if (prev && prev.outcome === 'ISSUED' && r.outcome !== 'ISSUED') continue;
        byCc.set(r.cc, r);
    }
    return [...byCc.values()];
}

/** The counter's line before Save: what this payment will do on each schedule. */
export interface AutoPreview {
    schedule_id: number;
    schedule_title: string;
    doc_type: string;
    fee_date: string;
    /** Owed through the fee date now, and what this payment leaves owed. */
    owed_now: number;
    owed_after: number;
    /** Never put on a voucher: no payment at the counter clears it. */
    not_billed: number;
    clears: boolean;
}

/**
 * What is left owed through the fee date after a planned payment. Only what is
 * paid to heads (and surcharges) dated on or before the fee date counts, and no
 * head takes more than it owes.
 */
export function owedAfterPayment(
    owedNow: number,
    heads: { fee_date: string | null; outstanding: number; paying: number }[],
    surchargesPaying: number,
    surchargeOwed: number,
    cutoff: string,
): number {
    let paid = 0;
    for (const h of heads) {
        if (!h.fee_date || h.fee_date.slice(0, 10) > cutoff) continue;
        paid += Math.max(0, Math.min(h.paying, h.outstanding));
    }
    paid += Math.max(0, Math.min(surchargesPaying, surchargeOwed));
    return Math.max(0, Math.round((owedNow - paid) * 100) / 100);
}

const DOC_NOUN: Record<string, string> = { STATEMENT_OF_ENTRY: 'statement of entry', ADMIT_CARD: 'admit card' };

/**
 * The line a deposit reversal adds when that deposit issued documents: they stay
 * issued (and released), and staff can unrelease them by hand.
 */
export function reversalNote(docs: { serial: string; doc_type: string; schedule_title: string; released: boolean }[]): string | null {
    if (!docs.length) return null;
    const list = docs.map((d) => `${DOC_NOUN[d.doc_type] ?? 'document'} #${d.serial} (${d.schedule_title})`).join(', ');
    const released = docs.some((d) => d.released);
    return ` This payment issued the ${list}. It stays issued${released ? ' and in the parent app' : ''}; the list now shows what is owed.${released ? ' Unrelease it from Exam Documents if needed.' : ''}`;
}
