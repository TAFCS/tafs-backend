/**
 * TAFSD-631: a schedule's own back page for its statements of entry, end to end
 * through the real guards into a real Postgres.
 *
 * Covered: a schedule saved without rules keeps the standard notice (empty), its own
 * rules and subtitle save, edit and clear, blank rules are dropped, too many rules are
 * refused, a preset carries them, documents issue with them, and the editor's preview
 * returns the standard text per notice sheet. (react-pdf is stubbed here, so whether
 * a page spills onto a second sheet is checked by scripts/exam-back-notice-fit.ts.)
 */
import { DEFAULT_APP_TEXTS } from '../../src/modules/exam-documents/exam-app-texts';
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CLASS_AUG, STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;

const body = (over: object = {}) => ({
    ...DEFAULT_APP_TEXTS,
    campus_ids: [CAMPUS_A],
    academic_year: YEAR,
    title: 'FIRST SEMESTER ASSESSMENTS',
    fee_date: '2026-12-01',
    notes: ['THE RESULT WILL BE DISTRIBUTED IN THE PTM ON 30 JANUARY.'],
    class_ids: [CLASS_AUG],
    papers: [{ class_id: CLASS_AUG, paper_date: '2026-12-14', time_text: '8:00 – 11:30', subject: 'ENGLISH' }],
    ...over,
});

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await prisma.campus_classes.create({ data: { campus_id: CAMPUS_A, class_id: CLASS_AUG } });
    admin = client(app, tokenFor(jwt, USERS.admin));
});

afterAll(async () => {
    await app?.close();
});

describe('the back page on a schedule', () => {
    it('keeps the standard notice when the editor sends no rules', async () => {
        const created = await admin.post('/exam-documents/schedules').send(body());
        expect(created.status).toBe(201);
        expect(created.body.data).toMatchObject({ back_notice_items: [], back_notice_subtitle: null });
    });

    it('saves, edits and clears its own rules', async () => {
        const created = await admin
            .post('/exam-documents/schedules')
            .send(body({ back_notice_items: ['  NO BAGS IN THE HALL. ', '', 'YOU **MUST** BRING:\n- A PEN\n- A RULER'], back_notice_subtitle: ' READ THESE. ' }));
        expect(created.status).toBe(201);
        const id = created.body.data.id;
        expect(created.body.data.back_notice_items).toEqual(['NO BAGS IN THE HALL.', 'YOU **MUST** BRING:\n- A PEN\n- A RULER']);
        expect(created.body.data.back_notice_subtitle).toBe('READ THESE.');

        const edited = await admin.put(`/exam-documents/schedules/${id}`).send(body({ back_notice_items: ['ONE RULE.'] }));
        expect(edited.status).toBe(200);
        expect((await admin.get(`/exam-documents/schedules/${id}`)).body.data).toMatchObject({ back_notice_items: ['ONE RULE.'], back_notice_subtitle: null });

        const reset = await admin.put(`/exam-documents/schedules/${id}`).send(body({ back_notice_items: [] }));
        expect(reset.body.data.back_notice_items).toEqual([]);
    });

    it('refuses more than 25 rules', async () => {
        const res = await admin.post('/exam-documents/schedules').send(body({ back_notice_items: Array(26).fill('A RULE.') }));
        expect(res.status).toBe(400);
    });

    it('issues statements of entry with its own back page', async () => {
        const created = await admin.post('/exam-documents/schedules').send(body({ back_notice_items: ['NO BAGS IN THE HALL.'] }));
        const id = created.body.data.id;
        expect((await admin.patch(`/exam-documents/schedules/${id}/status`).send({ status: 'PUBLISHED' })).status).toBe(200);
        const res = await admin.post(`/exam-documents/schedules/${id}/documents`).send({ student_ids: [STUDENT.A1] });
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('application/pdf');
    });

    it('carries the back page on a preset', async () => {
        const res = await admin.post('/exam-documents/presets').send({
            name: 'Winter Sr',
            layout: 'SENIOR',
            title: 'WINTER ASSESSMENTS',
            class_ids: [CLASS_AUG],
            rows: [{ time: '8:00 – 10:30', cells: { [CLASS_AUG]: 'ENGLISH' } }],
            notes: [],
            back_notice_items: ['NO BAGS IN THE HALL.'],
            back_notice_subtitle: 'READ THESE.',
        });
        expect(res.status).toBe(201);
        const preset = (await admin.get('/exam-documents/presets')).body.data.find((p: { name: string }) => p.name === 'Winter Sr');
        expect(preset).toMatchObject({ back_notice_items: ['NO BAGS IN THE HALL.'], back_notice_subtitle: 'READ THESE.' });
    });

    it("previews the draft's back page per notice sheet, with the standard text to edit from", async () => {
        const res = await admin.post('/exam-documents/schedules/back-notice-preview').send({
            campus_ids: [CAMPUS_A],
            title: 'FIRST SEMESTER ASSESSMENTS',
            notes: ['THE RESULT WILL BE DISTRIBUTED IN THE PTM ON 30 JANUARY.'],
            class_ids: [CLASS_AUG],
            papers: [],
            document_notes: [],
            back_notice_items: [],
        });
        expect(res.status).toBe(200);
        expect(res.body.data.custom).toBe(false);
        expect(res.body.data.kinds).toHaveLength(1);
        const [kind] = res.body.data.kinds;
        expect(kind).toMatchObject({ kind: 'senior', fits: true });
        expect(kind.standard.items).toContain('OVERWRITING IS STRICTLY PROHIBITED.');
        expect(kind.standard.items[kind.standard.items.length - 1]).toBe('THE RESULT WILL BE DISTRIBUTED IN THE PTM ON 30 JANUARY.');
        expect(typeof kind.pdf_base64).toBe('string');
    });
});
