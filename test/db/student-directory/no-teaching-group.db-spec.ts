/**
 * TAFSD-692: the directory's "No teaching group" Data Audit
 * (GET /students?audit_type=no_teaching_group, and the Excel export).
 *
 * An AS / A2 student with no teaching group gets no papers on their statement of
 * entry, so the audit lists A Level students with no enrolment this session in a
 * teaching group that is still active. Students in any other class never match,
 * and a campus-scoped user still sees only their campus.
 */
import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { currentAcademicYear } from '../../../src/common/utils/academic-labels';
import { CAMPUS_A, CLASS_AUG, STUDENT } from '../helpers/fixtures';
import { directorySuite } from './suite';

const ctx = directorySuite();

const binary = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
};
const ccsOf = (items: any[]) => items.map((i) => i.cc).sort();

// Class VI (Aug-Jul) plays an A Level class here; O-Level I (CLASS_APR) stays Cambridge.
const THIS_YEAR = currentAcademicYear({ termStartMonth: 8 });
const LAST_YEAR = `${Number(THIS_YEAR.slice(0, 4)) - 1}-${THIS_YEAR.slice(0, 4)}`;
let groupId: number;

beforeEach(async () => {
    await ctx.prisma.classes.update({ where: { id: CLASS_AUG }, data: { academic_system: 'A-Level' } });
    await ctx.prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "student_subject_enrollments", "teaching_groups", "subjects", "employee_profiles" RESTART IDENTITY CASCADE',
    );
    const teacher = await ctx.prisma.employee_profiles.create({
        data: {
            employee_code: 'T692',
            full_name: 'Teacher 692',
            campus_id: CAMPUS_A,
            monthly_pay: new Prisma.Decimal(1),
            join_date: new Date('2024-01-01'),
        },
    });
    const econ = await ctx.prisma.subjects.create({ data: { code: '9708', name: 'ECONOMICS', academic_system: 'A-Level' } });
    const group = (academic_year: string) =>
        ctx.prisma.teaching_groups.create({
            data: { campus_id: CAMPUS_A, class_id: CLASS_AUG, subject_id: econ.id, employee_id: teacher.id, academic_year },
        });
    const current = await group(THIS_YEAR);
    const old = await group(LAST_YEAR);
    groupId = current.id;
    // A1 has a group this year; A2 only last year's; B1 (campus B) none; A_APR none, but isn't A Level.
    await ctx.prisma.student_subject_enrollments.createMany({
        data: [
            { student_id: STUDENT.A1, teaching_group_id: current.id, academic_year: THIS_YEAR },
            { student_id: STUDENT.A2, teaching_group_id: old.id, academic_year: LAST_YEAR },
        ],
    });
});

describe('No teaching group audit (GET /students?audit_type=no_teaching_group)', () => {
    it('lists A Level students with no teaching group this session, and no one from other classes', async () => {
        const res = await ctx.as.admin.get('/students?audit_type=no_teaching_group&limit=50');
        expect(res.status).toBe(200);
        expect(ccsOf(res.body.data.items)).toEqual([STUDENT.A2, STUDENT.B1].sort());
        expect(res.body.data.pagination).toMatchObject({ total: 2 });
    });

    it("counts an enrolment in a deactivated group as no group", async () => {
        await ctx.prisma.teaching_groups.update({ where: { id: groupId }, data: { is_active: false } });
        const res = await ctx.as.admin.get('/students?audit_type=no_teaching_group&limit=50');
        expect(ccsOf(res.body.data.items)).toEqual([STUDENT.A1, STUDENT.A2, STUDENT.B1].sort());
    });

    it('matches nobody when no class is A Level', async () => {
        await ctx.prisma.classes.update({ where: { id: CLASS_AUG }, data: { academic_system: 'MATRIC' } });
        const res = await ctx.as.admin.get('/students?audit_type=no_teaching_group&limit=50');
        expect(res.status).toBe(200);
        expect(res.body.data.items).toEqual([]);
    });

    it("keeps a campus-scoped user to their own campus", async () => {
        const res = await ctx.as.dirClerk.get('/students?audit_type=no_teaching_group&limit=50');
        expect(res.status).toBe(200);
        expect(ccsOf(res.body.data.items)).toEqual([STUDENT.A2]);
    });

    it('combines with the other filters', async () => {
        const res = await ctx.as.admin.get(`/students?audit_type=no_teaching_group&campus_id=${CAMPUS_A}&limit=50`);
        expect(ccsOf(res.body.data.items)).toEqual([STUDENT.A2]);
    });

    it('is honoured by the Excel export', async () => {
        const res = await ctx.as.admin.get('/students/export?audit_type=no_teaching_group').buffer(true).parse(binary);
        expect(res.status).toBe(200);
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(res.body);
        expect(book.getWorksheet('Students')!.rowCount).toBe(1 + 2); // header + A2, B1
    });
});
