/**
 * TAFSD-573: the Student Directory routes that applied only campus/class scope
 * (or none) now apply every dimension. `sectionClerk` is scoped to campus A
 * and section A; this file adds a section B at campus A, in the same class,
 * with A1's sibling in it, for that user to miss.
 */
import * as ExcelJS from 'exceljs';
import { CAMPUS_A, CLASS_AUG, SECTION, STUDENT, YEAR } from '../helpers/fixtures';
import { FAMILY, HOUSE } from './directory-fixtures';
import { directorySuite } from './suite';

const ctx = directorySuite();

const SECTION_B = 21;
const B_SIBLING = 9005; // campus A, class VI, section B; A1's sibling

beforeEach(async () => {
    await ctx.prisma.sections.create({ data: { id: SECTION_B, description: 'B' } });
    await ctx.prisma.campus_sections.create({
        data: { campus_id: CAMPUS_A, class_id: CLASS_AUG, section_id: SECTION_B, is_active: true },
    });
    await ctx.prisma.students.create({
        data: {
            cc: B_SIBLING,
            full_name: 'Section B Sibling',
            status: 'ENROLLED',
            campus_id: CAMPUS_A,
            class_id: CLASS_AUG,
            section_id: SECTION_B,
            gr_number: '105',
            family_id: FAMILY,
        },
    });
});

describe('student search (GET /students/search-simple)', () => {
    it('finds only students in the caller\'s section', async () => {
        const scoped = await ctx.as.sectionClerk.get('/students/search-simple?q=Section B Sibling');
        expect(scoped.status).toBe(200);
        expect(scoped.body.data).toEqual([]);
        expect((await ctx.as.sectionClerk.get(`/students/search-simple?q=${B_SIBLING}`)).body.data).toEqual([]);

        const own = await ctx.as.sectionClerk.get('/students/search-simple?q=Test Student One');
        expect(own.body.data.map((s: any) => s.cc)).toEqual([STUDENT.A1]);

        // A campus-wide clerk still finds the section B student.
        const campus = await ctx.as.dirClerk.get('/students/search-simple?q=Section B Sibling');
        expect(campus.body.data.map((s: any) => s.cc)).toEqual([B_SIBLING]);
    });
});

describe('readmission (POST /students/:id/return)', () => {
    beforeEach(async () => {
        await ctx.prisma.students.update({ where: { cc: STUDENT.A1 }, data: { status: 'LEFT' } });
    });

    it('refuses to readmit into a section outside the caller\'s scope, and changes nothing', async () => {
        const res = await ctx.as.sectionClerk.post(`/students/${STUDENT.A1}/return`).send({
            mode: 'READMITTED', class_id: CLASS_AUG, section_id: SECTION_B, gr_number: '160', house_id: HOUSE.RED, academic_year: YEAR,
        });
        expect(res.status).toBe(403);
        const a1 = await ctx.prisma.students.findUniqueOrThrow({ where: { cc: STUDENT.A1 } });
        expect([a1.status, a1.section_id]).toEqual(['LEFT', SECTION]);
    });

    it('readmits into the caller\'s own section', async () => {
        const res = await ctx.as.sectionClerk.post(`/students/${STUDENT.A1}/return`).send({
            mode: 'READMITTED', class_id: CLASS_AUG, section_id: SECTION, gr_number: '160', house_id: HOUSE.RED, academic_year: YEAR,
        });
        expect(res.status).toBe(201);
        expect((await ctx.prisma.students.findUniqueOrThrow({ where: { cc: STUDENT.A1 } })).status).toBe('ENROLLED');
    });
});

describe('fee benefit expiry alerts (GET /students/fee-benefit-expiry-alerts)', () => {
    it('lists current students in scope only, and drops benefits that ended long ago', async () => {
        const cats = await ctx.prisma.student_categories.findMany();
        const cat = (code: string) => cats.find((c) => c.code === code)!.id;
        const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);
        await ctx.prisma.student_category_assignments.createMany({
            data: [
                { student_id: STUDENT.A1, category_id: cat('FEE_ENDOWMENT'), until: inDays(5), updated_at: new Date() },
                { student_id: STUDENT.A1, category_id: cat('COMPLEMENTARY'), until: inDays(-90), updated_at: new Date() },
                { student_id: B_SIBLING, category_id: cat('FEE_ENDOWMENT'), until: inDays(5), updated_at: new Date() },
                { student_id: STUDENT.A2, category_id: cat('FEE_ENDOWMENT'), until: inDays(5), updated_at: new Date() },
            ],
        });
        await ctx.prisma.students.update({ where: { cc: STUDENT.A2 }, data: { status: 'LEFT' } });

        const pairs = (res: any) => res.body.data.map((a: any) => [a.student_id, a.benefit_type]).sort();
        expect(pairs(await ctx.as.admin.get('/students/fee-benefit-expiry-alerts'))).toEqual(
            [[STUDENT.A1, 'FEE_ENDOWMENT'], [B_SIBLING, 'FEE_ENDOWMENT']].sort(),
        );
        expect(pairs(await ctx.as.sectionClerk.get('/students/fee-benefit-expiry-alerts'))).toEqual([[STUDENT.A1, 'FEE_ENDOWMENT']]);
    });
});

