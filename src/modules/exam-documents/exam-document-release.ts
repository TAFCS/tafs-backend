/**
 * TAFSD-544: the words a parent sees when a document is released to the app.
 * Pure, so the service and the specs share one definition.
 */

export const RELEASE_MESSAGE_MAX = 300;

/** Words kept as written: roman numerals and codes such as "IX", "AS", "A2", "2026". */
const KEEP_WORD = /^(?:[IVX]+|AS|A2|O-?[IVX]+|\d[\w-]*|[A-Z]+\d[\w-]*)$/;

/** "FIRST SEMESTER ASSESSMENTS" -> "First Semester Assessments"; "IX" and "A2" stay as they are. */
export function titleCaseAssessment(title: string): string {
    return title
        .trim()
        .split(/\s+/)
        .map((w) => (KEEP_WORD.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
        .join(' ');
}

/** The school's message, trimmed, or null when it is empty. */
export function cleanReleaseMessage(message: string | null | undefined): string | null {
    const m = (message ?? '').replace(/\r\n/g, '\n').trim();
    return m ? m.slice(0, RELEASE_MESSAGE_MAX) : null;
}

export type ReleaseOutcome = 'RELEASED' | 'ALREADY_RELEASED' | 'NOT_ISSUED' | 'DEPARTED' | 'NO_FAMILY' | 'NOT_FOUND';

export const RELEASE_OUTCOME_LABEL: Record<ReleaseOutcome, string> = {
    RELEASED: 'Released',
    ALREADY_RELEASED: 'Already released',
    NOT_ISSUED: 'Not issued yet',
    DEPARTED: 'No longer enrolled (left, expelled or graduated)',
    NO_FAMILY: 'No parent account linked',
    NOT_FOUND: 'Not found, or outside your access',
};

/** What happens to one requested student, from what is known about them. */
export function releaseOutcome(s: {
    found: boolean;
    hasDocument: boolean;
    releasedAt: Date | null;
    familyId: number | null;
    /** TAFSD-758: left, expelled or graduated. No release row, no push. */
    departed?: boolean;
}): ReleaseOutcome {
    if (!s.found) return 'NOT_FOUND';
    if (!s.hasDocument) return 'NOT_ISSUED';
    if (s.releasedAt) return 'ALREADY_RELEASED';
    if (s.departed) return 'DEPARTED';
    if (!s.familyId) return 'NO_FAMILY';
    return 'RELEASED';
}
