/**
 * TAFSD-691: exam schedules are scoped by campus, class and segment, and every
 * sub-permission is enforced by the API, end to end through the real guards
 * into a real Postgres.
 *
 * Covered: a scoped person lists only schedules with one of their campuses and
 * one of their classes (segment riding on the class); any other schedule is a
 * 404 on every :id route; a schedule partly outside their scope is readable but
 * can't be changed (403), and its roster shows only their students; a draft
 * naming a class outside the scope is refused; presets follow the same rule;
 * the schedule's fee date needs "Change fee dates" on top of "Create and edit",
 * on its own route and through a full save; the Issued documents page scopes by
 * the class a document was issued in as well as the student's class today.
 */
import { DEFAULT_APP_TEXTS } from '../../src/modules/exam-documents/exam-app-texts';
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { StaffRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CAMPUS_B, CLASS_APR, CLASS_AUG, STUDENT, USERS, YEAR, seedSchool, type SeededUser } from './helpers/fixtures';

const TILE = 'student.exam_documents';
const SEG_JUNIOR = 1;
const SEG_SENIOR = 2;

/** Each holds the tile plus `actions`, inside `scope`. */
const PEOPLE = {
    campusA: { id: 'tafsd691-campus-a', username: 'tafsd691.campusa', role: StaffRole.FINANCE_CLERK },
    campusAFeeDates: { id: 'tafsd691-campus-a-fd', username: 'tafsd691.campusafd', role: StaffRole.FINANCE_CLERK },
    classApr: { id: 'tafsd691-class-apr', username: 'tafsd691.classapr', role: StaffRole.FINANCE_CLERK },
    senior: { id: 'tafsd691-senior', username: 'tafsd691.senior', role: StaffRole.FINANCE_CLERK },
} satisfies Record<string, SeededUser>;

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let as: Record<keyof typeof PEOPLE, ReturnType<typeof client>>;
/** S_A: campus A, Class VI. S_B: campus B, Class VI. MIXED: campus A, VI and O-I. S_APR: campus A, O-I. */
const S = { A: 0, B: 0, MIXED: 0, APR: 0 };

const body = (over: object = {}) => ({
    ...DEFAULT_APP_TEXTS,
    campus_ids: [CAMPUS_A],
    academic_year: YEAR,
    title: 'FIRST SEMESTER ASSESSMENTS',
    fee_date: '2026-12-01',
    notes: [],
    class_ids: [CLASS_APR],
    papers: [{ class_id: CLASS_APR, paper_date: '2026-12-14', time_text: '8:00 – 11:30', subject: 'ENGLISH' }],
    ...over,
});

async function schedule(title: string, campusIds: number[], classIds: number[]) {
    const row = await prisma.exam_schedules.create({
        data: {
            exam_schedule_campuses: { create: campusIds.map((campus_id) => ({ campus_id })) },
            academic_year: YEAR,
            title,
            fee_date: new Date('2026-12-01'),
            status: 'PUBLISHED',
            exam_schedule_classes: { create: classIds.map((class_id) => ({ class_id })) },
            exam_schedule_papers: {
                create: classIds.map((class_id) => ({ class_id, paper_date: new Date('2026-12-14'), time_text: '8:00 – 11:30', subject: 'ENGLISH' })),
            },
        },
    });
    return row.id;
}