describe('strength drill-down and category exports', () => {
    it('counts a sibling outside the caller\'s scope but shows none of its details', async () => {
        const res = await ctx.as.sectionClerk.get(`/student-reports/strength/students?row=c:${CAMPUS_A}|k:${CLASS_AUG}`);
        expect(res.status).toBe(200);
        const a1 = res.body.data.items.find((s: any) => s.cc === STUDENT.A1);
        expect(res.body.data.items.map((s: any) => s.cc)).not.toContain(B_SIBLING);
        expect(a1.siblings).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ cc: STUDENT.A2, in_scope: true }),
                { cc: null, in_scope: false, full_name: null, status: 'ENROLLED', class_name: null, section: null, campus: 'Test Campus A', gr_number: null, class_id: null, benefits: [] },
            ]),
        );
        expect(JSON.stringify(res.body)).not.toContain('Section B Sibling');

        const xlsx = await ctx.as.sectionClerk.get('/student-reports/categories/export?part=list&split=siblings').buffer(true).parse(binary);
        expect(xlsx.status).toBe(200);
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(xlsx.body);
        const cells: string[] = [];
        book.eachSheet((ws) => ws.eachRow((r) => (r.values as unknown[]).forEach((v) => cells.push(String(v ?? '')))));
        expect(cells.join(' | ')).toContain('SIBLING OUTSIDE YOUR ACCESS');
        expect(cells.join(' | ')).not.toMatch(/SECTION B SIBLING/i);
    });
});

describe('movement report (GET /student-reports/movement/students)', () => {
    it('places each withdrawal by the section it was made from, not where the student is now', async () => {
        await ctx.prisma.student_progression_periods.createMany({
            data: [
                // Left from section B, now back in section A: not the section clerk's.
                { student_cc: STUDENT.A1, campus_id: CAMPUS_A, class_id: CLASS_AUG, section_id: SECTION_B, change_type: 'LEFT', valid_from: new Date('2026-10-05T05:00:00Z') },
                // Left from section A, now in section B: the section clerk's.
                { student_cc: B_SIBLING, campus_id: CAMPUS_A, class_id: CLASS_AUG, section_id: SECTION, change_type: 'LEFT', valid_from: new Date('2026-10-06T05:00:00Z') },
            ],
        });
        const range = 'from=2026-08-01&to=2026-10-31&period=month&measure=withdrawals';
        const ccs = async (who: 'admin' | 'sectionClerk') =>
            (await ctx.as[who].get(`/student-reports/movement/students?${range}`)).body.data.items.map((e: any) => e.cc).sort();
        expect(await ccs('admin')).toEqual([STUDENT.A1, B_SIBLING].sort());
        expect(await ccs('sectionClerk')).toEqual([B_SIBLING]);
    });
});

describe('activity timeline (GET /audit-logs?student_id=)', () => {
    it('leaves out a detail row about a student outside the caller\'s scope', async () => {
        const parent = await ctx.prisma.audit_logs.create({
            data: { entity_type: 'STUDENT', entity_id: String(STUDENT.A1), action: 'UPDATED', field: 'bulk_move', changed_by: 'x', student_id: STUDENT.A1, note: 'moved two students' },
        });
        await ctx.prisma.audit_logs.createMany({
            data: [
                { entity_type: 'STUDENT', entity_id: String(B_SIBLING), action: 'UPDATED', field: 'section_id', changed_by: 'x', student_id: B_SIBLING, parent_id: parent.id, note: 'B sibling moved' },
                { entity_type: 'STUDENT', entity_id: String(STUDENT.A1), action: 'UPDATED', field: 'detail', changed_by: 'x', student_id: null, parent_id: parent.id, note: 'a detail of the action' },
            ],
        });
        const notes = async (who: 'admin' | 'sectionClerk') => {
            const res = await ctx.as[who].get(`/audit-logs?student_id=${STUDENT.A1}`);
            expect(res.status).toBe(200);
            return res.body.data.data.find((r: any) => r.id === parent.id).children.map((c: any) => c.note).sort();
        };
        expect(await notes('admin')).toEqual(['B sibling moved', 'a detail of the action']);
        expect(await notes('sectionClerk')).toEqual(['a detail of the action']);
    });
});

function binary(res: any, cb: (err: Error | null, body: Buffer) => void) {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
}
