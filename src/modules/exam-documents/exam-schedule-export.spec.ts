import * as ExcelJS from 'exceljs';
import {
    buildScheduleWorkbook,
    letterDateLabel,
    paperDate,
    ScheduleSheetInput,
    scheduleHeading,
    scheduleRows,
    classCell,
    startMinutes,
    segmentHeading,
    sessionHeading,
    sheetNames,
    weekdayOf,
} from './exam-schedule-export';
import { campusOnSheet, inferScheduleLayout, presetRows } from './exam-schedule-layouts';

const base: Omit<ScheduleSheetInput, 'layout' | 'classes' | 'papers'> = {
    title: 'FIRST SEMESTER ASSESSMENTS',
    segmentLine: null,
    academicYear: '2026-2027',
    campuses: [{ label: 'CAMPUS - II', address: 'C - 61, 62, 63, 64 & 65, BLOCK # 13, GULISTAN-E-JAUHAR, KARACHI.' }],
    referenceNo: 'TAFSS-0001/1',
    letterDate: '2026-10-24',
    notes: ['NO PRE OR POST ASSESSMENT WILL BE CONDUCTED.'],
};

async function sheet(input: ScheduleSheetInput) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildScheduleWorkbook(input)) as any);
    const ws = wb.worksheets[0];
    const texts: string[] = [];
    ws.eachRow((row) => row.eachCell((c) => c.master === c && c.value !== null && c.value !== '' && texts.push(String(c.value))));
    return { ws, texts, images: ws.getImages().length };
}