async function person(u: SeededUser, actions: string[], scope: { dimension: 'CAMPUS' | 'CLASS' | 'SEGMENT'; ref_id: number }[]) {
    await prisma.users.create({ data: { id: u.id, username: u.username, full_name: u.username, role: u.role, password_hash: 'x', is_active: true } });
    await prisma.user_tile_grants.create({ data: { user_id: u.id, tile_id: TILE, allow: true, granted_by: USERS.admin.id } });
    for (const action_id of actions) {
        await prisma.user_tile_action_grants.create({ data: { user_id: u.id, tile_id: TILE, action_id, allow: true, granted_by: USERS.admin.id } });
    }
    for (const s of scope) await prisma.user_scope_entries.create({ data: { user_id: u.id, ...s } });
}

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    // Neither is reset by seedSchool; schedules and presets left by other specs would skew the lists.
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "exam_schedules", "exam_schedule_presets" RESTART IDENTITY CASCADE');
    for (const seg of [
        { id: SEG_JUNIOR, code: 'TAFSD691-JR', name: 'Junior' },
        { id: SEG_SENIOR, code: 'TAFSD691-SR', name: 'Senior' },
    ]) {
        await prisma.segments.upsert({ where: { id: seg.id }, update: {}, create: seg });
    }
    await prisma.classes.update({ where: { id: CLASS_AUG }, data: { segment_id: SEG_JUNIOR } });
    await prisma.classes.update({ where: { id: CLASS_APR }, data: { segment_id: SEG_SENIOR } });
    await prisma.campus_classes.createMany({
        data: [
            { campus_id: CAMPUS_A, class_id: CLASS_AUG },
            { campus_id: CAMPUS_A, class_id: CLASS_APR },
            { campus_id: CAMPUS_B, class_id: CLASS_AUG },
        ],
    });

    S.A = await schedule('CAMPUS A JUNIOR', [CAMPUS_A], [CLASS_AUG]);
    S.B = await schedule('CAMPUS B JUNIOR', [CAMPUS_B], [CLASS_AUG]);
    S.MIXED = await schedule('CAMPUS A MIXED', [CAMPUS_A], [CLASS_AUG, CLASS_APR]);
    S.APR = await schedule('CAMPUS A SENIOR', [CAMPUS_A], [CLASS_APR]);

    await person(PEOPLE.campusA, ['manage_schedules', 'issue'], [{ dimension: 'CAMPUS', ref_id: CAMPUS_A }]);
    await person(PEOPLE.campusAFeeDates, ['manage_schedules', 'change_fee_dates'], [{ dimension: 'CAMPUS', ref_id: CAMPUS_A }]);
    await person(PEOPLE.classApr, ['manage_schedules', 'change_fee_dates'], [{ dimension: 'CLASS', ref_id: CLASS_APR }]);
    await person(PEOPLE.senior, [], [{ dimension: 'SEGMENT', ref_id: SEG_SENIOR }]);

    admin = client(app, tokenFor(jwt, USERS.admin));
    as = {
        campusA: client(app, tokenFor(jwt, PEOPLE.campusA)),
        campusAFeeDates: client(app, tokenFor(jwt, PEOPLE.campusAFeeDates)),
        classApr: client(app, tokenFor(jwt, PEOPLE.classApr)),
        senior: client(app, tokenFor(jwt, PEOPLE.senior)),
    };
});

afterAll(async () => {
    await app?.close();
});

const titles = (res: { body: { data: { title: string }[] } }) => res.body.data.map((s) => s.title).sort();

describe('which schedules a scoped person sees', () => {
    it('campus scope: schedules on their campus only; another campus is a 404 everywhere', async () => {
        const list = await as.campusA.get('/exam-documents/schedules');
        expect(list.status).toBe(200);
        expect(titles(list)).toEqual(['CAMPUS A JUNIOR', 'CAMPUS A MIXED', 'CAMPUS A SENIOR']);
        for (const path of ['', '/export', '/students', '/runs', '/fee-dates']) {
            expect((await as.campusA.get(`/exam-documents/schedules/${S.B}${path}`)).status).toBe(404);
        }
        expect((await as.campusA.post(`/exam-documents/schedules/${S.B}/documents`).send({ student_ids: [STUDENT.B1] })).status).toBe(404);
    });

    it('class scope: only schedules with one of their classes', async () => {
        const list = await as.classApr.get('/exam-documents/schedules');
        expect(titles(list)).toEqual(['CAMPUS A MIXED', 'CAMPUS A SENIOR']);
        expect((await as.classApr.get(`/exam-documents/schedules/${S.A}`)).status).toBe(404);
        expect((await as.classApr.get(`/exam-documents/schedules/${S.A}/students`)).status).toBe(404);
    });

    it('segment scope rides on the class', async () => {
        const list = await as.senior.get('/exam-documents/schedules');
        expect(titles(list)).toEqual(['CAMPUS A MIXED', 'CAMPUS A SENIOR']);
        expect((await as.senior.get(`/exam-documents/schedules/${S.A}`)).status).toBe(404);
    });

    it('the class filter narrows within the scope', async () => {
        expect(titles(await as.campusA.get(`/exam-documents/schedules?class_ids=${CLASS_APR}`))).toEqual(['CAMPUS A MIXED', 'CAMPUS A SENIOR']);
        expect(titles(await as.classApr.get(`/exam-documents/schedules?class_ids=${CLASS_AUG}`))).toEqual(['CAMPUS A MIXED']);
    });
});

