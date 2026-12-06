import type { ExamDocType } from './exam-document-rules';
import { titleCaseAssessment } from './exam-document-release';

/**
 * TAFSD-676: every word the parent app shows about a schedule's statements of
 * entry / admit cards is written by the school on the schedule. Each text is
 * required. Placeholders in {BRACES} are filled per student when the push goes
 * out or the card is shown. Pure, so the service, the specs and (copied) the
 * webapp's live preview share one definition.
 */

export const APP_TEXT_FIELDS = [
    'app_push_title',
    'app_push_body',
    'app_card_message',
    'app_held_title',
    'app_held_due',
    'app_held_due_unbilled',
    'app_held_unbilled',
    'app_held_first_paper',
    'app_held_button',
] as const;
export type AppTextField = (typeof APP_TEXT_FIELDS)[number];
export type AppTexts = Record<AppTextField, string>;

export const APP_TEXT_MAX: Record<AppTextField, number> = {
    app_push_title: 80,
    app_push_body: 300,
    app_card_message: 500,
    app_held_title: 80,
    app_held_due: 400,
    app_held_due_unbilled: 400,
    app_held_unbilled: 400,
    app_held_first_paper: 80,
    app_held_button: 30,
};

export const APP_TEXT_LABEL: Record<AppTextField, string> = {
    app_push_title: 'Release push title',
    app_push_body: 'Release push text',
    app_card_message: 'Message on the document card',
    app_held_title: 'On-hold card title',
    app_held_due: 'On-hold text: fees due',
    app_held_due_unbilled: 'On-hold text: fees due, more not billed yet',
    app_held_unbilled: 'On-hold text: only fees not billed yet',
    app_held_first_paper: 'On-hold card: first paper line',
    app_held_button: 'On-hold card: pay button',
};

/** Today's wording (before TAFSD-676), used for new schedules and for every existing one. */
export const DEFAULT_APP_TEXTS: AppTexts = {
    app_push_title: '{DOC} ready',
    app_push_body: "{STUDENT_FULL}'s {ASSESSMENT} {DOC} is in the app.",
    app_card_message: 'Please check the papers, dates and timings.',
    app_held_title: '{DOC} on hold',
    app_held_due: "{STUDENT}'s {DOC} for {ASSESSMENT} is on hold: {AMOUNT_DUE} is due. Pay it and the {DOC} appears here automatically.",
    app_held_due_unbilled:
        "{STUDENT}'s {DOC} for {ASSESSMENT} is on hold: {AMOUNT_DUE} is due. A further {NOT_BILLED} has not been billed yet; please contact the school office about it.",
    app_held_unbilled: "{STUDENT}'s {DOC} for {ASSESSMENT} is on hold: {NOT_BILLED} in fees has not been billed yet. Please contact the school office.",
    app_held_first_paper: 'First paper: {FIRST_PAPER}',
    app_held_button: 'Pay fees',
};

export const PLACEHOLDER_HELP: Record<string, string> = {
    STUDENT: "Student's first name",
    STUDENT_FULL: "Student's full name",
    CLASS: 'Class, e.g. IX',
    DOC: 'SOE or Admit Card',
    ASSESSMENT: 'The assessment name, e.g. First Semester Assessments',
    FIRST_PAPER: "Date of the student's first paper, e.g. Mon 14 Dec",
    AMOUNT_DUE: 'What the family can pay now, e.g. Rs 17,995',
    NOT_BILLED: 'Fees owed but not billed yet',
    TOTAL_DUE: 'Everything owed through the fee date',
};

const STUDENT_KEYS = ['STUDENT', 'STUDENT_FULL', 'CLASS', 'DOC', 'ASSESSMENT', 'FIRST_PAPER'] as const;
const MONEY_KEYS = ['AMOUNT_DUE', 'NOT_BILLED', 'TOTAL_DUE'] as const;

/** Which placeholders each text may use: money only exists for a held document. */
export const ALLOWED_PLACEHOLDERS: Record<AppTextField, readonly string[]> = {
    app_push_title: STUDENT_KEYS,
    app_push_body: STUDENT_KEYS,
    app_card_message: STUDENT_KEYS,
    app_held_title: [...STUDENT_KEYS, ...MONEY_KEYS],
    app_held_due: [...STUDENT_KEYS, ...MONEY_KEYS],
    app_held_due_unbilled: [...STUDENT_KEYS, ...MONEY_KEYS],
    app_held_unbilled: [...STUDENT_KEYS, ...MONEY_KEYS],
    app_held_first_paper: STUDENT_KEYS,
    app_held_button: [...STUDENT_KEYS, ...MONEY_KEYS],
};

const PLACEHOLDER = /\{([A-Z_]+)\}/g;

