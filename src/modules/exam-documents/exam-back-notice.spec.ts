import {
    CAMBRIDGE_NOTICE,
    JUNIOR_NOTICE,
    SENIOR_NOTICE,
    cleanBackNoticeItems,
    customNoticeForClass,
    noticeForSchedule,
    noticeItemFromText,
    noticeItemToText,
    noticeKind,
    standardBackNoticeText,
} from './exam-notices';
import { buildExamDocPage, ExamDocPageInput } from './exam-document-page';
import { FrontNoteBox, pdfPageCount } from './ExamDocumentPDF';

const input = (classId: number, over: Partial<ExamDocPageInput['schedule']> = {}): ExamDocPageInput => ({
    schedule: {
        title: 'First Semester Assessments',
        segmentLine: null,
        academicYear: '2026-2027',
        notes: ['THE RESULT WILL BE DISTRIBUTED IN THE PTM ON 31 OCTOBER.'],
        campusName: 'Campus # II',
        campusAddress: null,
        papers: [],
        ...over,
    },
    classId,
    className: 'X',
    sectionName: 'A',
    serialNo: 1,
    issuedAt: new Date('2026-12-09T05:00:00Z'),
    student: { cc: 1, gr: '1', fullName: 'A', father: 'B', dob: null, gender: null },
    photo: null,
});

describe('TAFSD-631 back page as text', () => {
    it('round-trips every standard rule, bold words and sub-points included', () => {
        for (const n of [JUNIOR_NOTICE, SENIOR_NOTICE, CAMBRIDGE_NOTICE]) {
            for (const item of n.items) {
                const back = noticeItemFromText(noticeItemToText(item));
                expect(back.parts.map((p) => p.text).join('')).toBe(item.parts.map((p) => p.text).join(''));
                expect(back.parts.filter((p) => p.bold).map((p) => p.text.trim())).toEqual(item.parts.filter((p) => p.bold).map((p) => p.text.trim()));
                expect(back.sub).toEqual(item.sub);
            }
        }
    });

    it('writes the Cambridge "must" in bold and its list as "- " lines', () => {
        expect(noticeItemToText(CAMBRIDGE_NOTICE.items[0])).toBe('You **must** be on time for all your assessments and any required periods of supervision.');
        expect(noticeItemToText(CAMBRIDGE_NOTICE.items[4]).split('\n')).toEqual([
            'You **must not:**',
            '- Sit an examination in the name of another candidate;',
            '- Have in your possession any unauthorised material, including electronic devices and mobile phones.',
            '- Have in your possession any equipment which might give you an unfair advantage.',
        ]);
        expect(noticeItemFromText('Bring:\n• a pen\n- a ruler').sub).toEqual(['a pen', 'a ruler']);
    });

    it('offers the standard page with a title placeholder and the results line last', () => {
        const std = standardBackNoticeText(4, ['REACH EARLY.', 'THE RESULT WILL BE DISTRIBUTED IN THE PTM ON 31 OCTOBER.']);
        expect(std.style).toBe('bullets');
        // The name stays a placeholder, so the edited page follows a renamed schedule.
        expect(std.items).toContain('IN FAILURE TO BRING STATEMENT OF ENTRY, NO STUDENT WILL BE ALLOWED TO APPEAR IN THE {ASSESSMENT}.');
        const page = buildExamDocPage(input(4, { backNotice: { subtitle: null, items: std.items } }));
        expect(page.notice?.items).toEqual(noticeForSchedule(4, 'First Semester Assessments').items.concat(page.notice!.items.slice(-1)));
        expect(std.items[std.items.length - 1]).toBe('THE RESULT WILL BE DISTRIBUTED IN THE PTM ON 31 OCTOBER.');
        expect(standardBackNoticeText(12, ['THE RESULT WILL BE DISTRIBUTED IN THE PTM.']).items).toHaveLength(CAMBRIDGE_NOTICE.items.length);
    });

    it('drops blank rules and names the three sheets', () => {
        expect(cleanBackNoticeItems(['  a  ', '', '\r\n', 'b\r\n- c'])).toEqual(['a', 'b\n- c']);
        expect([4, 9, 12].map(noticeKind)).toEqual(['junior', 'senior', 'cambridge']);
    });
});

describe('TAFSD-631 back page on the statement of entry', () => {
    it('prints the standard notice when the schedule has no rules of its own', () => {
        const d = buildExamDocPage(input(9));
        expect(d.notice).toEqual(noticeForSchedule(9, 'First Semester Assessments'));
        expect(d.notes).toEqual(['THE RESULT WILL BE DISTRIBUTED IN THE PTM ON 31 OCTOBER.']);
    });

    it("prints the schedule's own rules exactly, in the class's layout, with no results line added", () => {
        const d = buildExamDocPage(input(12, { backNotice: { subtitle: ' Read these. ', items: ['You **must** bring the {ASSESSMENT} card.', ' '] } }));
        expect(d.notice).toEqual(customNoticeForClass(12, 'First Semester Assessments', 'Read these.', ['You **must** bring the {ASSESSMENT} card.']));
        expect(d.notice?.style).toBe('cambridge');
        expect(d.notice?.subtitle).toBe('Read these.');
        expect(d.notice?.items[0].parts).toEqual([{ text: 'You ' }, { text: 'must', bold: true }, { text: ' bring the FIRST SEMESTER ASSESSMENTS card.' }]);
        expect(d.notes).toEqual([]);
    });

    it('keeps the standard subtitle when none is given, and an admit card stays one page', () => {
        expect(buildExamDocPage(input(4, { backNotice: { subtitle: null, items: ['ONE RULE.'] } })).notice?.subtitle).toBe(JUNIOR_NOTICE.subtitle);
        expect(buildExamDocPage(input(18, { backNotice: { subtitle: null, items: ['ONE RULE.'] } })).notice).toBeNull();
    });

    // Jest stubs out @react-pdf/renderer; the real one-sheet check runs in scripts/exam-back-notice-fit.ts.
    it('counts the pages of a PDF, not the Pages tree', () => {
        const pdf = Buffer.from('1 0 obj << /Type /Pages /Count 2 >> 2 0 obj << /Type /Page >> 3 0 obj <</Type/Page/Parent 1 0 R>>', 'latin1');
        expect(pdfPageCount(pdf)).toBe(2);
    });
});

describe('TAFSD-631 empty front note', () => {
    it('prints no note box on either document', () => {
        for (const classId of [9, 18]) {
            const d = buildExamDocPage(input(classId, { documentNotes: [] }));
            expect(d.frontNotes).toEqual([]);
            expect(FrontNoteBox({ d })).toBeNull();
        }
        expect(FrontNoteBox({ d: buildExamDocPage(input(9, { documentNotes: ['Bring a pouch.'] })) })).not.toBeNull();
    });
});
