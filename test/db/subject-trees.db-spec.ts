/**
 * TAFSD-736: subjects base layer over HTTP. One segment holds both seeded
 * classes; its template is built, a class inherits it, then the class overrides,
 * removes and adds while the template keeps changing. Students take electives
 * with dates.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_B, CLASS_AUG, CLASS_APR, STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';

const SEGMENT = 70;
const NEXT_YEAR = '2027-2028';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;

type Node = { id: number; parent_id: number | null; name: string; label: string; sor_label: string | null; template_node_id: number | null; overridden_fields: string[]; is_removed: boolean; is_compulsory: boolean; excluded_campus_ids: number[]; codes: { board: string; code: string }[]; weight: number | null };
type TreeView = { tree: { id: number }; nodes: Node[]; warnings: { code: string }[] };

const subj: Record<string, number> = {};

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
    viewer = client(app, tokenFor(jwt, USERS.viewer));
    await prisma.segments.create({ data: { id: SEGMENT, code: 'TEST_SEG', name: 'TEST SEGMENT' } });
    await prisma.classes.updateMany({ where: { id: { in: [CLASS_AUG, CLASS_APR] } }, data: { segment_id: SEGMENT } });
    for (const [name, type] of [['ENGLISH', 'ACADEMIC'], ['HISTORY', 'ACADEMIC'], ['PAKISTAN STUDIES', 'ACADEMIC'], ['PHYSICS', 'ACADEMIC'], ['SINDHI', 'ACADEMIC'], ['SPORTS', 'ACTIVITY']] as const) {
        const res = await admin.post('/subject-trees/catalogue').send({ name, subject_type: type }).expect(201);
        subj[name] = res.body.data.id;
    }
});

afterAll(async () => {
    await prisma?.$executeRawUnsafe('TRUNCATE TABLE "student_subject_choices", "subject_node_codes", "subject_node_campus_exclusions", "subject_tree_nodes", "subject_option_groups", "subject_trees" RESTART IDENTITY CASCADE');
    await prisma?.subjects.deleteMany({ where: { id: { in: Object.values(subj) } } });
    await prisma?.segments.deleteMany({ where: { id: SEGMENT } });
    await app?.close();
});

const byName = (t: TreeView, name: string) => {
    const n = t.nodes.find((x) => x.name === name);
    if (!n) throw new Error(`no node ${name}`);
    return n;
};

describe('subject trees', () => {
    let template: TreeView;
    let classTree: TreeView;

    it('builds a template with any depth, codes and a rolled-up paper split', async () => {
        const tpl = await admin.post('/subject-trees').send({ academic_year: YEAR, kind: 'TEMPLATE', segment_id: SEGMENT }).expect(201);
        const id = tpl.body.data.tree.id;
        let t: TreeView = (await admin.post(`/subject-trees/${id}/nodes`).send({ subject_id: subj.ENGLISH, codes: [{ board: 'Cambridge', code: '1123' }] }).expect(201)).body.data;
        const english = byName(t, 'ENGLISH');
        t = (await admin.post(`/subject-trees/${id}/nodes`).send({ parent_id: english.id, paper_name: 'Paper 1', weight: 60 }).expect(201)).body.data;
        const paper1 = byName(t, 'Paper 1');
        // Any depth: a part under a paper.
        t = (await admin.post(`/subject-trees/${id}/nodes`).send({ parent_id: paper1.id, paper_name: 'Grammar' }).expect(201)).body.data;
        t = (await admin.post(`/subject-trees/${id}/nodes`).send({ subject_id: subj['PAKISTAN STUDIES'], children_on_sor: 'ROLLED_UP' }).expect(201)).body.data;
        t = (await admin.post(`/subject-trees/${id}/nodes`).send({ parent_id: byName(t, 'PAKISTAN STUDIES').id, subject_id: subj.HISTORY, paper_code: '2059/01', weight: 50 }).expect(201)).body.data;
        t = (await admin.post(`/subject-trees/${id}/nodes`).send({ subject_id: subj.PHYSICS, is_compulsory: false }).expect(201)).body.data;
        t = (await admin.post(`/subject-trees/${id}/nodes`).send({ subject_id: subj.SINDHI, is_compulsory: false }).expect(201)).body.data;
        t = (await admin.post(`/subject-trees/${id}/nodes`).send({ subject_id: subj.SPORTS, grading_kind: 'REMARKS', counts_toward_total: false }).expect(201)).body.data;
        template = t;
        expect(t.nodes).toHaveLength(8);
        expect(byName(t, 'Grammar').parent_id).toBe(paper1.id);
        // English's one weighted child: 60% does not add up.
        expect(t.warnings.map((w) => w.code)).toContain('WEIGHTS');
    });

    it('refuses a node that is neither a subject nor a named paper, and a cycle', async () => {
        await admin.post(`/subject-trees/${template.tree.id}/nodes`).send({ paper_name: '  ' }).expect(400);
        const english = byName(template, 'ENGLISH');
        await admin.patch(`/subject-trees/nodes/${english.id}`).send({ parent_id: byName(template, 'Grammar').id }).expect(400);
    });

    it('a class tree starts as a linked copy of its template', async () => {
        const res = await admin.post('/subject-trees').send({ academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG }).expect(201);
        classTree = res.body.data;
        expect(classTree.nodes).toHaveLength(template.nodes.length);
        for (const n of classTree.nodes) expect(template.nodes.map((t) => t.id)).toContain(n.template_node_id);
        const grammar = byName(classTree, 'Grammar');
        expect(byName(classTree, 'Paper 1').id).toBe(grammar.parent_id);
        expect(byName(classTree, 'ENGLISH').codes).toEqual([{ board: 'Cambridge', code: '1123' }]);
        // One tree per class per year.
        await admin.post('/subject-trees').send({ academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG }).expect(409);
    });

    it('template edits reach the class unless the class overrode that setting; reset goes back', async () => {
        const tplEnglish = byName(template, 'ENGLISH');
        await admin.patch(`/subject-trees/nodes/${tplEnglish.id}`).send({ sor_label: 'English Language' }).expect(200);
        let c: TreeView = (await admin.get(`/subject-trees/${classTree.tree.id}`).expect(200)).body.data;
        expect(byName(c, 'ENGLISH').sor_label).toBe('English Language');

        const clsEnglish = byName(c, 'ENGLISH');
        c = (await admin.patch(`/subject-trees/nodes/${clsEnglish.id}`).send({ sor_label: 'Eng.', codes: [{ board: 'Cambridge', code: '1123' }] }).expect(200)).body.data;
        // Sending an unchanged value does not mark it overridden.
        expect(byName(c, 'ENGLISH').overridden_fields).toEqual(['sor_label']);

        await admin.patch(`/subject-trees/nodes/${tplEnglish.id}`).send({ sor_label: 'ENGLISH (1123)', codes: [{ board: 'Cambridge', code: '1123' }, { board: 'Local', code: 'H' }] }).expect(200);
        c = (await admin.get(`/subject-trees/${classTree.tree.id}`).expect(200)).body.data;
        expect(byName(c, 'ENGLISH').sor_label).toBe('Eng.');
        expect(byName(c, 'ENGLISH').codes).toHaveLength(2);

        c = (await admin.post(`/subject-trees/nodes/${clsEnglish.id}/reset/sor_label`).expect(201)).body.data;
        expect(byName(c, 'ENGLISH').sor_label).toBe('ENGLISH (1123)');
        expect(byName(c, 'ENGLISH').overridden_fields).toEqual([]);
        classTree = c;
    });

    it('a node added to the template joins the class under the linked parent', async () => {
        const tplEnglish = byName(template, 'ENGLISH');
        template = (await admin.post(`/subject-trees/${template.tree.id}/nodes`).send({ parent_id: tplEnglish.id, paper_name: 'Paper 2', weight: 40 }).expect(201)).body.data;
        // English's papers now add up (60 + 40); Pakistan Studies has only History at 50.
        expect(template.warnings.map((w) => (w as { node_id?: number }).node_id)).toEqual([byName(template, 'PAKISTAN STUDIES').id]);
        classTree = (await admin.get(`/subject-trees/${classTree.tree.id}`).expect(200)).body.data;
        expect(byName(classTree, 'Paper 2').parent_id).toBe(byName(classTree, 'ENGLISH').id);
    });

    it('a class removes a template node; template edits do not bring it back; restore does', async () => {
        const sindhi = byName(classTree, 'SINDHI');
        classTree = (await admin.delete(`/subject-trees/nodes/${sindhi.id}`).expect(200)).body.data;
        expect(byName(classTree, 'SINDHI').is_removed).toBe(true);
        await admin.patch(`/subject-trees/nodes/${byName(template, 'SINDHI').id}`).send({ short_code: 's' }).expect(200);
        classTree = (await admin.get(`/subject-trees/${classTree.tree.id}`).expect(200)).body.data;
        expect(byName(classTree, 'SINDHI').is_removed).toBe(true);
        classTree = (await admin.post(`/subject-trees/nodes/${sindhi.id}/restore`).expect(201)).body.data;
        expect(byName(classTree, 'SINDHI').is_removed).toBe(false);
    });

    it('a campus switches a subject off', async () => {
        const physics = byName(classTree, 'PHYSICS');
        classTree = (await admin.patch(`/subject-trees/nodes/${physics.id}`).send({ excluded_campus_ids: [CAMPUS_B] }).expect(200)).body.data;
        expect(byName(classTree, 'PHYSICS').excluded_campus_ids).toEqual([CAMPUS_B]);
        const el = (await admin.get(`/subject-trees/${classTree.tree.id}/electives`).expect(200)).body.data;
        const b1 = el.students.find((s: { cc: number }) => s.cc === STUDENT.B1);
        const a1 = el.students.find((s: { cc: number }) => s.cc === STUDENT.A1);
        expect(b1.offered_elective_ids).not.toContain(physics.id);
        expect(a1.offered_elective_ids).toContain(physics.id);
        // Filters: several campuses, and a search by name, G.R. or CC.
        const onlyB = (await admin.get(`/subject-trees/${classTree.tree.id}/electives?campus_ids=${CAMPUS_B}`).expect(200)).body.data;
        expect(onlyB.students.map((s: { cc: number }) => s.cc)).toEqual([STUDENT.B1]);
        const found = (await admin.get(`/subject-trees/${classTree.tree.id}/electives?q=GR-${STUDENT.A1}`).expect(200)).body.data;
        expect(found.students.map((s: { cc: number }) => s.cc)).toEqual([STUDENT.A1]);
    });

    it('electives are dated: a switch keeps the history', async () => {
        const physics = byName(classTree, 'PHYSICS');
        const sindhi = byName(classTree, 'SINDHI');
        // Compulsory subjects need no choice.
        await admin.post('/subject-trees/choices').send({ student_id: STUDENT.A1, node_id: byName(classTree, 'ENGLISH').id, starts_on: '2026-08-01' }).expect(400);
        const c1 = (await admin.post('/subject-trees/choices').send({ student_id: STUDENT.A1, node_id: physics.id, starts_on: '2026-08-01' }).expect(201)).body.data;
        await admin.post('/subject-trees/choices').send({ student_id: STUDENT.A1, node_id: physics.id, starts_on: '2026-08-02' }).expect(409);
        await admin.post(`/subject-trees/choices/${c1.id}/end`).send({ ends_on: '2026-07-01' }).expect(400);
        await admin.post(`/subject-trees/choices/${c1.id}/end`).send({ ends_on: '2026-10-31' }).expect(201);
        await admin.post('/subject-trees/choices').send({ student_id: STUDENT.A1, node_id: sindhi.id, starts_on: '2026-11-01' }).expect(201);

        const oct = (await admin.get(`/subject-trees/students/${STUDENT.A1}?on=2026-10-15`).expect(200)).body.data;
        const flat = (list: { name: string; children: unknown[] }[]): string[] => list.flatMap((n) => [n.name, ...flat(n.children as never)]);
        expect(flat(oct.subjects)).toEqual(expect.arrayContaining(['ENGLISH', 'Paper 1', 'Grammar', 'PHYSICS', 'SPORTS']));
        expect(flat(oct.subjects)).not.toContain('SINDHI');
        const nov = (await admin.get(`/subject-trees/students/${STUDENT.A1}?on=2026-11-15`).expect(200)).body.data;
        expect(flat(nov.subjects)).toContain('SINDHI');
        expect(flat(nov.subjects)).not.toContain('PHYSICS');
        expect(nov.choices).toHaveLength(2);
    });

    it('option groups and min/max warn, never block', async () => {
        classTree = (await admin.post(`/subject-trees/${classTree.tree.id}/groups`).send({ name: 'Science', pick_count: 1 }).expect(201)).body.data;
        const group = (classTree as unknown as { option_groups: { id: number }[] }).option_groups[0];
        await admin.patch(`/subject-trees/nodes/${byName(classTree, 'PHYSICS').id}`).send({ option_group_id: group.id }).expect(200);
        await admin.patch(`/subject-trees/${classTree.tree.id}`).send({ min_subjects: 6 }).expect(200);
        const el = (await admin.get(`/subject-trees/${classTree.tree.id}/electives?on=2026-11-15`).expect(200)).body.data;
        const a1 = el.students.find((s: { cc: number }) => s.cc === STUDENT.A1);
        expect(a1.warnings.map((w: { code: string }) => w.code).sort()).toEqual(['MIN_SUBJECTS', 'OPTION_GROUP']);
    });

    it('a subject with students on it cannot be deleted from the template', async () => {
        await admin.delete(`/subject-trees/nodes/${byName(template, 'SINDHI').id}`).expect(409);
        await admin.delete(`/subject-trees/${template.tree.id}`).expect(409);
        await admin.delete('/subject-trees/catalogue/' + subj.SINDHI).expect(200);
        const sindhi = await prisma.subjects.findUnique({ where: { id: subj.SINDHI } });
        expect(sindhi?.is_active).toBe(false);
    });

    it('a new year starts as a copy, the class linked to the new template', async () => {
        const res = await admin.post('/subject-trees/copy-year').send({ from_year: YEAR, to_year: NEXT_YEAR }).expect(201);
        expect(res.body.data.created).toBe(2);
        const ov = (await admin.get(`/subject-trees?year=${NEXT_YEAR}`).expect(200)).body.data;
        const seg = ov.segments.find((s: { id: number }) => s.id === SEGMENT);
        const cls = seg.classes.find((c: { id: number }) => c.id === CLASS_AUG);
        expect(cls.tree.template_id).toBe(seg.template.id);
        const next: TreeView = (await admin.get(`/subject-trees/${cls.tree.id}`).expect(200)).body.data;
        const nextTpl: TreeView = (await admin.get(`/subject-trees/${seg.template.id}`).expect(200)).body.data;
        expect(byName(next, 'ENGLISH').template_node_id).toBe(byName(nextTpl, 'ENGLISH').id);
        expect(byName(next, 'PHYSICS').excluded_campus_ids).toEqual([CAMPUS_B]);
        // Last year's choices stay on last year's tree.
        expect(await prisma.student_subject_choices.count({ where: { subject_tree_nodes: { tree_id: cls.tree.id } } })).toBe(0);
    });

    it('needs the Subjects tile', async () => {
        await viewer.get('/subject-trees').expect(403);
        await viewer.get('/subject-trees/catalogue').expect(403);
        const hits = (await admin.get('/subject-trees/catalogue?q=pakis').expect(200)).body.data;
        expect(hits.map((h: { name: string }) => h.name)).toEqual(['PAKISTAN STUDIES']);
    });
});

/**
 * 15 Dec: the page shows no templates. The admin edits one class and ticks the
 * other classes of the segment that get the same change; ticking every class
 * also changes the template, so later classes and next year start from it.
 */