describe('TAFSD-524 exam schedule export', () => {
    it('writes dates and headings the way the school does', () => {
        expect(weekdayOf('2026-12-11')).toBe('FRIDAY');
        expect(paperDate('2026-12-11')).toBe('11 - 12 - 2026');
        expect(paperDate('2026-12-11', ' – ')).toBe('11 – 12 – 2026');
        expect(letterDateLabel('2026-10-24')).toBe('OCTOBER 24, 2026');
        expect(scheduleHeading('preliminary assessments')).toBe('SCHEDULE OF PRELIMINARY ASSESSMENTS');
        expect(scheduleHeading('PRE - MOCK & FIRST SEMESTER ASSESSMENTS SCHEDULE OF O LEVELS')).toBe(
            'PRE - MOCK & FIRST SEMESTER ASSESSMENTS SCHEDULE OF O LEVELS',
        );
        // TAFSD-591: the schedule's own heading wins over the one built from the title.
        expect(scheduleHeading('FIRST SEMESTER ASSESSMENTS', '  schedule of the first semester ')).toBe('SCHEDULE OF THE FIRST SEMESTER');
        expect(scheduleHeading('FIRST SEMESTER ASSESSMENTS', '   ')).toBe('SCHEDULE OF FIRST SEMESTER ASSESSMENTS');
        expect(scheduleHeading('FIRST SEMESTER ASSESSMENTS', null)).toBe('SCHEDULE OF FIRST SEMESTER ASSESSMENTS');
        expect(sessionHeading('2026-2027')).toBe('SESSION : 2026 - 2027');
        expect(sessionHeading('2026-2027', 'O_LEVEL')).toBe('SESSION 2026 - 2027');
        expect(sessionHeading('2026-2027', 'SENIOR')).toBe('SESSION : 2026 – 2027');
        expect(segmentHeading(null, ['IX', 'X'])).toBe('CLASSES IX & X');
        expect(segmentHeading(null, ['VI', 'VII', 'VIII'])).toBe('CLASSES VI, VII & VIII');
        expect(segmentHeading('senior cambridge', ['SR-I'])).toBe('SENIOR CAMBRIDGE');
    });

    it('TAFSD-690: a row is a date and time, and each class keeps its own time', () => {
        const papers = [
            { class_id: 14, date: '2026-12-11', time: '8:00 - 11:30', subject: 'ECONOMICS P2' },
            { class_id: 14, date: '2026-12-11', time: '12:00 - 1:30', subject: 'CHEMISTRY P1' },
            { class_id: 12, date: '2026-12-11', time: '8:00 – 11:30', subject: 'URDU' },
        ];
        // TAFSD-686: a class's second paper on the day opens a second row, never " / " in one cell.
        const rows = scheduleRows(papers);
        expect(rows).toHaveLength(2);
        expect(rows[0].time).toBe('8:00 - 11:30');
        expect(rows[0].cells[14]).toEqual({ subject: 'ECONOMICS P2', time: '8:00 - 11:30' });
        expect(rows[0].cells[12]).toEqual({ subject: 'URDU', time: '8:00 – 11:30' });
        expect(rows[1]).toEqual({ date: '2026-12-11', time: '12:00 - 1:30', cells: { 14: { subject: 'CHEMISTRY P1', time: '12:00 - 1:30' } } });
    });

    it('TAFSD-690: a paper at its own time joins a row where its class is free, else opens one', () => {
        const rows = scheduleRows([
            { class_id: 18, date: '2026-12-14', time: '8:00 - 10:00', subject: 'ENGLISH' },
            { class_id: 19, date: '2026-12-14', time: '9:00 - 10:30', subject: 'URDU' },
            { class_id: 18, date: '2026-12-15', time: '8:00 - 10:00', subject: 'MATHS' },
            { class_id: 19, date: '2026-12-15', time: '8:00 - 10:00', subject: 'PHYSICS' },
            { class_id: 18, date: '2026-12-15', time: '12:00 - 1:00', subject: 'ART' },
            { class_id: 19, date: '2026-12-15', time: '12:00 - 1:00', subject: 'MUSIC' },
        ]);
        expect(rows.map((r) => [r.date, r.time, r.cells[18]?.time ?? '-', r.cells[19]?.time ?? '-'])).toEqual([
            ['2026-12-14', '8:00 - 10:00', '8:00 - 10:00', '9:00 - 10:30'],
            ['2026-12-15', '8:00 - 10:00', '8:00 - 10:00', '8:00 - 10:00'],
            ['2026-12-15', '12:00 - 1:00', '12:00 - 1:00', '12:00 - 1:00'],
        ]);
        // On a sheet with one time column, the paper at its own time prints it under the subject.
        expect(classCell(rows[0].cells[19], rows[0].time, false)).toBe('URDU\n(9:00 - 10:30)');
        expect(classCell(rows[0].cells[18], rows[0].time, false)).toBe('ENGLISH');
        expect(classCell(rows[0].cells[19], rows[0].time, true)).toBe('URDU');
    });

    it('TAFSD-686: two papers of a class in the same date and time get a row each', () => {
        const rows = scheduleRows([
            { class_id: 21, date: '2026-12-15', time: '10:00 - 12:00', subject: 'BIOLOGY' },
            { class_id: 21, date: '2026-12-15', time: '10:00 - 12:00', subject: 'ECONOMICS' },
            { class_id: 20, date: '2026-12-15', time: '10:00 - 12:00', subject: 'CHEMISTRY' },
            { class_id: 20, date: '2026-12-15', time: '11:15 - 12:30', subject: 'BIOLOGY' },
        ]);
        expect(rows.map((r) => [r.time, r.cells[20]?.subject ?? '-', r.cells[20]?.time ?? '-', r.cells[21]?.subject ?? '-'])).toEqual([
            ['10:00 - 12:00', 'CHEMISTRY', '10:00 - 12:00', 'BIOLOGY'],
            ['10:00 - 12:00', 'BIOLOGY', '11:15 - 12:30', 'ECONOMICS'],
        ]);
        // School times have no AM / PM: 9:00 comes before 10:00, 1:00 after 12:00.
        expect(['1:00 - 2:00', '12:00 - 12:45', '10:00 - 11:00', '9:00 - 11:30'].sort((a, b) => startMinutes(a) - startMinutes(b))).toEqual([
            '9:00 - 11:30',
            '10:00 - 11:00',
            '12:00 - 12:45',
            '1:00 - 2:00',
        ]);
    });

    it('Secondary: logos, letter heading, campus, grid, notes, signature and footer', async () => {
        const { texts, images } = await sheet({
            ...base,
            layout: 'SECONDARY',
            title: 'PRELIMINARY ASSESSMENTS',
            classes: [
                { id: 19, description: 'X' },
                { id: 18, description: 'IX' },
            ],
            papers: [
                { class_id: 18, date: '2026-12-12', time: '8:00 - 11:30', subject: 'chemistry practical' },
                { class_id: 18, date: '2026-12-11', time: '8:00 - 11:30', subject: 'PHYSICS PRACTICAL' },
                { class_id: 19, date: '2026-12-11', time: '8:00 - 11:30', subject: 'CHEMISTRY PRACTICAL' },
            ],
        });
        expect(images).toBe(3); // crest, motto, signature
        expect(texts.slice(0, 9)).toEqual([
            'DAY   :  SATURDAY',
            'REF . # : TAFSS-0001/1',
            'DATE :  OCTOBER 24, 2026',
            'THE AMERICAN FOUNDATION SECONDARY SCHOOL',
            'SCHEDULE OF PRELIMINARY ASSESSMENTS',
            'CLASSES IX & X',
            'SESSION : 2026 - 2027',
            'CAMPUS - II',
            'DAY',
        ]);
        const h = texts.indexOf('DAY', 1);
        expect(texts.slice(h, h + 15)).toEqual([
            'DAY', 'DATE', 'ASSESSMENT TIMINGS', 'IX', 'X',
            'FRIDAY', '11 - 12 - 2026', '8:00 - 11:30', 'PHYSICS PRACTICAL', 'CHEMISTRY PRACTICAL',
            'SATURDAY', '12 - 12 - 2026', '8:00 - 11:30', 'CHEMISTRY PRACTICAL', '-',
        ]);
        expect(texts).toContain('NOTE:');
        expect(texts).toContain('●   NO PRE OR POST ASSESSMENT WILL BE CONDUCTED.');
        expect(texts).toContain('The American Foundation Secondary School.');
        expect(texts).toContain('CAMPUS - II : SECONDARY SEGMENT');
        expect(texts).not.toContain('Regards,');
    });

    it('O Levels: serial, a LEVELS band and a timing column beside every level', async () => {
        const { texts, images } = await sheet({
            ...base,
            layout: 'O_LEVEL',
            title: 'PRE - MOCK & FIRST SEMESTER ASSESSMENTS SCHEDULE OF O LEVELS',
            referenceNo: null,
            classes: [
                { id: 12, description: 'O-I' },
                { id: 13, description: 'O-II' },
            ],
            papers: [
                { class_id: 12, date: '2026-12-11', time: '8:00 – 11:30', subject: 'URDU' },
                { class_id: 13, date: '2026-12-11', time: '8 : 00 - 11:30', subject: 'URDU' },
                { class_id: 13, date: '2026-12-22', time: '8 : 00 - 11:30', subject: 'MATHEMATICS' },
            ],
        });
        expect(images).toBe(3);
        expect(texts).toContain('THE AMERICAN FOUNDATION SCHOOL FOR A LEVEL STUDIES');
        expect(texts).toContain('SESSION 2026 - 2027');
        expect(texts).not.toContain('CAMPUS - II');
        const band = texts.indexOf('LEVELS');
        expect(texts.slice(band, band + 18)).toEqual([
            'LEVELS',
            'S. #', 'DAY', 'DATE', 'O-I', 'ASSESSMENT TIMINGS', 'O-II', 'ASSESSMENT TIMINGS',
            '1', 'FRIDAY', '11 - 12 - 2026', 'URDU', '8:00 – 11:30', 'URDU', '8 : 00 - 11:30',
            '2', 'TUESDAY', '22 - 12 - 2026',
        ]);
        expect(texts.slice(band + 18, band + 22)).toEqual(['-', '-', 'MATHEMATICS', '8 : 00 - 11:30']);
        expect(texts).toContain('Regards,');
        expect(texts).toContain('TAFSAL : O & A LEVEL SEGMENT');
    });

    it('Senior and Junior: their own class names, dashes, bands and footers', async () => {
        const senior = await sheet({
            ...base,
            layout: 'SENIOR',
            segmentLine: 'SENIOR CAMBRIDGE',
            classes: [{ id: 9, description: 'SR-I' }],
            papers: [{ class_id: 9, date: '2026-12-11', time: '8:00 – 11:30', subject: 'CHEMISTRY' }],
        });
        const sh = senior.texts.indexOf('S #');
        expect(senior.texts.slice(sh, sh + 10)).toEqual(['S #', 'DAY', 'DATE', 'ASSESSMENT TIMINGS', 'SR - I', '1', 'FRIDAY', '11 – 12 – 2026', '8:00 – 11:30', 'CHEMISTRY']);
        expect(senior.texts).toContain('SESSION : 2026 – 2027');
        expect(senior.texts).toContain('CAMPUS - II : SENIOR CAMBRIDGE SEGMENT');

        const junior = await sheet({
            ...base,
            layout: 'JUNIOR',
            segmentLine: 'LEVELS : JR. I TO JR.V',
            classes: [
                { id: 4, description: 'JR-I' },
                { id: 5, description: 'JR-II' },
            ],
            papers: [{ class_id: 4, date: '2026-12-11', time: '8:00 – 11:30', subject: 'ENGLISH COMPOSITIONS' }],
        });
        const jh = junior.texts.indexOf('S. #');
        expect(junior.texts.slice(jh, jh + 13)).toEqual([
            'S. #', 'DAY', 'DATE', 'LEVELS', 'ASSESSMENT TIMINGS', 'JR. I', 'JR. II',
            '1', 'FRIDAY', '11 – 12 – 2026', '8:00 – 11:30', 'ENGLISH COMPOSITIONS', '-',
        ]);
        expect(junior.texts).toContain('GULISTAN -E- JAUHAR NETWORK  |  NORTH NAZIMABAD NETWORK  |  SCHEME 33 NETWORK');
    });
});

