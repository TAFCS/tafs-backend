import { runDocumentCcs, zipEntryName, zipFiles } from './exam-print-zip';

/** TAFSD-650: reprinting a past issue run, and the zip of one PDF per student. */
describe('runDocumentCcs', () => {
    it('keeps the students a run issued or reprinted, once each', () => {
        expect(
            runDocumentCcs([
                { cc: 1, outcome: 'ISSUED' },
                { cc: 2, outcome: 'SKIPPED' },
                { cc: 3, outcome: 'REPRINTED' },
                { cc: 1, outcome: 'ISSUED' },
            ]),
        ).toEqual([1, 3]);
    });

    it('copes with an empty or malformed report', () => {
        expect(runDocumentCcs(null)).toEqual([]);
        expect(runDocumentCcs({})).toEqual([]);
        expect(runDocumentCcs([{ outcome: 'ISSUED' }, null])).toEqual([]);
    });
});

describe('zipEntryName', () => {
    it('names the file by G.R., then name, then document', () => {
        const used = new Set<string>();
        expect(zipEntryName({ gr_number: '1234', cc: 7001, name: 'Ali Khan', doc_type: 'ADMIT_CARD' }, used)).toBe('GR 1234 - Ali Khan - Admit card.pdf');
        expect(zipEntryName({ gr_number: null, cc: 7002, name: 'Sara', doc_type: 'STATEMENT_OF_ENTRY' }, used)).toBe('CC 7002 - Sara - Statement of entry.pdf');
    });

    it('takes out characters a file name cannot hold', () => {
        expect(zipEntryName({ gr_number: '12/34', cc: 1, name: 'A: "B"  C', doc_type: 'ADMIT_CARD' }, new Set())).toBe('GR 12 34 - A B C - Admit card.pdf');
    });

    it('numbers a repeated name', () => {
        const used = new Set<string>();
        const d = { gr_number: '1', cc: 1, name: 'Ali', doc_type: 'ADMIT_CARD' };
        expect(zipEntryName(d, used)).toBe('GR 1 - Ali - Admit card.pdf');
        expect(zipEntryName(d, used)).toBe('GR 1 - Ali - Admit card (2).pdf');
        expect(zipEntryName({ ...d, name: 'ALI' }, used)).toBe('GR 1 - ALI - Admit card (3).pdf');
    });
});

describe('zipFiles', () => {
    it('makes a zip holding every file under its name', async () => {
        const zip = await zipFiles([
            { name: 'a.pdf', buffer: Buffer.from('%PDF-a') },
            { name: 'b.pdf', buffer: Buffer.from('%PDF-b') },
        ]);
        expect(zip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
        const text = zip.toString('latin1');
        expect(text).toContain('a.pdf');
        expect(text).toContain('%PDF-b');
    });
});
