/**
 * TAFSD-631: render the back page of a statement of entry for each of the school's three
 * notice sheets, standard and with an admin's own rules, and check each lands on one sheet.
 * The check the service runs before saving an edited back page, outside jest (which stubs
 * out @react-pdf/renderer). Writes the PDFs to <outDir>.
 *   npx ts-node --transpile-only scripts/exam-back-notice-fit.ts <outDir>
 */
/* eslint-disable */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { BackPageDocument, pdfPageCount } from '../src/modules/exam-documents/ExamDocumentPDF';
import { buildExamDocPage, ExamDocPageInput } from '../src/modules/exam-documents/exam-document-page';
import { standardBackNoticeText } from '../src/modules/exam-documents/exam-notices';

const OUT = process.argv[2] || path.join(os.tmpdir(), 'exam-back-notice');
const NOTES = ['THE RESULT WILL BE DISTRIBUTED IN THE PTM SCHEDULED ON SATURDAY, JANUARY 16, 2027, IN SHA ALLAH.'];

const input = (classId: number, backNotice: ExamDocPageInput['schedule']['backNotice']): ExamDocPageInput => ({
    schedule: { title: 'First Semester Assessments', segmentLine: null, academicYear: '2026-2027', notes: NOTES, campusName: 'Gulistan-e-Johar', campusAddress: null, papers: [], backNotice },
    classId,
    className: 'X',
    sectionName: 'A',
    serialNo: 1,
    issuedAt: new Date(),
    student: { cc: 1, gr: '1', fullName: 'A', father: 'B', dob: null, gender: null },
    photo: null,
});

async function main() {
    fs.mkdirSync(OUT, { recursive: true });
    let failed = false;
    const long = Array.from({ length: 25 }, (_, i) => `RULE ${i + 1}: ${'A LONG SENTENCE ABOUT THE ASSESSMENTS. '.repeat(8)}`);
    for (const [kind, classId] of [['junior', 4], ['senior', 9], ['cambridge', 12]] as const) {
        // The standard page, the standard text put back through the editor plus one rule, and a page far too long.
        const std = standardBackNoticeText(classId, NOTES);
        const cases = [
            ['standard', null, 1],
            ['edited', { subtitle: null, items: [...std.items, kind === 'cambridge' ? 'You **must** bring your statement of entry every day.' : 'BRING YOUR STATEMENT OF ENTRY EVERY DAY.'] }, 1],
            ['too-long', { subtitle: null, items: long }, 2],
        ] as const;
        for (const [name, backNotice, want] of cases) {
            const pdf = Buffer.from(await renderToBuffer(React.createElement(BackPageDocument, { d: buildExamDocPage(input(classId, backNotice as any)) }) as any));
            const pages = pdfPageCount(pdf);
            const ok = want === 1 ? pages === 1 : pages > 1;
            failed ||= !ok;
            fs.writeFileSync(path.join(OUT, `back-${kind}-${name}.pdf`), pdf);
            console.log(`${ok ? 'ok  ' : 'FAIL'} ${kind} ${name}: ${pages} page(s)`);
        }
    }
    if (failed) process.exit(1);
}
main();