describe('TAFSD-525 layouts and presets', () => {
    it('TAFSD-657: a schedule shared by several campuses gets a sheet per campus, each with its own heading and footer', async () => {
        const input: ScheduleSheetInput = {
            ...base,
            campuses: [
                { label: 'CAMPUS - II', address: 'C - 61, BLOCK # 13, GULISTAN-E-JAUHAR' },
                { label: 'KANEEZ FATIMA CAMPUS', address: 'B 2 GULSHAN E KANEEZ FATIMA' },
            ],
            layout: 'SECONDARY',
            classes: [{ id: 18, description: 'IX' }],
            papers: [{ class_id: 18, date: '2026-12-12', time: '8:00 - 11:30', subject: 'URDU' }],
            withoutImages: true,
        };
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load((await buildScheduleWorkbook(input)) as any);
        expect(wb.worksheets.map((w) => w.name)).toEqual(['CAMPUS - II', 'KANEEZ FATIMA CAMPUS']);
        const texts = (ws: ExcelJS.Worksheet) => {
            const out: string[] = [];
            ws.eachRow((row) => row.eachCell((c) => c.master === c && c.value && out.push(String(c.value))));
            return out;
        };
        expect(texts(wb.worksheets[0])).toEqual(expect.arrayContaining(['CAMPUS - II : SECONDARY SEGMENT', 'C - 61, BLOCK # 13, GULISTAN-E-JAUHAR', 'URDU']));
        expect(texts(wb.worksheets[1])).toEqual(expect.arrayContaining(['KANEEZ FATIMA CAMPUS : SECONDARY SEGMENT', 'B 2 GULSHAN E KANEEZ FATIMA', 'URDU']));
        expect(texts(wb.worksheets[1]).join('|')).not.toContain('GULISTAN');
    });

    it('TAFSD-657: names sheets "Schedule" for one campus, else by campus, as Excel allows', () => {
        expect(sheetNames(['CAMPUS - II'])).toEqual(['Schedule']);
        expect(sheetNames(['A/B: [x]?', 'a/b: [x]?', 'X'.repeat(40)])).toEqual(['A B x', 'a b x 2', 'X'.repeat(28)]);
    });

    it('takes the layout from the classes when none was chosen', () => {
        expect(inferScheduleLayout([18, 19])).toBe('SECONDARY');
        expect(inferScheduleLayout([12, 13, 14])).toBe('O_LEVEL');
        expect(inferScheduleLayout([9, 10, 11])).toBe('SENIOR');
        expect(inferScheduleLayout([4, 5, 6, 7, 8])).toBe('JUNIOR');
        expect(inferScheduleLayout([20, 21])).toBe('SENIOR');
        expect(inferScheduleLayout([14, 18])).toBe('SENIOR');
    });

    it('names Gulistan-e-Johar as the school does, and other campuses by their own name', () => {
        expect(campusOnSheet({ campus_code: 'GEJ', campus_name: 'Gulistan-e-Johar Campus', address: 'x' }).label).toBe('CAMPUS - II');
        const knf = campusOnSheet({ campus_code: 'KNF', campus_name: 'Kaneez Fatima Campus', address: 'B 2 Gulshan E Kaneez Fatima' });
        expect(knf).toEqual({ label: 'KANEEZ FATIMA CAMPUS', address: 'B 2 GULSHAN E KANEEZ FATIMA' });
    });

    it('cleans stored preset rows', () => {
        expect(
            presetRows([
                { time: ' 8:00 ', cells: { '18': ' PHYSICS ', '19': '', x: 'no' }, times: { '18': '9:00' } },
                { time: '8:00', cells: { '18': 'URDU' }, times: {} },
                { time: '8:00', cells: { '20': 'BIOLOGY' }, codes: { '20': ' 9700 / 22 ', '21': '' } },
                'junk',
            ]),
        ).toEqual([
            { time: '8:00', cells: { '18': 'PHYSICS' }, times: { '18': '9:00' } },
            { time: '8:00', cells: { '18': 'URDU' } },
            { time: '8:00', cells: { '20': 'BIOLOGY' }, codes: { '20': '9700 / 22' } },
        ]);
        expect(presetRows(null)).toEqual([]);
    });
});
