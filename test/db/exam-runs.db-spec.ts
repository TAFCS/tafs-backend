/**
 * TAFSD-762: exam runs over HTTP. Two classes of one segment get subject trees
 * straight from the database; a run is ticked, marked and dated (with a campus
 * date), checked, published, copied to the other class and printed as a
 * timetable. The Subjects screen hides, rather than deletes, a row a run uses.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CAMPUS_B, CLASS_APR, CLASS_AUG, USERS, YEAR, seedSchool } from './helpers/fixtures';

const SEGMENT = 71;

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;
let clerk: ReturnType<typeof client>;

type Row = { node_id: number; name: string; depth: number; ticked: boolean; max_marks: number | null; total: number | null; marks_editable: boolean; effective: { paper_date: string; source: string } | null };
type RunView = { run: { id: number; name: string; status: string }; rows: Row[]; grand_total: number | null; campuses: { id: number }[]; copy_targets: { tree_id: number; has_same_name: boolean }[] };

const tree: Record<'aug' | 'apr', number> = { aug: 0, apr: 0 };
const node: Record<string, number> = {};
const aprNode: Record<string, number> = {};
const subj: Record<string, number> = {};

async function buildTree(classId: number, into: Record<string, number>, withPractical: boolean) {
    const t = await prisma.subject_trees.create({ data: { academic_year: YEAR, kind: 'CLASS', class_id: classId } });
    const add = async (key: string, data: { subject_id?: number; paper_name?: string; parent_id?: number; grading_kind?: 'MARKS' | 'GRADES' }, order: number) => {
        const n = await prisma.subject_tree_nodes.create({ data: { tree_id: t.id, sort_order: order, ...data } });
        into[key] = n.id;
    };
    await add('ENGLISH', { subject_id: subj.ENGLISH }, 1);
    await add('Grammar', { paper_name: 'Grammar', parent_id: into.ENGLISH }, 1);
    await add('Literature', { paper_name: withPractical ? 'Literature' : 'Lit.', parent_id: into.ENGLISH }, 2);
    await add('Spelling', { paper_name: 'Spelling Competition', parent_id: into.ENGLISH, grading_kind: 'GRADES' }, 3);
    await add('MATHS', { subject_id: subj.MATHS }, 2);
    await add('COMPUTER', { subject_id: subj.COMPUTER }, 3);
    if (withPractical) await add('Practical', { paper_name: 'Computer Practical', parent_id: into.COMPUTER }, 1);
    return t.id;
}

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
    viewer = client(app, tokenFor(jwt, USERS.viewer));
    clerk = client(app, tokenFor(jwt, USERS.clerk));
    await prisma.segments.create({ data: { id: SEGMENT, code: 'EXAM_SEG', name: 'EXAM SEGMENT' } });
    await prisma.classes.updateMany({ where: { id: { in: [CLASS_AUG, CLASS_APR] } }, data: { segment_id: SEGMENT } });
    await prisma.campus_classes.createMany({
        data: [
            { campus_id: CAMPUS_A, class_id: CLASS_AUG },
            { campus_id: CAMPUS_B, class_id: CLASS_AUG },
            { campus_id: CAMPUS_A, class_id: CLASS_APR },
        ],
    });
    for (const name of ['ENGLISH', 'MATHS', 'COMPUTER']) {
        subj[name] = (await prisma.subjects.upsert({ where: { name: `EXAMRUN ${name}` }, update: {}, create: { name: `EXAMRUN ${name}` } })).id;
    }
    tree.aug = await buildTree(CLASS_AUG, node, true);
    tree.apr = await buildTree(CLASS_APR, aprNode, false);
    // Viewer holds the Exams tile with its default (view) action only.
    await prisma.user_tile_grants.create({ data: { user_id: USERS.viewer.id, tile_id: 'school-setup.exams', allow: true, granted_by: USERS.admin.id } });
    // A student holiday at campus A.
    await prisma.academic_calendar_days.create({ data: { campus_id: CAMPUS_A, date: new Date('2027-01-13T00:00:00Z'), day_type: 'HOLIDAY', applies_to: 'STUDENT', description: 'Test Holiday' } });
});

afterAll(async () => {
    await prisma?.$executeRawUnsafe('TRUNCATE TABLE "exam_run_slots", "exam_run_items", "exam_runs", "subject_tree_nodes", "subject_trees" RESTART IDENTITY CASCADE');
    await prisma?.academic_calendar_days.deleteMany({ where: { description: 'Test Holiday' } });
    await prisma?.user_tile_grants.deleteMany({ where: { tile_id: 'school-setup.exams' } });
    await prisma?.campus_classes.deleteMany({ where: { class_id: { in: [CLASS_AUG, CLASS_APR] } } });
    await prisma?.subjects.deleteMany({ where: { id: { in: Object.values(subj) } } });
    await prisma?.classes.updateMany({ where: { id: { in: [CLASS_AUG, CLASS_APR] } }, data: { segment_id: null } });
    await prisma?.segments.deleteMany({ where: { id: SEGMENT } });
    await app?.close();
});

const row = (v: RunView, id: number) => {
    const r = v.rows.find((x) => x.node_id === id);
    if (!r) throw new Error(`no row ${id}`);
    return r;
};

describe('exam runs', () => {
    let runId: number;

    it('lists classes with their trees, and refuses people without the tile', async () => {
        const res = await admin.get(`/exam-runs/overview?year=${YEAR}`).expect(200);
        const seg = res.body.data.segments.find((s: { id: number }) => s.id === SEGMENT);
        expect(seg.classes.map((c: { tree: { id: number } | null }) => c.tree?.id)).toEqual([tree.aug, tree.apr]);
        await clerk.get(`/exam-runs/overview`).expect(403);
        await viewer.get(`/exam-runs/overview`).expect(200);
    });

    it('creates a run on a class tree; names are unique per class, case aside', async () => {
        const res = await admin.post('/exam-runs').send({ tree_id: tree.aug, name: '  First   Semester Exams ' }).expect(201);
        const v: RunView = res.body.data;
        runId = v.run.id;
        expect(v.run.name).toBe('First Semester Exams');
        expect(v.run.status).toBe('DRAFT');
        expect(v.rows.every((r) => !r.ticked)).toBe(true);
        expect(v.campuses.map((c) => c.id)).toEqual([CAMPUS_A, CAMPUS_B]);
        await admin.post('/exam-runs').send({ tree_id: tree.aug, name: 'first semester exams' }).expect(409);
        await viewer.post('/exam-runs').send({ tree_id: tree.apr, name: 'X' }).expect(403);
        const listed = (await admin.get(`/exam-runs/trees/${tree.apr}`).expect(200)).body.data;
        expect(listed.suggestions).toEqual([{ name: 'First Semester Exams', class_count: 1 }]);
    });

    it('ticking a subject ticks its parts; marks add up; a parent refuses typed marks', async () => {
        let v: RunView = (await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.ENGLISH, ticked: true }, { node_id: node.MATHS, ticked: true, max_marks: 100 }] }).expect(200)).body.data;
        expect(['ENGLISH', 'Grammar', 'Literature', 'Spelling', 'MATHS'].every((k) => row(v, node[k]).ticked)).toBe(true);
        v = (await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.Grammar, max_marks: 50 }, { node_id: node.Literature, max_marks: 30 }] }).expect(200)).body.data;
        expect(row(v, node.ENGLISH).total).toBe(80);
        expect(v.grand_total).toBe(180);
        const bad = await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.ENGLISH, max_marks: 100 }] }).expect(400);
        expect(bad.body.message).toMatch(/sum of its ticked parts/);
        await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.Spelling, max_marks: 10 }] }).expect(400);
        // A row from another class's tree.
        await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: aprNode.MATHS, ticked: true }] }).expect(400);
        // Ticking a part ticks its subject; the subject's own marks give way to the parts.
        v = (await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.COMPUTER, ticked: true }] }).expect(200)).body.data;
        expect(row(v, node.Practical).ticked).toBe(true);
        v = (await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.Practical, ticked: false }, { node_id: node.COMPUTER, max_marks: 40 }] }).expect(200)).body.data;
        expect(row(v, node.COMPUTER).total).toBe(40);
        v = (await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.Practical, ticked: true, max_marks: 20 }] }).expect(200)).body.data;
        expect(row(v, node.COMPUTER).max_marks).toBeNull();
        expect(row(v, node.COMPUTER).total).toBe(20);
        const stored = await prisma.exam_run_items.findFirst({ where: { run_id: runId, node_id: node.COMPUTER } });
        expect(stored?.max_marks).toBeNull();
    });

    it('dates: parts sit in the subject paper; a campus date overrides; bad times are refused', async () => {
        await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.ENGLISH, slot: { paper_date: '2027-01-11', start_time: '10:00', end_time: '09:00' } }] }).expect(400);
        await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.MATHS, slot: { campus_id: 999, paper_date: '2027-01-12' } }] }).expect(400);
        let v: RunView = (await admin.put(`/exam-runs/${runId}/rows`).send({
            rows: [
                { node_id: node.ENGLISH, slot: { paper_date: '2027-01-11', start_time: '08:00', end_time: '10:00' } },
                { node_id: node.MATHS, slot: { paper_date: '2027-01-12', start_time: '08:00', end_time: '10:00' } },
                { node_id: node.MATHS, slot: { campus_id: CAMPUS_B, paper_date: '2027-01-14', start_time: '08:00', end_time: '10:00' } },
                { node_id: node.Practical, slot: { paper_date: '2027-01-13', start_time: '11:00', end_time: '12:00' } },
            ],
        }).expect(200)).body.data;
        expect(row(v, node.Grammar).effective).toMatchObject({ paper_date: '2027-01-11', source: 'parent' });
        expect(row(v, node.MATHS).effective).toMatchObject({ paper_date: '2027-01-12', source: 'own' });
        v = (await admin.get(`/exam-runs/${runId}?campus_id=${CAMPUS_B}`).expect(200)).body.data;
        expect(row(v, node.MATHS).effective).toMatchObject({ paper_date: '2027-01-14', source: 'campus' });
        await admin.get(`/exam-runs/${runId}?campus_id=999`).expect(400);
    });

    it('check warns (closed day at campus A, COMPUTER marks fine); publish needs the publish action', async () => {
        const check = (await admin.post(`/exam-runs/${runId}/check`).expect(201)).body.data;
        expect(check.blocked).toEqual([]);
        expect(check.warnings.map((w: { code: string }) => w.code)).toEqual(['CLOSED_DAY']);
        expect(check.warnings[0].message).toMatch(/Test Holiday/);
        await viewer.post(`/exam-runs/${runId}/publish`).expect(403);
        const pub = (await admin.post(`/exam-runs/${runId}/publish`).expect(201)).body.data;
        expect(pub.run.status).toBe('PUBLISHED');
        expect(pub.warnings).toHaveLength(1);
        await admin.delete(`/exam-runs/${runId}`).expect(409);
        // Still editable once published.
        await admin.put(`/exam-runs/${runId}/rows`).send({ rows: [{ node_id: node.MATHS, max_marks: 75 }] }).expect(200);
    });

    it('an empty run cannot be published', async () => {
        const empty = (await admin.post('/exam-runs').send({ tree_id: tree.apr, name: 'Empty run' }).expect(201)).body.data;
        const res = await admin.post(`/exam-runs/${empty.run.id}/publish`).expect(400);
        expect(res.body.message).toMatch(/Nothing is ticked/);
        await admin.delete(`/exam-runs/${empty.run.id}`).expect(200);
    });

    it('copies to another class by name path, keeping only that class\'s campuses', async () => {
        const res = (await admin.post(`/exam-runs/${runId}/copy`).send({ tree_ids: [tree.apr] }).expect(201)).body.data;
        const r = res.results[0];
        expect(r.status).toBe('CREATED');
        expect(r.unmatched.sort()).toEqual(['EXAMRUN COMPUTER › Computer Practical', 'EXAMRUN ENGLISH › Literature']);
        const v: RunView = (await admin.get(`/exam-runs/${r.run_id}`).expect(200)).body.data;
        expect(v.run.status).toBe('DRAFT');
        expect(row(v, aprNode.Grammar).max_marks).toBe(50);
        expect(row(v, aprNode.Literature).ticked).toBe(false);
        expect(row(v, aprNode.MATHS).max_marks).toBe(75);
        // COMPUTER matched with no parts ticked: it keeps no marks (they were on the practical).
        expect(row(v, aprNode.COMPUTER).ticked).toBe(true);
        expect(row(v, aprNode.COMPUTER).max_marks).toBeNull();
        const slots = await prisma.exam_run_slots.findMany({ where: { run_id: r.run_id } });
        expect(slots.every((s) => s.campus_id !== CAMPUS_B)).toBe(true);
        // A second copy is skipped.
        const again = (await admin.post(`/exam-runs/${runId}/copy`).send({ tree_ids: [tree.apr] }).expect(201)).body.data;
        expect(again.results[0]).toMatchObject({ status: 'SKIPPED' });
    });

    it('timetable: one block per campus, papers by date', async () => {
        const t = (await viewer.get(`/exam-runs/${runId}/timetable`).expect(200)).body.data;
        expect(t.blocks.map((b: { campus: { id: number } }) => b.campus.id)).toEqual([CAMPUS_A, CAMPUS_B]);
        const b = t.blocks[1].papers.map((p: { label: string; paper_date: string }) => `${p.paper_date} ${p.label}`);
        expect(b).toEqual(['2027-01-11 EXAMRUN ENGLISH', '2027-01-13 EXAMRUN COMPUTER › Computer Practical', '2027-01-14 EXAMRUN MATHS']);
        expect(t.blocks[0].papers[0].includes).toEqual(['Grammar', 'Literature', 'Spelling Competition']);
    });

    it('lists the exams a remove would touch, here and in the ticked classes (TAFSD-769)', async () => {
        type Usage = { runs: { id: number; class: string; name: string; status: string }[] };
        const here: Usage = (await admin.get(`/subject-trees/nodes/${node.Grammar}/exam-usage`).expect(200)).body.data;
        expect(here.runs.map((r) => r.id)).toEqual([runId]);
        expect(here.runs[0]).toMatchObject({ name: 'First Semester Exams', status: 'PUBLISHED' });
        const both: Usage = (await admin.get(`/subject-trees/nodes/${node.Grammar}/exam-usage?also=${tree.apr}`).expect(200)).body.data;
        expect(both.runs).toHaveLength(2);
        const unused: Usage = (await admin.get(`/subject-trees/nodes/${aprNode.Literature}/exam-usage`).expect(200)).body.data;
        expect(unused.runs).toEqual([]);
        const onTree: Usage = (await admin.get(`/subject-trees/${tree.aug}/exam-usage`).expect(200)).body.data;
        expect(onTree.runs.map((r) => r.id)).toEqual([runId]);
        await clerk.get(`/subject-trees/nodes/${node.Grammar}/exam-usage`).expect(403);
    });

    it('removing a subject a run uses hides it in Subjects instead of deleting it; the run keeps it', async () => {
        await admin.delete(`/subject-trees/nodes/${node.Practical}`).expect(200);
        const n = await prisma.subject_tree_nodes.findUnique({ where: { id: node.Practical } });
        expect(n?.is_removed).toBe(true);
        const v: RunView = (await admin.get(`/exam-runs/${runId}`).expect(200)).body.data;
        expect(v.rows.some((r) => r.node_id === node.Practical)).toBe(false);
        expect(await prisma.exam_run_items.count({ where: { run_id: runId, node_id: node.Practical } })).toBe(1);
        // A tree with runs cannot be deleted.
        await admin.delete(`/subject-trees/${tree.aug}`).expect(409);
    });

    it('Counts as weights a subject\'s parts, saves, clears and copies (TAFSD-780)', async () => {
        type CRow = Row & { counts_as: number | null; counts_as_editable: boolean };
        const crow = (v: RunView, id: number) => row(v, id) as CRow;
        const created = (await admin.post('/exam-runs').send({ tree_id: tree.aug, name: 'Counts As Check' }).expect(201)).body.data as RunView;
        const id = created.run.id;
        let v: RunView = (
            await admin
                .put(`/exam-runs/${id}/rows`)
                .send({ rows: [{ node_id: node.ENGLISH, ticked: true }, { node_id: node.MATHS, ticked: true, max_marks: 100 }] })
                .expect(200)
        ).body.data;
        v = (
            await admin
                .put(`/exam-runs/${id}/rows`)
                .send({ rows: [{ node_id: node.Grammar, max_marks: 40, counts_as: 50 }, { node_id: node.Literature, max_marks: 80, counts_as: 50 }] })
                .expect(200)
        ).body.data;
        expect(row(v, node.ENGLISH).total).toBe(100);
        expect(crow(v, node.Grammar)).toMatchObject({ max_marks: 40, counts_as: 50, counts_as_editable: true, total: 40 });
        expect(v.grand_total).toBe(200);

        // Reload: it was stored.
        v = (await admin.get(`/exam-runs/${id}`).expect(200)).body.data;
        expect(crow(v, node.Literature).counts_as).toBe(50);

        // A whole subject has nothing to count towards; a graded row has no marks.
        await admin.put(`/exam-runs/${id}/rows`).send({ rows: [{ node_id: node.MATHS, counts_as: 50 }] }).expect(400);
        await admin.put(`/exam-runs/${id}/rows`).send({ rows: [{ node_id: node.Spelling, counts_as: 5 }] }).expect(400);
        await admin.put(`/exam-runs/${id}/rows`).send({ rows: [{ node_id: node.ENGLISH, counts_as: 100 }] }).expect(400);

        // Copy: Grammar matches in the other class and keeps its Counts as.
        const res = (await admin.post(`/exam-runs/${id}/copy`).send({ tree_ids: [tree.apr] }).expect(201)).body.data;
        const copy: RunView = (await admin.get(`/exam-runs/${res.results[0].run_id}`).expect(200)).body.data;
        expect(crow(copy, aprNode.Grammar)).toMatchObject({ max_marks: 40, counts_as: 50 });
        expect(row(copy, aprNode.ENGLISH).total).toBe(50);

        // Clearing puts the raw sum back.
        v = (await admin.put(`/exam-runs/${id}/rows`).send({ rows: [{ node_id: node.Grammar, counts_as: null }, { node_id: node.Literature, counts_as: null }] }).expect(200)).body.data;
        expect(row(v, node.ENGLISH).total).toBe(120);

        // Unticking a part drops its Counts as with it.
        await admin.put(`/exam-runs/${id}/rows`).send({ rows: [{ node_id: node.Grammar, counts_as: 30 }] }).expect(200);
        await admin.put(`/exam-runs/${id}/rows`).send({ rows: [{ node_id: node.Grammar, ticked: false }] }).expect(200);
        expect(await prisma.exam_run_items.count({ where: { run_id: id, node_id: node.Grammar } })).toBe(0);
    });
});
