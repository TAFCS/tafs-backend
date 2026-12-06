/**
 * TAFSD-632: a schedule's reporting time (REPORT BY on its statements of entry), end to end
 * through the real guards into a real Postgres: it saves trimmed, edits and clears, is
 * refused past 20 characters, rides on a preset, documents issue with it (and print the
 * issuer's name, read from users), and the front-page preview accepts it.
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
    notes: [],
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

describe('the reporting time on a schedule', () => {
    it('is empty unless set, saves trimmed, edits and clears', async () => {
        const plain = await admin.post('/exam-documents/schedules').send(body());
        expect(plain.status).toBe(201);
        expect(plain.body.data.reporting_time).toBeNull();

        const created = await admin.post('/exam-documents/schedules').send(body({ reporting_time: '  7:45   AM ' }));
        expect(created.status).toBe(201);
        const id = created.body.data.id;
        expect(created.body.data.reporting_time).toBe('7:45 AM');

        const edited = await admin.put(`/exam-documents/schedules/${id}`).send(body({ reporting_time: '8:00 AM' }));
        expect(edited.body.data.reporting_time).toBe('8:00 AM');
        const cleared = await admin.put(`/exam-documents/schedules/${id}`).send(body({ reporting_time: '' }));
        expect(cleared.body.data.reporting_time).toBeNull();
    });

    it('refuses more than 20 characters', async () => {
        const res = await admin.post('/exam-documents/schedules').send(body({ reporting_time: 'x'.repeat(21) }));
        expect(res.status).toBe(400);
    });

    it('issues statements of entry with it', async () => {
        const created = await admin.post('/exam-documents/schedules').send(body({ reporting_time: '7:45 AM' }));
        const id = created.body.data.id;
        expect((await admin.patch(`/exam-documents/schedules/${id}/status`).send({ status: 'PUBLISHED' })).status).toBe(200);
        const res = await admin.post(`/exam-documents/schedules/${id}/documents`).send({ student_ids: [STUDENT.A1] });
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('application/pdf');
    });

    it('rides on a preset', async () => {
        const res = await admin.post('/exam-documents/presets').send({
            name: 'Reporting Sr',
            layout: 'SENIOR',
            title: 'WINTER ASSESSMENTS',
            class_ids: [CLASS_AUG],
            rows: [{ time: '8:00 – 10:30', cells: { [CLASS_AUG]: 'ENGLISH' } }],
            notes: [],
            reporting_time: '7:30 AM',
        });
        expect(res.status).toBe(201);
        const preset = (await admin.get('/exam-documents/presets')).body.data.find((p: { name: string }) => p.name === 'Reporting Sr');
        expect(preset.reporting_time).toBe('7:30 AM');
    });

    it('is accepted by the front-page preview', async () => {
        const res = await admin.post('/exam-documents/schedules/front-note-preview').send({
            campus_ids: [CAMPUS_A],
            title: 'FIRST SEMESTER ASSESSMENTS',
            class_ids: [CLASS_AUG],
            document_notes: [],
            reporting_time: '7:45 AM',
            papers: [{ class_id: CLASS_AUG, paper_date: '2026-12-14', time_text: '8:00 – 11:30', subject: 'ENGLISH' }],
        });
        expect(res.status).toBe(200);
    });
});
