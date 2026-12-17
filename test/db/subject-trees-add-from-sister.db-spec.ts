/**
 * TAFSD-783: a class page lists what another class of its segment and year has
 * that it doesn't (O-III's papers that O-I lacks) and adds the ticked ones to
 * this class only. Matching is the spread edits' (template link, else the same
 * subject/paper path); it only adds, and a second run adds nothing.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_B, CLASS_AUG, CLASS_APR, USERS, YEAR, seedSchool } from './helpers/fixtures';

const SEGMENT = 71;
const OTHER_YEAR = '2029-2030';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;

type Node = {
    id: number;
    parent_id: number | null;
    name: string;
    label: string;
    sor_label: string | null;
    paper_code: string | null;
    weight: number | null;
    grading_kind: string;
    is_compulsory: boolean;
    option_group_id: number | null;
    template_node_id: number | null;
    is_removed: boolean;
    excluded_campus_ids: number[];
    codes: { board: string; code: string }[];
};
type TreeView = { tree: { id: number }; nodes: Node[]; option_groups: { id: number }[] };
type Item = { source_node_id: number; parent_source_node_id: number | null; label: string; parent_label: string | null; codes: string[]; kind: 'subject' | 'part'; removed_here: boolean };
type Missing = { tree_id: number; class: { id: number; description: string } | null; items: Item[] }[];
type Added = TreeView & { added: number; skipped: number };

const subj: Record<string, number> = {};
let tplId: number;
let a: TreeView; // Class VI: lacks what B has
let b: TreeView; // O-Level I: has papers set up directly, like O-III's import

const get = async (id: number): Promise<TreeView> => (await admin.get(`/subject-trees/${id}`).expect(200)).body.data;
const missing = async (id: number): Promise<Missing> => (await admin.get(`/subject-trees/${id}/missing-from-sisters`).expect(200)).body.data;
const find = (t: TreeView, name: string, parentName?: string) => {
    const parent = parentName ? find(t, parentName) : null;
    const hits = t.nodes.filter((n) => n.name === name && (parent ? n.parent_id === parent.id : true));
    if (hits.length !== 1) throw new Error(`${hits.length} nodes named ${name}${parentName ? ` under ${parentName}` : ''}`);
    return hits[0];
};

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
    viewer = client(app, tokenFor(jwt, USERS.viewer));
    await prisma.segments.create({ data: { id: SEGMENT, code: 'SIS_SEG', name: 'SISTER SEGMENT' } });
    await prisma.classes.updateMany({ where: { id: { in: [CLASS_AUG, CLASS_APR] } }, data: { segment_id: SEGMENT } });
    for (const name of ['ENGLISH', 'MATHEMATICS', 'PHYSICS', 'SINDHI', 'HISTORY']) {
        subj[name] = (await admin.post('/subject-trees/catalogue').send({ name, subject_type: 'ACADEMIC' }).expect(201)).body.data.id;
    }

    // Template ENGLISH(10) MATHEMATICS(20) PHYSICS(30); both classes start from it.
    tplId = (await admin.post('/subject-trees').send({ academic_year: YEAR, kind: 'TEMPLATE', segment_id: SEGMENT }).expect(201)).body.data.tree.id;
    for (const s of ['ENGLISH', 'MATHEMATICS', 'PHYSICS']) await admin.post(`/subject-trees/${tplId}/nodes`).send({ subject_id: subj[s] }).expect(201);
    a = (await admin.post('/subject-trees').send({ academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG }).expect(201)).body.data;
    b = (await admin.post('/subject-trees').send({ academic_year: YEAR, kind: 'CLASS', class_id: CLASS_APR }).expect(201)).body.data;
    // SINDHI(40) joins both through the template; A then removes it (kept as removed: it came from the template).
    await admin.post(`/subject-trees/${tplId}/nodes`).send({ subject_id: subj.SINDHI }).expect(201);
    a = await get(a.tree.id);
    a = (await admin.delete(`/subject-trees/nodes/${find(a, 'SINDHI').id}`).expect(200)).body.data;
    expect(find(a, 'SINDHI').is_removed).toBe(true);
    // A drops PHYSICS outright (no history, so deleted): B's PHYSICS is template-linked and missing in A.
    a = (await admin.delete(`/subject-trees/nodes/${find(a, 'PHYSICS').id}?also=`).expect(200)).body.data;
    expect(a.nodes.some((n) => n.name === 'PHYSICS')).toBe(false);

    // B alone: papers under MATHEMATICS, a new HISTORY with a paper, and its own SINDHI settings.
    b = await get(b.tree.id);
    const bMaths = find(b, 'MATHEMATICS').id;
    await admin.post(`/subject-trees/${b.tree.id}/nodes`).send({ parent_id: bMaths, paper_name: 'PAPER I', paper_code: '4024/01', weight: 60, sort_order: 1, also_tree_ids: [] }).expect(201);
    b = (await admin.post(`/subject-trees/${b.tree.id}/groups`).send({ name: 'B only', pick_count: 1 }).expect(201)).body.data;
    await admin
        .post(`/subject-trees/${b.tree.id}/nodes`)
        .send({ parent_id: bMaths, paper_name: 'PAPER II', paper_code: '4024/02', weight: 40, grading_kind: 'GRADES', codes: [{ board: 'Cambridge', code: '4024/02' }], option_group_id: b.option_groups[0].id, sort_order: 2, also_tree_ids: [] })
        .expect(201);
    b = (await admin.post(`/subject-trees/${b.tree.id}/nodes`).send({ subject_id: subj.HISTORY, also_tree_ids: [] }).expect(201)).body.data;
    await admin.post(`/subject-trees/${b.tree.id}/nodes`).send({ parent_id: find(b, 'HISTORY').id, paper_name: 'PAPER I', paper_code: '2147/01', also_tree_ids: [] }).expect(201);
    b = (await admin.patch(`/subject-trees/nodes/${find(b, 'SINDHI').id}`).send({ sor_label: 'Sindhi (B)', is_compulsory: false, excluded_campus_ids: [CAMPUS_B], also_tree_ids: [] }).expect(200)).body.data;
});

afterAll(async () => {
    await prisma?.$executeRawUnsafe('TRUNCATE TABLE "student_subject_choices", "subject_node_codes", "subject_node_campus_exclusions", "subject_tree_nodes", "subject_option_groups", "subject_trees" RESTART IDENTITY CASCADE');
    await prisma?.subjects.deleteMany({ where: { id: { in: Object.values(subj) } } });
    await prisma?.segments.deleteMany({ where: { id: SEGMENT } });
    await app?.close();
});

describe('add what another class has (TAFSD-783)', () => {
    it('lists the other class\'s missing subjects and papers in its order, removed ones marked', async () => {
        const m = await missing(a.tree.id);
        expect(m).toHaveLength(1);
        expect(m[0].tree_id).toBe(b.tree.id);
        expect(m[0].class?.description).toBe('O-Level I');
        expect(m[0].items.map((i) => `${i.parent_label ? `${i.parent_label} → ` : ''}${i.label}`)).toEqual([
            'MATHEMATICS → PAPER I',
            'MATHEMATICS → PAPER II',
            'PHYSICS',
            'Sindhi (B)',
            'HISTORY',
            'HISTORY → PAPER I',
        ]);
        const [p1, p2, physics, sindhi, history, histP1] = m[0].items;
        expect(p1).toMatchObject({ kind: 'part', codes: ['4024/01'], removed_here: false, parent_source_node_id: find(b, 'MATHEMATICS').id });
        expect(p2.codes).toEqual(['4024/02']);
        expect(physics).toMatchObject({ kind: 'subject', removed_here: false });
        expect(sindhi).toMatchObject({ kind: 'subject', removed_here: true });
        expect(history).toMatchObject({ kind: 'subject', removed_here: false });
        expect(histP1).toMatchObject({ kind: 'part', parent_source_node_id: history.source_node_id });
        // B lacks nothing A shows (A's removed SINDHI does not count); a template gets no list.
        expect(await missing(b.tree.id)).toEqual([]);
        expect(await missing(tplId)).toEqual([]);
    });

    it('adds papers under the subject this class already has, with the other class\'s settings but not its option group', async () => {
        const items = (await missing(a.tree.id))[0].items;
        const ids = items.filter((i) => i.parent_label === 'MATHEMATICS').map((i) => i.source_node_id);
        const before = (await get(a.tree.id)).nodes.length;
        const r: Added = (await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: b.tree.id, source_node_ids: ids }).expect(201)).body.data;
        expect(r.added).toBe(2);
        expect(r.skipped).toBe(0);
        expect(r.nodes).toHaveLength(before + 2);
        const p1 = find(r, 'PAPER I', 'MATHEMATICS');
        const p2 = find(r, 'PAPER II', 'MATHEMATICS');
        expect(p1).toMatchObject({ paper_code: '4024/01', weight: 60, template_node_id: null });
        expect(p2).toMatchObject({ paper_code: '4024/02', weight: 40, grading_kind: 'GRADES', option_group_id: null, codes: [{ board: 'Cambridge', code: '4024/02' }] });
        // Only this class: B and the template are unchanged.
        expect((await get(tplId)).nodes.some((n) => n.name === 'PAPER I')).toBe(false);
        const audit = await prisma.audit_logs.findFirst({ where: { entity_type: 'SUBJECT_TREE', entity_id: String(a.tree.id), action: 'NODES_ADDED_FROM_CLASS' }, orderBy: { id: 'desc' } });
        expect(audit?.note).toBe('Added 2 from O-Level I.');
    });

    it('a paper whose subject is missing brings the subject; a template-linked node keeps its link', async () => {
        const items = (await missing(a.tree.id))[0].items;
        const histP1 = items.find((i) => i.parent_label === 'HISTORY')!;
        const physics = items.find((i) => i.label === 'PHYSICS')!;
        const r: Added = (await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: b.tree.id, source_node_ids: [histP1.source_node_id, physics.source_node_id] }).expect(201)).body.data;
        expect(r.added).toBe(3);
        expect(find(r, 'PAPER I', 'HISTORY').paper_code).toBe('2147/01');
        expect(find(r, 'HISTORY').parent_id).toBeNull();
        expect(find(r, 'PHYSICS').template_node_id).toBe(find(await get(tplId), 'PHYSICS').id);
    });

    it('a node removed here earlier comes back once, with the other class\'s settings', async () => {
        const removedId = find(await get(a.tree.id), 'SINDHI').id;
        const sindhi = (await missing(a.tree.id))[0].items.find((i) => i.removed_here)!;
        const r: Added = (await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: b.tree.id, source_node_ids: [sindhi.source_node_id] }).expect(201)).body.data;
        expect(r.added).toBe(1);
        const s = find(r, 'SINDHI');
        expect(s).toMatchObject({ id: removedId, is_removed: false, sor_label: 'Sindhi (B)', is_compulsory: false, excluded_campus_ids: [CAMPUS_B], template_node_id: find(await get(tplId), 'SINDHI').id });
        expect(await missing(a.tree.id)).toEqual([]);
    });

    it('a second run adds nothing', async () => {
        const all = (await get(b.tree.id)).nodes.map((n) => n.id);
        const before = (await get(a.tree.id)).nodes.length;
        const r: Added = (await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: b.tree.id, source_node_ids: all }).expect(201)).body.data;
        expect(r.added).toBe(0);
        expect(r.skipped).toBe(all.length);
        expect(r.nodes).toHaveLength(before);
        expect(await missing(a.tree.id)).toEqual([]);
    });

    it('refuses a class outside the segment and year, a template, this class itself, and users without trees.manage', async () => {
        const other: TreeView = (await admin.post('/subject-trees').send({ academic_year: OTHER_YEAR, kind: 'CLASS', class_id: CLASS_APR, start_from: 'EMPTY' }).expect(201)).body.data;
        await admin.post(`/subject-trees/${other.tree.id}/nodes`).send({ subject_id: subj.ENGLISH }).expect(201);
        const engId = find(await get(other.tree.id), 'ENGLISH').id;
        const before = (await get(a.tree.id)).nodes.length;
        await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: other.tree.id, source_node_ids: [engId] }).expect(400);
        await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: tplId, source_node_ids: [engId] }).expect(400);
        await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: a.tree.id, source_node_ids: [engId] }).expect(400);
        await admin.post(`/subject-trees/${tplId}/add-from-sister`).send({ source_tree_id: b.tree.id, source_node_ids: [engId] }).expect(400);
        await admin.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: b.tree.id, source_node_ids: [] }).expect(400);
        expect((await get(a.tree.id)).nodes).toHaveLength(before);
        await viewer.get(`/subject-trees/${a.tree.id}/missing-from-sisters`).expect(403);
        await viewer.post(`/subject-trees/${a.tree.id}/add-from-sister`).send({ source_tree_id: b.tree.id, source_node_ids: [engId] }).expect(403);
    });
});