describe('a schedule partly outside the scope', () => {
    it('is readable, says how far it reaches, and its roster lists only their students', async () => {
        const res = await as.classApr.get(`/exam-documents/schedules/${S.MIXED}`);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ your_campus_ids: [CAMPUS_A], your_class_ids: [CLASS_APR], fully_in_your_scope: false });
        const roster = await as.classApr.get(`/exam-documents/schedules/${S.MIXED}/students`);
        expect(roster.status).toBe(200);
        expect(roster.body.data.rows.map((r: { cc: number }) => r.cc)).toEqual([STUDENT.A_APR]);

        const full = await as.classApr.get(`/exam-documents/schedules/${S.APR}`);
        expect(full.body.data.fully_in_your_scope).toBe(true);
    });

    it("can't be changed, published or deleted by them", async () => {
        const id = S.MIXED;
        const put = await as.classApr.put(`/exam-documents/schedules/${id}`).send(body({ class_ids: [CLASS_AUG, CLASS_APR] }));
        expect(put.status).toBe(403);
        expect((await as.classApr.patch(`/exam-documents/schedules/${id}/status`).send({ status: 'DRAFT' })).status).toBe(403);
        expect((await as.classApr.patch(`/exam-documents/schedules/${id}/fee-date`).send({ fee_date: '2026-11-01' })).status).toBe(403);
        expect((await as.classApr.delete(`/exam-documents/schedules/${id}`)).status).toBe(403);
        const row = await prisma.exam_schedules.findUniqueOrThrow({ where: { id } });
        expect(row.status).toBe('PUBLISHED');
        expect(row.fee_date.toISOString().slice(0, 10)).toBe('2026-12-01');
    });

    it('one wholly inside the scope can be changed', async () => {
        const res = await as.classApr.patch(`/exam-documents/schedules/${S.APR}/status`).send({ status: 'DRAFT' });
        expect(res.status).toBe(200);
        await prisma.exam_schedules.update({ where: { id: S.APR }, data: { status: 'PUBLISHED' } });
    });
});

describe('making schedules and presets', () => {
    it('refuses a class outside the scope, and allows one inside it', async () => {
        expect((await as.classApr.post('/exam-documents/schedules').send(body({ class_ids: [CLASS_AUG], papers: [] }))).status).toBe(403);
        expect((await as.campusA.post('/exam-documents/schedules').send(body({ campus_ids: [CAMPUS_B], class_ids: [CLASS_AUG], papers: [] }))).status).toBe(403);
        const ok = await as.classApr.post('/exam-documents/schedules').send(body());
        expect(ok.status).toBe(201);
        await prisma.exam_schedules.delete({ where: { id: ok.body.data.id } });
    });

    it('lists presets with a class in scope, and refuses one outside it', async () => {
        const preset = (class_ids: number[], name: string) => ({
            name,
            layout: 'SENIOR',
            title: 'MID-YEAR EXAMINATION',
            class_ids,
            rows: [{ time: '8:00 – 10:30', cells: Object.fromEntries(class_ids.map((c) => [c, 'ENGLISH'])) }],
            notes: [],
        });
        expect((await admin.post('/exam-documents/presets').send(preset([CLASS_AUG], 'Junior only'))).status).toBe(201);
        expect((await admin.post('/exam-documents/presets').send(preset([CLASS_AUG, CLASS_APR], 'Both'))).status).toBe(201);
        expect((await as.classApr.post('/exam-documents/presets').send(preset([CLASS_AUG], 'Not mine'))).status).toBe(403);

        const listed = await as.classApr.get('/exam-documents/presets');
        expect(listed.body.data.map((p: { name: string }) => p.name)).toEqual(['Both']);
        const both = listed.body.data[0].id;
        const junior = (await admin.get('/exam-documents/presets')).body.data.find((p: { name: string }) => p.name === 'Junior only').id;
        expect((await as.classApr.delete(`/exam-documents/presets/${junior}`)).status).toBe(404);
        expect((await as.classApr.delete(`/exam-documents/presets/${both}`)).status).toBe(403);
    });
});

