/**
 * TAFSD-768: importing Draft exam runs from SOE schedules over HTTP. A schedule
 * for one class at both its campuses is previewed, imported and imported again.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CAMPUS_B, CLASS_APR, CLASS_AUG, USERS, YEAR, seedSchool } from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;

const node: Record<string, number> = {};
let treeId = 0;
let scheduleId = 0;
let testScheduleId = 0;

type Row = { node_id: number; ticked: boolean; max_marks: number | null; own_slot: { paper_date: string; start_time: string | null; end_time: string | null } | null };

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
    viewer = client(app, tokenFor(jwt, USERS.viewer));
    await prisma.campus_classes.createMany({
        data: [
            { campus_id: CAMPUS_A, class_id: CLASS_AUG },
            { campus_id: CAMPUS_B, class_id: CLASS_AUG },
        ],
    });
    const t = await prisma.subject_trees.create({ data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG } });
    treeId = t.id;
    const add = async (key: string, parent?: string, grading: 'MARKS' | 'GRADES' = 'MARKS') => {
        node[key] = (await prisma.subject_tree_nodes.create({ data: { tree_id: t.id, paper_name: key, parent_id: parent ? node[parent] : undefined, grading_kind: grading } })).id;
    };
    await add('ENGLISH');
    await add('ENGLISH GRAMMAR', 'ENGLISH');
    await add('ENGLISH LITERATURE', 'ENGLISH');
    await add('ENGLISH SPELLING', 'ENGLISH', 'GRADES');
    await add('MATHEMATICS');
    await add('PHYSICS');

    const s = await prisma.exam_schedules.create({
        data: {
            academic_year: YEAR,
            title: 'FIRST TERM ASSESSMENTS',
            fee_date: new Date('2027-01-01T00:00:00Z'),
            status: 'PUBLISHED',
            exam_schedule_campuses: { create: [{ campus_id: CAMPUS_A }, { campus_id: CAMPUS_B }] },
            exam_schedule_classes: { create: [{ class_id: CLASS_AUG }, { class_id: CLASS_APR }] },
        },
    });
    scheduleId = s.id;
    const d = (x: string) => new Date(`${x}T00:00:00Z`);
    await prisma.exam_schedule_papers.createMany({
        data: [
            { schedule_id: s.id, class_id: CLASS_AUG, paper_date: d('2027-01-11'), time_text: '8:00 – 11:30', subject: 'ENGLISH GRAMMAR & ENGLISH LITERATURE' },
            { schedule_id: s.id, class_id: CLASS_AUG, paper_date: d('2027-01-12'), time_text: '11:00 - 1:00', subject: 'MATHEMATICS' },
            { schedule_id: s.id, class_id: CLASS_AUG, paper_date: d('2027-01-13'), time_text: '8:00 – 11:30', subject: 'PHYSICS PRACTICAL' },
            { schedule_id: s.id, class_id: CLASS_AUG, paper_date: d('2027-01-14'), time_text: '8:00 – 11:30', subject: 'PHYSICS THEORY' },
            { schedule_id: s.id, class_id: CLASS_AUG, paper_date: d('2027-01-15'), time_text: '8:00 – 11:30', subject: 'ART / MUSIC' },
            { schedule_id: s.id, class_id: CLASS_APR, paper_date: d('2027-01-11'), time_text: '8:00 – 11:30', subject: 'ENGLISH' },
        ],
    });
    testScheduleId = (await prisma.exam_schedules.create({ data: { academic_year: YEAR, title: 'TEST - ignore', fee_date: new Date('2027-01-01T00:00:00Z') } })).id;
    await prisma.user_tile_grants.create({ data: { user_id: USERS.viewer.id, tile_id: 'school-setup.exams', allow: true, granted_by: USERS.admin.id } });
});

afterAll(async () => {
    await prisma?.$executeRawUnsafe('TRUNCATE TABLE "exam_run_slots", "exam_run_items", "exam_runs", "subject_tree_nodes", "subject_trees" RESTART IDENTITY CASCADE');
    await prisma?.exam_schedules.deleteMany({ where: { id: { in: [scheduleId, testScheduleId] } } });
    await prisma?.user_tile_grants.deleteMany({ where: { tile_id: 'school-setup.exams' } });
    await prisma?.campus_classes.deleteMany({ where: { class_id: CLASS_AUG } });
    await app?.close();
});

describe('SOE import', () => {
    it('previews without writing: matched papers, an undated row, unmatched parts, a class with no subjects', async () => {
        const res = await viewer.get(`/exam-runs/soe-import?year=${YEAR}`).expect(200);
        const data = res.body.data;
        expect(data.schedules.find((s: { id: number }) => s.id === testScheduleId).looks_like_test).toBe(true);
        const aug = data.classes.find((c: { class_id: number }) => c.class_id === CLASS_AUG);
        expect(aug.status).toBe('READY');
        expect(aug.name).toBe('FIRST TERM ASSESSMENTS');
        expect(aug.plan).toBeUndefined();
        expect(aug.papers.find((p: { subject: string }) => p.subject === 'ART / MUSIC').unmatched).toEqual(['ART', 'MUSIC']);
        expect(aug.undated.map((u: { label: string }) => u.label)).toEqual(['PHYSICS']);
        expect(aug.dates.map((x: { label: string; campus: string | null }) => [x.label, x.campus])).toEqual([
            ['ENGLISH › ENGLISH GRAMMAR', null],
            ['ENGLISH › ENGLISH LITERATURE', null],
            ['MATHEMATICS', null],
        ]);
        const apr = data.classes.find((c: { class_id: number }) => c.class_id === CLASS_APR);
        expect(apr.status).toBe('NO_TREE');
        expect(await prisma.exam_runs.count()).toBe(0);
    });

    it('needs the manage action to import', async () => {
        await viewer.post('/exam-runs/soe-import').send({ schedule_ids: [scheduleId] }).expect(403);
    });

    it('imports a Draft run with ticks and dates, no marks', async () => {
        const res = await admin.post('/exam-runs/soe-import').send({ academic_year: YEAR, schedule_ids: [scheduleId] }).expect(201);
        const results = res.body.data.results as { class: string; status: string; run_id?: number }[];
        expect(results.map((r) => r.status).sort()).toEqual(['CREATED', 'SKIPPED']);
        const runId = results.find((r) => r.status === 'CREATED')!.run_id!;
        const v = (await admin.get(`/exam-runs/${runId}`).expect(200)).body.data as { run: { status: string; notes: string }; rows: Row[] };
        expect(v.run.status).toBe('DRAFT');
        expect(v.run.notes).toBe(`Imported from SOE schedule #${scheduleId}.`);
        const r = (k: string) => v.rows.find((x) => x.node_id === node[k])!;
        expect(['ENGLISH', 'ENGLISH GRAMMAR', 'ENGLISH LITERATURE', 'MATHEMATICS', 'PHYSICS'].every((k) => r(k).ticked)).toBe(true);
        expect(r('ENGLISH SPELLING').ticked).toBe(false);
        expect(r('ENGLISH GRAMMAR').own_slot).toEqual(expect.objectContaining({ paper_date: '2027-01-11', start_time: '08:00', end_time: '11:30' }));
        expect(r('MATHEMATICS').own_slot).toEqual(expect.objectContaining({ paper_date: '2027-01-12', start_time: '11:00', end_time: '13:00' }));
        expect(r('PHYSICS').own_slot).toBeNull();
        expect(r('ENGLISH').own_slot).toBeNull();
        expect(v.rows.every((x) => x.max_marks == null)).toBe(true);
        const audit = await prisma.audit_logs.findFirst({ where: { entity_type: 'EXAM_RUN', entity_id: String(runId), action: 'IMPORTED' } });
        expect(audit?.note).toMatch(/1 left undated, 2 paper part\(s\) not matched/);
    });

    it('imports nothing new the second time', async () => {
        const res = await admin.post('/exam-runs/soe-import').send({ academic_year: YEAR, schedule_ids: [scheduleId] }).expect(201);
        expect(res.body.data.results.every((r: { status: string }) => r.status === 'SKIPPED')).toBe(true);
        expect(await prisma.exam_runs.count()).toBe(1);
        const preview = (await admin.get(`/exam-runs/soe-import?year=${YEAR}`).expect(200)).body.data;
        expect(preview.classes.find((c: { class_id: number }) => c.class_id === CLASS_AUG).status).toBe('EXISTS');
    });
});
