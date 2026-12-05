/**
 * TAFSD-672 / TAFSD-665: sub-campuses and the student G.R. series, over HTTP.
 *
 * A sub-campus inherits its campus's address, UAN and G.R. prefix unless it sets its own, and
 * reaches students only through the classes it covers. A G.R. prefix can only be switched on once
 * the students it applies to already hold G.R.s in it (the renumber script does both at once), so
 * no setting change ever strands a student outside their series.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CAMPUS_B, CLASS_APR, CLASS_AUG, STUDENT, USERS, seedSchool } from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let tafsalId: number;

const setPrefix = (gr_prefix: string) => admin.patch('/campuses/bulk').send({ items: [{ id: CAMPUS_A, gr_prefix }] });
const series = (q: string) => admin.get(`/campuses/${CAMPUS_A}/gr-series${q}`);

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));

    // Campus A offers both classes; the April class plays A-Level (TAFSAL's).
    await prisma.classes.update({ where: { id: CLASS_APR }, data: { academic_system: 'A-Level' } });
    for (const class_id of [CLASS_AUG, CLASS_APR]) {
        await prisma.campus_classes.upsert({
            where: { campus_id_class_id: { campus_id: CAMPUS_A, class_id } },
            create: { campus_id: CAMPUS_A, class_id },
            update: { is_active: true },
        });
    }
    // Legacy G.R.s: Test Campus A is a digits-only campus, A-Level is A-.
    await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { gr_number: '101' } });
    await prisma.students.update({ where: { cc: STUDENT.A2 }, data: { gr_number: '102' } });
    await prisma.students.update({ where: { cc: STUDENT.A_APR }, data: { gr_number: 'A-7' } });
    await admin.patch('/campuses/bulk').send({ items: [{ id: CAMPUS_A, address: '1 Campus Road', uan_number: '111-222-333' }] }).expect(200);
});

afterAll(async () => {
    await app?.close();
});

describe('sub-campuses', () => {
    it('inherit the campus address, UAN and series, and cover classes', async () => {
        const res = await admin.post(`/campuses/${CAMPUS_A}/sub-campuses`).send({ code: 'tafsal', name: 'TAFSAL', class_ids: [CLASS_APR] });
        expect(res.status).toBe(201);
        tafsalId = res.body.data.id;
        expect(res.body.data).toMatchObject({
            code: 'TAFSAL',
            address: null,
            uan_number: null,
            gr_prefix: null,
            class_ids: [CLASS_APR],
            effective: { address: '1 Campus Road', uan_number: '111-222-333', gr_prefix: null },
        });

        await admin.post(`/campuses/${CAMPUS_A}/sub-campuses`).send({ code: 'TA-C2', name: 'Campus 2' }).expect(201);
        const list = (await admin.get(`/campuses/${CAMPUS_A}/sub-campuses`)).body.data;
        expect(list.map((s: any) => s.name)).toEqual(['Campus 2', 'TAFSAL']);

        const own = await admin.patch(`/campuses/sub-campuses/${tafsalId}`).send({ uan_number: '111-999-000' });
        expect(own.body.data.effective.uan_number).toBe('111-999-000');
        const back = await admin.patch(`/campuses/sub-campuses/${tafsalId}`).send({ uan_number: '' });
        expect(back.body.data.effective.uan_number).toBe('111-222-333');
    });

    it('give each class to one sub-campus, and only classes the campus offers', async () => {
        const c2 = (await admin.get(`/campuses/${CAMPUS_A}/sub-campuses`)).body.data.find((s: any) => s.name === 'Campus 2');
        const taken = await admin.patch(`/campuses/sub-campuses/${c2.id}`).send({ class_ids: [CLASS_APR] });
        expect(taken.status).toBe(400);
        expect(taken.body.message).toMatch(/TAFSAL/);

        await prisma.campus_classes.deleteMany({ where: { campus_id: CAMPUS_B, class_id: CLASS_APR } });
        const elsewhere = await admin.post(`/campuses/${CAMPUS_B}/sub-campuses`).send({ code: 'TB-X', name: 'X', class_ids: [CLASS_APR] });
        expect(elsewhere.status).toBe(400);

        expect((await admin.post(`/campuses/${CAMPUS_A}/sub-campuses`).send({ code: 'TAFSAL', name: 'Again' })).status).toBe(400);
    });
});

describe('the G.R. series', () => {
    it('stays legacy until a prefix is configured', async () => {
        expect((await series(`?class_id=${CLASS_AUG}`)).body.data).toMatchObject({ mode: 'LEGACY', prefix: '', next_gr: '103' });
        expect((await series(`?class_id=${CLASS_APR}`)).body.data).toMatchObject({
            mode: 'LEGACY',
            prefix: 'A-',
            sub_campus: { id: tafsalId, name: 'TAFSAL' },
            next_gr: 'A-8',
        });
    });

    it('refuses a prefix that would strand students, or a malformed one', async () => {
        const strand = await setPrefix('K-1-');
        expect(strand.status).toBe(400);
        expect(strand.body.message).toMatch(/3 students .*Renumber/);
        expect((await prisma.campuses.findUnique({ where: { id: CAMPUS_A } }))!.gr_prefix).toBeNull();

        expect((await admin.patch(`/campuses/sub-campuses/${tafsalId}`).send({ gr_prefix: 'K-2-' })).status).toBe(400);
        expect((await setPrefix('K1')).status).toBe(400);
    });

    it('switches over once the students hold G.R.s in it, and numbers new admissions from there', async () => {
        // What the TAFSD-665 script does: renumber, keeping the old G.R.
        for (const [cc, old, gr] of [[STUDENT.A1, '101', 'K-1-101'], [STUDENT.A2, '102', 'K-1-102'], [STUDENT.A_APR, 'A-7', 'K-2-7']] as const) {
            await prisma.students.update({ where: { cc }, data: { gr_number: gr, old_gr_number: old } });
        }
        expect((await admin.patch(`/campuses/sub-campuses/${tafsalId}`).send({ gr_prefix: 'k-2-' })).body.data.gr_prefix).toBe('K-2-');
        expect((await setPrefix('K-1-')).status).toBe(200);

        expect((await series(`?class_id=${CLASS_AUG}`)).body.data).toMatchObject({ mode: 'CONFIGURED', source: 'CAMPUS', prefix: 'K-1-', next_gr: 'K-1-103' });
        expect((await series(`?class_id=${CLASS_APR}`)).body.data).toMatchObject({ source: 'SUB_CAMPUS', prefix: 'K-2-', next_gr: 'K-2-8' });
        // No class yet, A-Level admission: the sub-campus covering A-Level classes.
        expect((await series('?academic_system=A-Level')).body.data.prefix).toBe('K-2-');

        const campus = (await admin.get(`/campuses/${CAMPUS_A}`)).body.data;
        expect(campus).toMatchObject({ gr_prefix: 'K-1-', legacy_gr_prefix: '' });
    });

    it('refuses removing a sub-campus whose students would fall outside the campus series', async () => {
        expect((await admin.delete(`/campuses/sub-campuses/${tafsalId}`)).status).toBe(400);
        expect(await prisma.sub_campuses.count({ where: { id: tafsalId } })).toBe(1);
    });

    it('still finds a student by the G.R. they had before', async () => {
        const hits = (await admin.get('/students/search-simple?q=A-7')).body.data;
        expect(hits.map((h: any) => h.cc)).toContain(STUDENT.A_APR);
        expect(hits.find((h: any) => h.cc === STUDENT.A_APR).matched_on).toBe('Old G.R. A-7');
    });

    it('enrolls into the series: digits get the prefix, a taken or too-low G.R. is refused', async () => {
        const house = await prisma.houses.create({ data: { house_name: 'Red' } });
        const soft = async (cc: number, class_id: number) =>
            prisma.students.create({ data: { cc, full_name: `Applicant ${cc}`, status: 'SOFT_ADMISSION', campus_id: CAMPUS_A, class_id } });
        await soft(9501, CLASS_AUG);
        await soft(9502, CLASS_APR);

        const ok = await admin.post('/enrollments/9501/enroll').send({ gr_number: '6600', house_id: house.id });
        expect(ok.status).toBe(201);
        expect((await prisma.students.findUnique({ where: { cc: 9501 } }))!.gr_number).toBe('K-1-6600');

        const taken = await admin.post('/enrollments/9502/enroll').send({ gr_number: 'K-2-7', house_id: house.id });
        expect(taken.status).toBe(400);
        expect(taken.body.message).toMatch(/already assigned/);
        const low = await admin.post('/enrollments/9502/enroll').send({ gr_number: 'K-2-3', house_id: house.id });
        expect(low.status).toBe(400);
        expect(low.body.message).toMatch(/lowest/);
        const wrong = await admin.post('/enrollments/9502/enroll').send({ gr_number: 'K-1-6601', house_id: house.id });
        expect(wrong.status).toBe(400);
        expect(wrong.body.message).toMatch(/K-2-.*TAFSAL/);
        expect((await admin.post('/enrollments/9502/enroll').send({ gr_number: '8', house_id: house.id })).status).toBe(201);
        expect((await prisma.students.findUnique({ where: { cc: 9502 } }))!.gr_number).toBe('K-2-8');
    });
});