describe('the fee date is its own grant', () => {
    it('without "Change fee dates": no schedule fee date change, no preview, no change through a save', async () => {
        expect((await as.campusA.patch(`/exam-documents/schedules/${S.A}/fee-date`).send({ fee_date: '2026-11-01' })).status).toBe(403);
        expect(
            (await as.campusA.post(`/exam-documents/schedules/${S.A}/student-fee-dates/preview`).send({ student_ids: [STUDENT.A1], fee_date: '2026-11-01' })).status,
        ).toBe(403);
        expect(
            (await as.campusA.put(`/exam-documents/schedules/${S.A}/student-fee-dates`).send({ student_ids: [STUDENT.A1], fee_date: '2026-11-01' })).status,
        ).toBe(403);

        const draft = body({ class_ids: [CLASS_AUG], papers: [{ class_id: CLASS_AUG, paper_date: '2026-12-14', time_text: '8:00 – 11:30', subject: 'ENGLISH' }] });
        expect((await as.campusA.put(`/exam-documents/schedules/${S.A}`).send({ ...draft, fee_date: '2026-11-01' })).status).toBe(403);
        // The same save keeping the date goes through.
        expect((await as.campusA.put(`/exam-documents/schedules/${S.A}`).send(draft)).status).toBe(200);
        const row = await prisma.exam_schedules.findUniqueOrThrow({ where: { id: S.A } });
        expect(row.fee_date.toISOString().slice(0, 10)).toBe('2026-12-01');
    });

    it('with it, the schedule fee date changes', async () => {
        const res = await as.campusAFeeDates.patch(`/exam-documents/schedules/${S.A}/fee-date`).send({ fee_date: '2026-11-01' });
        expect(res.status).toBe(200);
        expect(res.body.data.fee_date).toBe('2026-11-01');
        await prisma.exam_schedules.update({ where: { id: S.A }, data: { fee_date: new Date('2026-12-01') } });
    });
});

describe('the Issued documents page', () => {
    it('shows a class-scoped person only documents issued in their class, even after a student moves in', async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "exam_document_runs", "exam_documents" RESTART IDENTITY CASCADE');
        expect((await admin.post(`/exam-documents/schedules/${S.MIXED}/documents`).send({ student_ids: [STUDENT.A1, STUDENT.A_APR] })).headers['x-issued-count']).toBe('2');

        const ccs = async () => ((await as.classApr.get('/exam-documents/documents')).body.data.rows as { cc: number }[]).map((r) => r.cc);
        expect(await ccs()).toEqual([STUDENT.A_APR]);

        // A1 moves into O-Level I; the Class VI document stays out of reach.
        await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { class_id: CLASS_APR } });
        try {
            expect(await ccs()).toEqual([STUDENT.A_APR]);
            const opts = (await as.classApr.get('/exam-documents/documents/filter-options')).body.data;
            expect(opts.classes.map((c: { id: number }) => c.id)).toEqual([CLASS_APR]);
        } finally {
            await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { class_id: CLASS_AUG } });
        }
    });
});