/** The text trimmed, with Windows line ends made plain. */
export function cleanAppText(text: string | null | undefined): string {
    return (text ?? '').replace(/\r\n/g, '\n').trim();
}

const MULTI_LINE: readonly AppTextField[] = ['app_card_message', 'app_held_due', 'app_held_due_unbilled', 'app_held_unbilled'];

/** Why one text can't be saved, or null. */
export function appTextError(f: AppTextField, text: string | null | undefined): string | null {
    const t = cleanAppText(text);
    if (!t) return `${APP_TEXT_LABEL[f]} can't be empty`;
    if (t.length > APP_TEXT_MAX[f]) return `${APP_TEXT_LABEL[f]} is longer than ${APP_TEXT_MAX[f]} characters`;
    if (!MULTI_LINE.includes(f) && t.includes('\n')) return `${APP_TEXT_LABEL[f]} must be one line`;
    for (const m of t.matchAll(PLACEHOLDER)) {
        if (ALLOWED_PLACEHOLDERS[f].includes(m[1])) continue;
        return PLACEHOLDER_HELP[m[1]]
            ? `${APP_TEXT_LABEL[f]} can't use {${m[1]}}`
            : `${APP_TEXT_LABEL[f]}: {${m[1]}} isn't a placeholder. Use one of ${ALLOWED_PLACEHOLDERS[f].map((k) => `{${k}}`).join(', ')}`;
    }
    return null;
}

/** Why a set of texts can't be saved, or null. Every text is required. */
export function appTextsError(texts: Partial<Record<AppTextField, string | null | undefined>>): string | null {
    for (const f of APP_TEXT_FIELDS) {
        const e = appTextError(f, texts[f]);
        if (e) return e;
    }
    return null;
}

/** The cleaned texts from a request, defaults never filled in: every one must be written. */
export function pickAppTexts(src: Partial<Record<AppTextField, string | null | undefined>>): AppTexts {
    return Object.fromEntries(APP_TEXT_FIELDS.map((f) => [f, cleanAppText(src[f])])) as AppTexts;
}

export function docLabel(docType: ExamDocType | string): string {
    return docType === 'ADMIT_CARD' ? 'Admit Card' : 'SOE';
}

const RS = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const rupees = (n: number) => `Rs ${RS.format(Math.round(n))}`;

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** '2026-12-14' -> 'Mon 14 Dec'. */
export function paperDateLabel(isoDate: string | null | undefined): string {
    if (!isoDate) return '';
    const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
    return `${WEEKDAY[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH[d.getUTCMonth()]}`;
}

export interface AppTextFacts {
    studentName: string;
    className?: string | null;
    docType: ExamDocType | string;
    assessment: string;
    firstPaper?: string | null;
    amountDue?: number;
    notBilled?: number;
    totalDue?: number;
}

/** Fill a text's placeholders for one student. */
export function renderAppText(template: string, f: AppTextFacts): string {
    const full = f.studentName.trim().replace(/\s+/g, ' ');
    const values: Record<string, string> = {
        STUDENT: full.split(' ')[0] || 'Your child',
        STUDENT_FULL: full || 'Your child',
        CLASS: f.className?.trim() ?? '',
        DOC: docLabel(f.docType),
        ASSESSMENT: titleCaseAssessment(f.assessment),
        FIRST_PAPER: paperDateLabel(f.firstPaper),
        AMOUNT_DUE: rupees(f.amountDue ?? 0),
        NOT_BILLED: rupees(f.notBilled ?? 0),
        TOTAL_DUE: rupees(f.totalDue ?? 0),
    };
    return template
        .replace(PLACEHOLDER, (m, k: string) => (k in values ? values[k] : m))
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

/** The held card's words for one student, ready to show. */
export function renderHeldTexts(
    texts: AppTexts,
    f: AppTextFacts & { reason: 'DUES' | 'NOT_BILLED' },
): { title: string; message: string; first_paper_line: string | null; button: string | null } {
    const payable = f.reason === 'DUES' && (f.amountDue ?? 0) > 0;
    const body = !payable ? texts.app_held_unbilled : (f.notBilled ?? 0) > 0 ? texts.app_held_due_unbilled : texts.app_held_due;
    return {
        title: renderAppText(texts.app_held_title, f),
        message: renderAppText(body, f),
        first_paper_line: f.firstPaper ? renderAppText(texts.app_held_first_paper, f) : null,
        button: payable ? renderAppText(texts.app_held_button, f) : null,
    };
}

/** A row's texts, or today's wording where a column is somehow empty. */
export function appTextsOf(row: Partial<Record<AppTextField, string | null>>): AppTexts {
    return Object.fromEntries(APP_TEXT_FIELDS.map((f) => [f, cleanAppText(row[f]) || DEFAULT_APP_TEXTS[f]])) as AppTexts;
}
