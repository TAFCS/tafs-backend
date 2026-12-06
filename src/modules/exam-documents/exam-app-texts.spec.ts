import { APP_TEXT_FIELDS, DEFAULT_APP_TEXTS, appTextError, appTextsError, appTextsOf, pickAppTexts, renderAppText, renderHeldTexts } from './exam-app-texts';

const facts = {
    studentName: '  Hamza   Arif ',
    className: 'IX',
    docType: 'ADMIT_CARD',
    assessment: 'FIRST SEMESTER ASSESSMENTS',
    firstPaper: '2026-12-14',
    amountDue: 17995,
    notBilled: 0,
    totalDue: 17995,
};

describe('TAFSD-676 parent-app texts', () => {
    it("today's wording passes its own rules", () => {
        expect(appTextsError(DEFAULT_APP_TEXTS)).toBeNull();
    });

    it('every text is required', () => {
        for (const f of APP_TEXT_FIELDS) {
            expect(appTextsError({ ...DEFAULT_APP_TEXTS, [f]: '   ' })).toMatch(/can't be empty/);
        }
    });

    it('refuses unknown placeholders and money in a push', () => {
        expect(appTextError('app_push_body', 'Hi {PARENT}')).toMatch(/\{PARENT\} isn't a placeholder/);
        expect(appTextError('app_push_body', 'Pay {AMOUNT_DUE}')).toMatch(/can't use \{AMOUNT_DUE\}/);
        expect(appTextError('app_held_due', 'Pay {AMOUNT_DUE}')).toBeNull();
    });

    it('keeps one-line texts on one line and limits length', () => {
        expect(appTextError('app_push_title', 'a\nb')).toMatch(/one line/);
        expect(appTextError('app_card_message', 'a\nb')).toBeNull();
        expect(appTextError('app_held_button', 'x'.repeat(31))).toMatch(/longer than 30/);
    });

    it('fills placeholders for one student', () => {
        expect(renderAppText(DEFAULT_APP_TEXTS.app_push_title, facts)).toBe('Admit Card ready');
        expect(renderAppText(DEFAULT_APP_TEXTS.app_push_body, facts)).toBe("Hamza Arif's First Semester Assessments Admit Card is in the app.");
        expect(renderAppText('{STUDENT} in {CLASS}, {DOC}, first paper {FIRST_PAPER}', { ...facts, docType: 'STATEMENT_OF_ENTRY' })).toBe(
            'Hamza in IX, SOE, first paper Mon 14 Dec',
        );
    });

    it('picks the held sentence by what is owed', () => {
        const texts = DEFAULT_APP_TEXTS;
        const due = renderHeldTexts(texts, { ...facts, reason: 'DUES' });
        expect(due.title).toBe('Admit Card on hold');
        expect(due.message).toBe("Hamza's Admit Card for First Semester Assessments is on hold: Rs 17,995 is due. Pay it and the Admit Card appears here automatically.");
        expect(due.first_paper_line).toBe('First paper: Mon 14 Dec');
        expect(due.button).toBe('Pay fees');

        const both = renderHeldTexts(texts, { ...facts, reason: 'DUES', notBilled: 5000 });
        expect(both.message).toContain('A further Rs 5,000 has not been billed yet');

        const unbilled = renderHeldTexts(texts, { ...facts, reason: 'NOT_BILLED', amountDue: 0, notBilled: 5000, firstPaper: null });
        expect(unbilled.message).toContain('Rs 5,000 in fees has not been billed yet');
        expect(unbilled.button).toBeNull();
        expect(unbilled.first_paper_line).toBeNull();
    });

    it("cleans a request's texts and falls back per column only for a broken row", () => {
        expect(pickAppTexts({ ...DEFAULT_APP_TEXTS, app_held_button: '  Pay now \r\n' }).app_held_button).toBe('Pay now');
        expect(appTextsOf({ ...DEFAULT_APP_TEXTS, app_held_button: '' }).app_held_button).toBe('Pay fees');
    });
});
