/**
 * TAFSD-669: the parent app's `/app/student/:cc/*` routes only answer for a
 * student in the caller's own family. Before this, any parent login could read
 * any student's fee ledger or attendance by changing the CC in the URL.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { STUDENT, USERS, seedSchool } from './helpers/fixtures';

const FAMILY = 711;
const OTHER_FAMILY = 712;
const NO_SUCH_CC = 999_999;
const MONTH = '2026-11';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let parent: ReturnType<typeof client>;
let staff: ReturnType<typeof client>;

const parentToken = (familyId: number) => jwt.sign({ sub: familyId, familyId, userType: 'PARENT' });

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);

    await prisma.families.createMany({
        data: [
            { id: FAMILY, household_name: 'Family of One', password_hash: 'x' },
            { id: OTHER_FAMILY, household_name: 'Family of Two', password_hash: 'x' },
        ],
    });
    // A1 is this family's child; A2 belongs to another family.
    await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { family_id: FAMILY } });
    await prisma.students.update({ where: { cc: STUDENT.A2 }, data: { family_id: OTHER_FAMILY } });

    parent = client(app, parentToken(FAMILY));
    staff = client(app, tokenFor(jwt, USERS.admin));
});

afterAll(async () => {
    await app?.close();
});

const ledger = (cc: number) => `/app/student/${cc}/ledger`;
const attendance = (cc: number) => `/app/student/${cc}/attendance-history?month=${MONTH}`;

describe('parent app student routes', () => {
    it("answer for the family's own child", async () => {
        const own = await parent.get(ledger(STUDENT.A1));
        expect(own.status).toBe(200);
        expect(JSON.stringify(own.body)).toContain(String(STUDENT.A1));

        expect((await parent.get(attendance(STUDENT.A1))).status).toBe(200);
    });

    it("refuse another family's child", async () => {
        const res = await parent.get(ledger(STUDENT.A2));
        expect(res.status).toBe(403);
        // Nothing about the other student leaks into the refusal.
        expect(JSON.stringify(res.body)).not.toContain('Test Student Two');

        expect((await parent.get(attendance(STUDENT.A2))).status).toBe(403);
    });

    it('refuse a CC that does not exist with the same 403', async () => {
        expect((await parent.get(ledger(NO_SUCH_CC))).status).toBe(403);
        expect((await parent.get(attendance(NO_SUCH_CC))).status).toBe(403);
    });

    it('refuse a student the family no longer has', async () => {
        await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { deleted_at: new Date() } });
        try {
            expect((await parent.get(ledger(STUDENT.A1))).status).toBe(403);
        } finally {
            await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { deleted_at: null } });
        }
    });

    it('do not take a staff token', async () => {
        expect((await staff.get(ledger(STUDENT.A1))).status).toBe(401);
    });
});
