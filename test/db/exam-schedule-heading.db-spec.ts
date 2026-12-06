/**
 * TAFSD-591: a schedule's own heading for the schedule sheet, apart from the
 * assessment name (title) that the statement of entry and admit card print.
 *
 * Covered: the heading saves, reads back and clears; left empty, the sheet keeps
 * "SCHEDULE OF " + the title; set, the sheet prints it while issued documents
 * still print only the assessment name; a preset carries it; an over-long one is refused.
 */
import { DEFAULT_APP_TEXTS } from '../../src/modules/exam-documents/exam-app-texts';
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import * as ExcelJS from 'exceljs';
import type { PrismaService } from '../../prisma/prisma.service';
import * as examDocPage from '../../src/modules/exam-documents/exam-document-page';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CLASS_AUG, STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let admin: ReturnType<typeof client>;

const body = (over: object = {}) => ({
    ...DEFAULT_APP_TEXTS,
    campus_ids: [CAMPUS_A],
    academic_year: YEAR,
    title: 'FIRST SEMESTER ASSESSMENTS',
    fee_date: '2026-12-01',
    notes: [],
    class_ids: [CLASS_AUG],
    papers: [{ class_id: CLASS_AUG, paper_date: '2026-12-14', time_text: '8:00 – 11:30', subject: 'ENGLISH' }],
    ...over,
});

const binary = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
};

/** Every text cell of the exported schedule sheet. */
async function sheetTexts(id: number): Promise<string[]> {
    const res = await admin.get(`/exam-documents/schedules/${id}/export`).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    const texts: string[] = [];
    wb.worksheets[0].eachRow((row) => row.eachCell((c) => c.master === c && c.value !== null && texts.push(String(c.value))));
    return texts;
}

beforeAll(async () => {
    let jwt: JwtService;
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await prisma.campus_classes.create({ data: { campus_id: CAMPUS_A, class_id: CLASS_AUG } });
    admin = client(app, tokenFor(jwt, USERS.admin));
});

afterAll(async () => {
    await app?.close();
});

describe('the schedule heading', () => {
    it('left empty, the sheet is headed "SCHEDULE OF" + the assessment name', async () => {
        const created = await admin.post('/exam-documents/schedules').send(body());
        expect(created.status).toBe(201);
        expect(created.body.data.schedule_heading).toBeNull();
        expect(await sheetTexts(created.body.data.id)).toContain('SCHEDULE OF FIRST SEMESTER ASSESSMENTS');
    });

    it('saves, reads back, heads the sheet, and clears back to the default', async () => {
        const created = await admin
            .post('/exam-documents/schedules')
            .send(body({ schedule_heading: '  pre - mock & first semester assessments schedule of o levels ' }));
        expect(created.status).toBe(201);
        const id = created.body.data.id;
        expect((await admin.get(`/exam-documents/schedules/${id}`)).body.data.schedule_heading).toBe(
            'pre - mock & first semester assessments schedule of o levels',
        );
        const texts = await sheetTexts(id);
        expect(texts).toContain('PRE - MOCK & FIRST SEMESTER ASSESSMENTS SCHEDULE OF O LEVELS');
        expect(texts).not.toContain('SCHEDULE OF FIRST SEMESTER ASSESSMENTS');

        expect((await admin.put(`/exam-documents/schedules/${id}`).send(body({ schedule_heading: '' }))).status).toBe(200);
        expect((await admin.get(`/exam-documents/schedules/${id}`)).body.data.schedule_heading).toBeNull();
        expect(await sheetTexts(id)).toContain('SCHEDULE OF FIRST SEMESTER ASSESSMENTS');
    });

    it('issued documents print only the assessment name, never the heading', async () => {
        const created = await admin.post('/exam-documents/schedules').send(body({ schedule_heading: 'SCHEDULE OF THE FIRST SEMESTER' }));
        const id = created.body.data.id;
        expect((await admin.patch(`/exam-documents/schedules/${id}/status`).send({ status: 'PUBLISHED' })).status).toBe(200);

        const build = jest.spyOn(examDocPage, 'buildExamDocPage');
        try {
            const res = await admin.post(`/exam-documents/schedules/${id}/documents`).send({ student_ids: [STUDENT.A1] });
            expect(res.status).toBe(200);
            const page = build.mock.results[0].value;
            expect(page.assessment).toBe('FIRST SEMESTER ASSESSMENTS');
            expect(page.lines[0]).toBe('FIRST SEMESTER ASSESSMENTS');
            expect(JSON.stringify(page)).not.toContain('SCHEDULE OF THE FIRST SEMESTER');
        } finally {
            build.mockRestore();
        }
    });

    it('is carried on a preset', async () => {
        const res = await admin.post('/exam-documents/presets').send({
            name: 'O Levels pre-mock',
            layout: 'O_LEVEL',
            title: 'PRE - MOCK & FIRST SEMESTER ASSESSMENTS',
            schedule_heading: 'PRE - MOCK & FIRST SEMESTER ASSESSMENTS SCHEDULE OF O LEVELS',
            class_ids: [CLASS_AUG],
            rows: [{ time: '8:00 – 11:30', cells: { [CLASS_AUG]: 'URDU' } }],
            notes: [],
        });
        expect(res.status).toBe(201);
        expect(res.body.data.schedule_heading).toBe('PRE - MOCK & FIRST SEMESTER ASSESSMENTS SCHEDULE OF O LEVELS');
    });

    it('refuses a heading over 200 characters', async () => {
        expect((await admin.post('/exam-documents/schedules').send(body({ schedule_heading: 'X'.repeat(201) }))).status).toBe(400);
    });

    it('TAFSD-676: requires every parent-app text and saves them as written', async () => {
        const blank = await admin.post('/exam-documents/schedules').send(body({ app_held_button: '   ' }));
        expect(blank.status).toBe(400);
        expect(blank.body.message).toMatch(/On-hold card: pay button can't be empty/);
        const missing: Record<string, unknown> = body();
        delete missing.app_push_title;
        expect((await admin.post('/exam-documents/schedules').send(missing)).status).toBe(400);
        const wrong = await admin.post('/exam-documents/schedules').send(body({ app_push_body: 'Pay {AMOUNT_DUE}' }));
        expect(wrong.status).toBe(400);
        expect(wrong.body.message).toMatch(/can't use \{AMOUNT_DUE\}/);

        const created = await admin.post('/exam-documents/schedules').send(body({ app_held_button: '  Pay now ', app_held_title: '{DOC} waiting' }));
        expect(created.status).toBe(201);
        expect(created.body.data).toMatchObject({ app_held_button: 'Pay now', app_held_title: '{DOC} waiting', app_push_title: '{DOC} ready' });
        const id = created.body.data.id;
        const edited = await admin.put(`/exam-documents/schedules/${id}`).send(body({ app_held_button: 'Clear dues' }));
        expect(edited.body.data.app_held_button).toBe('Clear dues');
        const log = await prisma.audit_logs.findFirst({ where: { entity_type: 'EXAM_SCHEDULE', entity_id: String(id), field: 'app_held_button' } });
        expect(log).toMatchObject({ old_value: 'Pay now', new_value: 'Clear dues' });
    });
});