describe('one change, several classes', () => {
    const Y = '2028-2029';
    type Spread = TreeView & { spread: { done: string[]; skipped: string[] } };
    let tplId: number;
    let a: TreeView;
    let b: TreeView;
    const get = async (id: number): Promise<TreeView> => (await admin.get(`/subject-trees/${id}`).expect(200)).body.data;

    beforeAll(async () => {
        tplId = (await admin.post('/subject-trees').send({ academic_year: Y, kind: 'TEMPLATE', segment_id: SEGMENT }).expect(201)).body.data.tree.id;
        await admin.post(`/subject-trees/${tplId}/nodes`).send({ subject_id: subj.ENGLISH }).expect(201);
        await admin.post(`/subject-trees/${tplId}/nodes`).send({ subject_id: subj.PHYSICS }).expect(201);
        a = (await admin.post('/subject-trees').send({ academic_year: Y, kind: 'CLASS', class_id: CLASS_AUG }).expect(201)).body.data;
        b = (await admin.post('/subject-trees').send({ academic_year: Y, kind: 'CLASS', class_id: CLASS_APR }).expect(201)).body.data;
    });

    it('lists the other classes of the segment', async () => {
        const t = (await get(a.tree.id)) as TreeView & { other_classes: { tree_id: number }[] };
        expect(t.other_classes.map((o) => o.tree_id)).toEqual([b.tree.id]);
    });

    it('an edit ticked for every class reaches the other class and the template', async () => {
        const r: Spread = (await admin.patch(`/subject-trees/nodes/${byName(a, 'ENGLISH').id}`).send({ sor_label: 'Eng.', also_tree_ids: [b.tree.id] }).expect(200)).body.data;
        expect(r.spread).toEqual({ done: ['O-Level I'], skipped: [] });
        expect(byName(r, 'ENGLISH').sor_label).toBe('Eng.');
        expect(byName(await get(b.tree.id), 'ENGLISH').sor_label).toBe('Eng.');
        expect(byName(await get(tplId), 'ENGLISH').sor_label).toBe('Eng.');
    });

    it('an edit for this class only leaves the other class and the template alone', async () => {
        await admin.patch(`/subject-trees/nodes/${byName(a, 'ENGLISH').id}`).send({ sor_label: 'English (VI)', also_tree_ids: [] }).expect(200);
        expect(byName(await get(b.tree.id), 'ENGLISH').sor_label).toBe('Eng.');
        expect(byName(await get(tplId), 'ENGLISH').sor_label).toBe('Eng.');
    });

    it('a part added for both lands under each class\'s own English, linked to the template', async () => {
        const r: Spread = (await admin.post(`/subject-trees/${a.tree.id}/nodes`).send({ parent_id: byName(a, 'ENGLISH').id, paper_name: 'Paper 1', also_tree_ids: [b.tree.id] }).expect(201)).body.data;
        expect(r.spread.done).toEqual(['O-Level I']);
        const tpl = await get(tplId);
        const tplPaper = byName(tpl, 'Paper 1');
        expect(tplPaper.parent_id).toBe(byName(tpl, 'ENGLISH').id);
        const bt = await get(b.tree.id);
        expect(byName(bt, 'Paper 1').parent_id).toBe(byName(bt, 'ENGLISH').id);
        expect(byName(bt, 'Paper 1').template_node_id).toBe(tplPaper.id);
        expect(byName(r, 'Paper 1').template_node_id).toBe(tplPaper.id);
    });

    it('a class without the parent is skipped and named', async () => {
        await admin.delete(`/subject-trees/nodes/${byName(b, 'PHYSICS').id}?also=`).expect(200);
        expect((await get(b.tree.id)).nodes.some((n) => n.name === 'PHYSICS')).toBe(false);
        const r: Spread = (await admin.post(`/subject-trees/${a.tree.id}/nodes`).send({ parent_id: byName(a, 'PHYSICS').id, paper_name: 'Practical', also_tree_ids: [b.tree.id] }).expect(201)).body.data;
        expect(r.spread).toEqual({ done: [], skipped: ['O-Level I'] });
        expect((await get(b.tree.id)).nodes.some((n) => n.name === 'Practical')).toBe(false);
    });

    it('adding back a subject the class removed gives one node, not two', async () => {
        const physicsBefore = byName(await get(tplId), 'PHYSICS').id;
        await admin.post(`/subject-trees/${b.tree.id}/nodes`).send({ subject_id: subj.PHYSICS, also_tree_ids: [] }).expect(201);
        const bt = await get(b.tree.id);
        expect(bt.nodes.filter((n) => n.name === 'PHYSICS')).toHaveLength(1);
        expect(byName(bt, 'PHYSICS').is_removed).toBe(false);
        expect(byName(await get(tplId), 'PHYSICS').id).toBe(physicsBefore);
    });

    it('dragging a subject to the top does it in the ticked class too', async () => {
        await admin.post(`/subject-trees/${a.tree.id}/nodes`).send({ subject_id: subj.SINDHI, also_tree_ids: [b.tree.id] }).expect(201);
        const at = await get(a.tree.id);
        const r: Spread = (await admin.post(`/subject-trees/nodes/${byName(at, 'SINDHI').id}/move`).send({ parent_id: null, after_id: null, also_tree_ids: [b.tree.id] }).expect(201)).body.data;
        const top = (t: TreeView) => t.nodes.filter((n) => n.parent_id == null && !n.is_removed).sort((x, y) => (x as unknown as { sort_order: number }).sort_order - (y as unknown as { sort_order: number }).sort_order).map((n) => n.name);
        expect(top(r)[0]).toBe('SINDHI');
        expect(top(await get(b.tree.id))[0]).toBe('SINDHI');
        // Into English, after Paper 1.
        const p1 = byName(r, 'Paper 1');
        const r2: Spread = (await admin.post(`/subject-trees/nodes/${byName(r, 'SINDHI').id}/move`).send({ parent_id: byName(r, 'ENGLISH').id, after_id: p1.id, also_tree_ids: [] }).expect(201)).body.data;
        expect(byName(r2, 'SINDHI').parent_id).toBe(byName(r2, 'ENGLISH').id);
        await admin.post(`/subject-trees/nodes/${byName(r2, 'ENGLISH').id}/move`).send({ parent_id: byName(r2, 'SINDHI').id, after_id: null }).expect(400);
    });

    it('removing from both deletes it in the class and the template', async () => {
        const r: Spread = (await admin.delete(`/subject-trees/nodes/${byName(a, 'ENGLISH').id}?also=${b.tree.id}`).expect(200)).body.data;
        expect(r.nodes.some((n) => n.name === 'ENGLISH' || n.name === 'Paper 1')).toBe(false);
        expect((await get(b.tree.id)).nodes.some((n) => n.name === 'ENGLISH')).toBe(false);
        expect((await get(tplId)).nodes.some((n) => n.name === 'ENGLISH')).toBe(false);
    });
});
