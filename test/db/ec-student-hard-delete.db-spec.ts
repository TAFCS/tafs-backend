/**
 * TAFSD-605: permanently deleting a student who has extracurricular data still
 * works. The hard-delete (staff-editing) clears the EC rows itself, children
 * first, because the EC tables link to each other with NO ACTION and the
 * students cascade alone fails on ec_voucher_lines → ec_student_charges.
 *
 * TAFSD-574: an EC deposit is money collected, so it blocks the delete; only
 * unpaid EC billing is removed with the student.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';
import { EC_USERS, seedEcUsers } from './helpers/ec-fixtures';
import { todayPktKey } from '../../src/modules/extracurricular/ec-dates.util';

let app: INestApplication;
let prisma: PrismaService;
let admin: ReturnType<typeof client>;
let manager: ReturnType<typeof client>;

beforeAll(async () => {
    let jwt: JwtService;
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await seedEcUsers(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
    manager = client(app, tokenFor(jwt, EC_USERS.ecManager));
});

afterAll(async () => {
    await app?.close();
});

const issueVoucher = async (cc: number, club: string) => {
    const head = (await manager.post('/ec-fee-heads').send({ name: club, frequency: 'MONTHLY', months: [9, 10] })).body.data.id;
    await manager.post(`/ec-student-charges/student/${cc}/save`).send({
        academic_year: YEAR,
        cells: [
            { fee_head_id: head, target_month: 9, amount: 1000 },
            { fee_head_id: head, target_month: 10, amount: 1000 },
        ],
    });
    const charges = await prisma.ec_student_charges.findMany({ where: { student_id: cc } });
    const v = await manager.post('/ec-vouchers').send({ student_id: cc, charge_ids: charges.map((c) => c.id), issue_date: todayPktKey() });
    expect(v.status).toBe(201);
    return v.body.data.id as number;
};

const hardDelete = (cc: number) => admin.delete(`/staff-editing/students/${cc}/hard-delete`).send({ reason: 'Duplicate record created by mistake' });

it('refuses while the student has an EC deposit, and removes nothing', async () => {
    const voucherId = await issueVoucher(STUDENT.A1, 'Debate Club');
    expect((await manager.post('/ec-deposits').send({ voucher_id: voucherId, amount: 500, allocation: 'AUTO', payment_method: 'cash' })).status).toBe(201);
    const allocations = await prisma.ec_deposit_allocations.count();
    expect(allocations).toBeGreaterThan(0);

    const res = await hardDelete(STUDENT.A1);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/1 extracurricular deposit\b.*Mark them LEFT instead/);

    expect(await prisma.students.findUnique({ where: { cc: STUDENT.A1 } })).not.toBeNull();
    expect(await prisma.ec_deposits.count({ where: { student_id: STUDENT.A1 } })).toBe(1);
    expect(await prisma.ec_deposit_allocations.count()).toBe(allocations);
    expect(await prisma.ec_vouchers.count({ where: { student_id: STUDENT.A1 } })).toBe(1);
    expect(await prisma.ec_student_charges.count({ where: { student_id: STUDENT.A1 } })).toBe(2);
});

it('with no EC payment, removes the student and every EC row, reissue chain included', async () => {
    const voucherId = await issueVoucher(STUDENT.A2, 'Chess Club');
    // A reissue chain: expire it, reissue the rest.
    await prisma.ec_vouchers.update({ where: { id: voucherId }, data: { issue_date: new Date('2020-01-01T00:00:00Z'), expiry_date: new Date('2020-01-15T00:00:00Z') } });
    expect((await manager.post(`/ec-vouchers/${voucherId}/reissue`).send({ issue_date: todayPktKey() })).status).toBe(201);
    expect(await prisma.ec_vouchers.count({ where: { student_id: STUDENT.A2 } })).toBe(2);

    const res = await hardDelete(STUDENT.A2);
    expect(res.status).toBe(200);

    expect(await prisma.students.findUnique({ where: { cc: STUDENT.A2 } })).toBeNull();
    expect(await prisma.ec_student_charges.count({ where: { student_id: STUDENT.A2 } })).toBe(0);
    expect(await prisma.ec_vouchers.count({ where: { student_id: STUDENT.A2 } })).toBe(0);
    expect(await prisma.ec_voucher_lines.count({ where: { ec_vouchers: { student_id: STUDENT.A2 } } })).toBe(0);
    // Student A1's billing is untouched.
    expect(await prisma.ec_vouchers.count({ where: { student_id: STUDENT.A1 } })).toBe(1);
});
