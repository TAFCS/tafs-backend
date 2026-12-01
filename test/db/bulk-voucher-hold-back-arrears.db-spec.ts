/**
 * TAFSD-547: a bulk voucher job can hold back students who owe arrears, report
 * them, and a follow-up job issues them later. End to end over HTTP against the
 * throwaway database: the real job pipeline runs and calls the real
 * VouchersService.create() for every voucher it issues.
 *
 * School: A1 and A2 (campus A) and B1 (campus B), all in the Aug-Jul class.
 * Each has a July and a September tuition head. July is billed first:
 *   - A1 and B1: July issued by a bulk job and left unpaid -> old arrears.
 *   - A2: July already paid -> no arrears.
 * The job under test bills September.
 *
 * TAFSD-639: only arrears dated two or more months before the voucher month
 * hold a student back. For September that is July and earlier; an unpaid
 * August rides on the September voucher. Holding back is on unless the request
 * says false, a follow-up job checks again, and the hold is recorded for the
 * parent app (voucher_holds) and the single-issue endpoint warns.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma, StaffRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CAMPUS_B, FEE, STUDENT, USERS, YEAR, seedSchool, type SeededUser } from './helpers/fixtures';

const MTF = 18995;
const JUL = '2026-07-01';
const AUG = '2026-08-01';
const SEP = '2026-09-01';
const FAMILY = 7001;
const OTHER_FAMILY = 7002;
const parentToken = (familyId: number) => jwt.sign({ sub: familyId, familyId, userType: 'PARENT' });

/** Finance clerk with the Bulk Voucher tile in full, scoped to campus A. */
const BULK_CLERK: SeededUser = { id: 'db-suite-bulk', username: 'dbsuite.bulk', role: StaffRole.FINANCE_CLERK };

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let bulkClerk: ReturnType<typeof client>;

const FINISHED = ['DONE', 'PARTIAL_FAILURE', 'FAILED', 'INTERRUPTED'];

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);

    await prisma.users.create({
        data: { id: BULK_CLERK.id, username: BULK_CLERK.username, full_name: BULK_CLERK.username, role: BULK_CLERK.role, password_hash: 'x', is_active: true },
    });
    const perm = await prisma.permissions.upsert({
        where: { key: 'finance.vouchers.generate_bulk' },
        update: {},
        create: { key: 'finance.vouchers.generate_bulk', module: 'finance', description: 'bulk' },
    });
    await prisma.user_tile_grants.create({
        data: { user_id: BULK_CLERK.id, tile_id: 'finance.bulk_voucher', allow: true, granted_by: USERS.admin.id },
    });
    await prisma.user_permissions.create({
        data: { user_id: BULK_CLERK.id, permission_id: perm.id, granted: true, granted_by: USERS.admin.id },
    });
    await prisma.user_scope_entries.create({ data: { user_id: BULK_CLERK.id, dimension: 'CAMPUS', ref_id: CAMPUS_A } });

    await prisma.families.createMany({
        data: [
            { id: FAMILY, household_name: 'Family of One', password_hash: 'x' },
            { id: OTHER_FAMILY, household_name: 'Family of Two', password_hash: 'x' },
        ],
    });
    await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { family_id: FAMILY } });

    admin = client(app, tokenFor(jwt, USERS.admin));
    bulkClerk = client(app, tokenFor(jwt, BULK_CLERK));
});

afterAll(async () => {
    await app?.close();
});

beforeEach(async () => {
    await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "audit_logs", "deposit_allocations", "deposits", "voucher_arrear_surcharges", "voucher_heads", ' +
        '"vouchers", "bulk_voucher_jobs", "student_fees", "voucher_holds", "voucher_notifications" RESTART IDENTITY CASCADE',
    );
    for (const cc of [STUDENT.A1, STUDENT.A2, STUDENT.B1]) {
        for (const [feeDate, month] of [[JUL, 7], [SEP, 9]] as const) {
            await prisma.student_fees.create({
                data: {
                    student_id: cc,
                    fee_type_id: FEE.MTF,
                    academic_year: YEAR,
                    target_month: month,
                    month,
                    fee_date: new Date(feeDate),
                    amount_before_discount: new Prisma.Decimal(MTF),
                    amount: new Prisma.Decimal(MTF),
                    term_start_month: 8,
                },
            });
        }
    }
    // A2 paid July in full (no voucher needed for the arrears read).
    await payJulyByHand(STUDENT.A2);
    // A1 and B1: July billed by an ordinary bulk job and left unpaid.
    await runJob(admin, jobBody(JUL, [STUDENT.A1, STUDENT.B1], { due_date: '2026-07-10', hold_back_arrears: false }));
});

/** Mark the July head paid, the fixture shortcut A2 starts with. */
async function payJulyByHand(cc: number) {
    await prisma.student_fees.updateMany({
        where: { student_id: cc, fee_date: new Date(JUL) },
        data: { status: 'PAID', amount_paid: new Prisma.Decimal(MTF) },
    });
}

function jobBody(feeDate: string, ccs: number[], extra: Record<string, unknown> = {}) {
    const end = feeDate.slice(0, 8) + '28';
    return {
        fee_date_from: feeDate,
        fee_date_to: end,
        issue_date: feeDate,
        due_date: feeDate.slice(0, 8) + '10',
        bank_account_id: 1,
        send_notification: false,
        student_ccs: ccs,
        ...extra,
    };
}

async function waitForJob(as: ReturnType<typeof client>, jobId: number) {
    for (let i = 0; i < 300; i++) {
        const res = await as.get(`/bulk-voucher-jobs/${jobId}/status`);
        expect(res.status).toBe(200);
        if (FINISHED.includes(res.body.data.status)) return res.body.data;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`job #${jobId} did not finish`);
}

async function runJob(as: ReturnType<typeof client>, body: Record<string, unknown>) {
    const res = await as.post('/bulk-voucher-jobs').send(body);
    expect(res.status).toBe(202);
    return waitForJob(as, res.body.data.job_id);
}

async function liveSepVouchers(cc: number) {
    return prisma.vouchers.findMany({
        where: { student_id: cc, fee_date: new Date(SEP), status: { notIn: ['VOID', 'EXPIRED'] } },
        include: { voucher_heads: true },
    });
}

/** A voucher as issuance left it, without ids and timestamps. */
async function issuedShape() {
    const vouchers = await prisma.vouchers.findMany({
        orderBy: [{ student_id: 'asc' }, { fee_date: 'asc' }, { id: 'asc' }],
        include: { voucher_heads: { orderBy: { student_fee_id: 'asc' } }, voucher_arrear_surcharges: true },
    });
    return vouchers.map((v) => ({
        student_id: v.student_id,
        fee_date: v.fee_date?.toISOString(),
        status: v.status,
        due_date: v.due_date.toISOString(),
        validity_date: v.validity_date?.toISOString() ?? null,
        total_payable_before_due: String(v.total_payable_before_due),
        total_payable_after_due: String(v.total_payable_after_due),
        total_arrears: String(v.total_arrears),
        pay_immediately: v.pay_immediately,
        heads: v.voucher_heads.map((h) => ({ fee: h.student_fee_id, net: String(h.net_amount) })),
        surcharges: v.voucher_arrear_surcharges.length,
    }));
}

function reportShape(report: any[]) {
    return report.map((r) => ({ cc: r.cc, status: r.status, reason: r.reason ?? null }));
}

describe('bulk voucher job: hold back students with arrears (TAFSD-547, TAFSD-639)', () => {
    it('option on: a student with old arrears is held back with the amount, the others are issued', async () => {
        const job = await runJob(admin, jobBody(SEP, [STUDENT.A1, STUDENT.A2], { hold_back_arrears: true }));

        expect(job.status).toBe('DONE');
        expect(job.hold_back_arrears).toBe(true);
        expect(job.success_count).toBe(1);
        expect(job.held_back_count).toBe(1);
        expect(job.fail_count).toBe(0);
        expect(job.held_back_item_count).toBe(1);

        // A2 (no arrears) got September; A1 (arrears) got nothing new.
        expect(await liveSepVouchers(STUDENT.A2)).toHaveLength(1);
        expect(await liveSepVouchers(STUDENT.A1)).toHaveLength(0);
        // A1's July voucher still stands, unpaid (nothing superseded it).
        const a1Jul = await prisma.vouchers.findMany({ where: { student_id: STUDENT.A1, fee_date: new Date(JUL) } });
        expect(a1Jul).toHaveLength(1);
        expect(['UNPAID', 'OVERDUE', 'EXPIRED']).toContain(a1Jul[0].status);
        const a1Sep = await prisma.student_fees.findFirstOrThrow({ where: { student_id: STUDENT.A1, fee_date: new Date(SEP) } });
        expect(a1Sep.status).toBe('NOT_ISSUED');

        const held = job.report.filter((r: any) => r.status === 'HELD_BACK_ARREARS');
        expect(held).toHaveLength(1);
        expect(held[0]).toMatchObject({
            cc: STUDENT.A1,
            student_name: 'Test Student One',
            reason: `Held back: Rs 18,995 unpaid from July 2026 and earlier over 1 month(s), oldest unpaid fee date ${JUL}. No voucher issued.`,
            arrears_amount: MTF,
            arrears_months: 1,
            oldest_unpaid_fee_date: JUL,
            arrears_as_of: SEP,
            class_name: 'Class VI',
            section_name: 'A',
            campus_id: CAMPUS_A,
            campus_name: 'Test Campus A',
            items_held: 1,
        });
        expect(job.report.find((r: any) => r.cc === STUDENT.A2)).toMatchObject({ status: 'SUCCESS' });

        // TAFSD-639: the hold is recorded for the parent app.
        const holds = await prisma.voucher_holds.findMany();
        expect(holds).toHaveLength(1);
        expect(holds[0]).toMatchObject({ student_cc: STUDENT.A1, bulk_voucher_job_id: job.id });
        expect(holds[0].fee_date.toISOString().slice(0, 10)).toBe(SEP);
        expect(Number(holds[0].old_arrears_amount)).toBe(MTF);
        expect(holds[0].oldest_unpaid_fee_date?.toISOString().slice(0, 10)).toBe(JUL);
        // send_notification false: no alert.
        expect(await prisma.voucher_notifications.count()).toBe(0);
    });

    it('not sent: holding back is the default', async () => {
        const job = await runJob(admin, jobBody(SEP, [STUDENT.A1, STUDENT.A2]));
        expect(job.hold_back_arrears).toBe(true);
        expect(job.held_back_count).toBe(1);
        expect(await liveSepVouchers(STUDENT.A1)).toHaveLength(0);
        expect(await liveSepVouchers(STUDENT.A2)).toHaveLength(1);
    });

    it('last month rides on the voucher: a student owing only August is issued, August carried as arrears', async () => {
        await prisma.student_fees.create({
            data: {
                student_id: STUDENT.A2,
                fee_type_id: FEE.MTF,
                academic_year: YEAR,
                target_month: 8,
                month: 8,
                fee_date: new Date(AUG),
                amount_before_discount: new Prisma.Decimal(MTF),
                amount: new Prisma.Decimal(MTF),
                term_start_month: 8,
            },
        });
        const job = await runJob(admin, jobBody(SEP, [STUDENT.A2], { hold_back_arrears: true }));

        expect(job.held_back_count).toBe(0);
        expect(job.success_count).toBe(1);
        const [a2Sep] = await liveSepVouchers(STUDENT.A2);
        expect(Number(a2Sep.total_arrears)).toBe(MTF);
        expect(a2Sep.voucher_heads).toHaveLength(2);
        expect(await prisma.voucher_holds.count()).toBe(0);
    });

    // Filled by the first "option off" test, compared by the second.
    let offBaseline: { shape: Awaited<ReturnType<typeof issuedShape>>; report: ReturnType<typeof reportShape>; success: number } | null = null;

    it('option off: both students issued, A1 with July carried as arrears, as before', async () => {
        const job = await runJob(admin, jobBody(SEP, [STUDENT.A1, STUDENT.A2], { hold_back_arrears: false }));

        expect(job.status).toBe('DONE');
        expect(job.success_count).toBe(2);
        expect(job.held_back_count).toBe(0);
        expect(job.hold_back_arrears).toBe(false);
        expect(job.report.every((r: any) => r.status !== 'HELD_BACK_ARREARS')).toBe(true);
        const shape = await issuedShape();
        const a1 = shape.find((v) => v.student_id === STUDENT.A1 && v.fee_date?.startsWith(SEP))!;
        expect(Number(a1.total_arrears)).toBe(MTF);
        expect(a1.heads).toHaveLength(2);
        // July was superseded by the September voucher.
        expect(shape.find((v) => v.student_id === STUDENT.A1 && v.fee_date?.startsWith(JUL))!.status).toBe('VOID');
        // An ordinary job writes none of the new columns.
        expect(await prisma.bulk_voucher_jobs.count({ where: { OR: [{ hold_back_arrears: true }, { source_job_id: { not: null } }] } })).toBe(0);

        offBaseline = { shape, report: reportShape(job.report), success: job.success_count };
    });

    it('option off again: byte-for-byte the same vouchers and report', async () => {
        expect(offBaseline).not.toBeNull();
        const job = await runJob(admin, jobBody(SEP, [STUDENT.A1, STUDENT.A2], { hold_back_arrears: false }));

        expect(job.success_count).toBe(offBaseline!.success);
        expect(reportShape(job.report)).toEqual(offBaseline!.report);
        expect(await issuedShape()).toEqual(offBaseline!.shape);
        expect(await prisma.bulk_voucher_jobs.count({ where: { OR: [{ hold_back_arrears: true }, { source_job_id: { not: null } }] } })).toBe(0);
    });

    it('the follow-up job checks again: a student still owing stays held back, one who paid is issued', async () => {
        const original = await runJob(admin, jobBody(SEP, [STUDENT.A1, STUDENT.A2, STUDENT.B1], { hold_back_arrears: true }));
        expect(original.held_back_count).toBe(2);

        // B1 pays July; A1 does not.
        await payJulyByHand(STUDENT.B1);

        const res = await admin.post(`/bulk-voucher-jobs/${original.id}/held-back`).send({ ...jobBody(SEP, []), student_ccs: undefined });
        expect(res.status).toBe(202);
        const followUp = await waitForJob(admin, res.body.data.job_id);

        expect(followUp.hold_back_arrears).toBe(true);
        expect(followUp.success_count).toBe(1);
        expect(followUp.held_back_count).toBe(1);
        expect(await liveSepVouchers(STUDENT.A1)).toHaveLength(0);
        const [b1Sep] = await liveSepVouchers(STUDENT.B1);
        expect(b1Sep.bulk_voucher_job_id).toBe(followUp.id);
        expect(Number(b1Sep.total_arrears)).toBe(0);

        // A1's hold is the same row, now pointing at the follow-up.
        const holds = await prisma.voucher_holds.findMany({ orderBy: { student_cc: 'asc' } });
        expect(holds.map((h) => [h.student_cc, h.bulk_voucher_job_id])).toEqual([
            [STUDENT.A1, followUp.id],
            [STUDENT.B1, original.id],
        ]);
    });

    it('the follow-up job with the check off issues exactly the held-back students, with the changed settings', async () => {
        const original = await runJob(admin, jobBody(SEP, [STUDENT.A1, STUDENT.A2], { hold_back_arrears: true, is_revised: true }));
        expect(original.held_back_count).toBe(1);
        expect(original.is_revised).toBe(true);

        const res = await admin.post(`/bulk-voucher-jobs/${original.id}/held-back`).send({
            ...jobBody(SEP, []),
            student_ccs: undefined,
            due_date: '2026-09-20',
            validity_date: '2026-09-25',
            skip_already_issued: false, // forced back on: never regenerates
            hold_back_arrears: false, // issue them anyway
        });
        expect(res.status).toBe(202);
        expect(res.body.data).toMatchObject({ source_job_id: original.id, student_count: 1 });
        const followUp = await waitForJob(admin, res.body.data.job_id);

        expect(followUp.status).toBe('DONE');
        expect(followUp.source_job_id).toBe(original.id);
        expect(followUp.hold_back_arrears).toBe(false);
        expect(followUp.skip_already_issued).toBe(true);
        expect(followUp.success_count).toBe(1);
        expect(followUp.report.map((r: any) => r.cc)).toEqual([STUDENT.A1]);

        const [a1Sep] = await liveSepVouchers(STUDENT.A1);
        expect(a1Sep.bulk_voucher_job_id).toBe(followUp.id);
        expect(a1Sep.due_date.toISOString().slice(0, 10)).toBe('2026-09-20');
        expect(a1Sep.validity_date?.toISOString().slice(0, 10)).toBe('2026-09-25');
        // Issued anyway, with arrears like any voucher: July rides along.
        expect(Number(a1Sep.total_arrears)).toBe(MTF);
        // A2 was issued by the original job and nobody else.
        expect(await liveSepVouchers(STUDENT.A2)).toHaveLength(1);

        const refreshed = await waitForJob(admin, original.id);
        expect(refreshed.follow_up_jobs.map((j: any) => j.id)).toEqual([followUp.id]);
        const list = await admin.get('/bulk-voucher-jobs');
        expect(list.body.data.find((j: any) => j.id === followUp.id)).toMatchObject({ source_job_id: original.id });
    });

    it('a held-back student issued in between is skipped by the follow-up, not given a second voucher', async () => {
        const original = await runJob(admin, jobBody(SEP, [STUDENT.A1, STUDENT.A2], { hold_back_arrears: true }));
        expect(original.held_back_count).toBe(1);

        // Someone issues A1's September voucher anyway (a job with the check off).
        const between = await runJob(admin, jobBody(SEP, [STUDENT.A1], { hold_back_arrears: false }));
        expect(between.success_count).toBe(1);
        expect(await liveSepVouchers(STUDENT.A1)).toHaveLength(1);

        const res = await admin.post(`/bulk-voucher-jobs/${original.id}/held-back`).send({ ...jobBody(SEP, []), student_ccs: undefined });
        expect(res.status).toBe(202);
        const followUp = await waitForJob(admin, res.body.data.job_id);

        expect(followUp.success_count).toBe(0);
        expect(followUp.skip_count).toBe(1);
        expect(followUp.report).toEqual([
            expect.objectContaining({ cc: STUDENT.A1, status: 'SKIPPED', reason: `Voucher already issued for period starting ${SEP}` }),
        ]);
        expect(await liveSepVouchers(STUDENT.A1)).toHaveLength(1);
    });

    it('refuses a follow-up for students outside the caller\'s scope, and for students the job never held back', async () => {
        // Admin (no scope) runs a campus-A-labelled job that also holds back B1.
        const original = await runJob(
            admin,
            jobBody(SEP, [STUDENT.A1, STUDENT.A2, STUDENT.B1], { hold_back_arrears: true, campus_ids: [CAMPUS_A] }),
        );
        expect(original.held_back_count).toBe(2);

        const body = { ...jobBody(SEP, []), student_ccs: undefined };
        // The campus-A clerk can see the job but not B1.
        const refused = await bulkClerk.post(`/bulk-voucher-jobs/${original.id}/held-back`).send(body);
        expect(refused.status).toBe(403);
        expect(JSON.stringify(refused.body)).toContain(String(STUDENT.B1));
        expect(await prisma.bulk_voucher_jobs.count({ where: { source_job_id: original.id } })).toBe(0);

        // A student the job did not hold back can't be added.
        const notHeld = await bulkClerk.post(`/bulk-voucher-jobs/${original.id}/held-back`).send({ ...body, student_ccs: [STUDENT.A2] });
        expect(notHeld.status).toBe(400);

        // Narrowed to their own campus, it goes through.
        const ok = await bulkClerk.post(`/bulk-voucher-jobs/${original.id}/held-back`).send({ ...body, student_ccs: [STUDENT.A1] });
        expect(ok.status).toBe(202);
        const followUp = await waitForJob(bulkClerk, ok.body.data.job_id);
        expect(followUp.report.map((r: any) => r.cc)).toEqual([STUDENT.A1]);
        expect(await liveSepVouchers(STUDENT.B1)).toHaveLength(0);

        // A job labelled with a campus outside their scope is not theirs to see.
        const campusB = await runJob(admin, jobBody(SEP, [STUDENT.B1], { hold_back_arrears: true, campus_ids: [CAMPUS_B] }));
        const hidden = await bulkClerk.post(`/bulk-voucher-jobs/${campusB.id}/held-back`).send(body);
        expect(hidden.status).toBe(404);
    });
});

describe('parent app: a held-back voucher month (TAFSD-639)', () => {
    const parent = () => client(app, parentToken(FAMILY));

    it('shows the hold with the live amount and the voucher to pay, then clears, then ends once issued', async () => {
        const job = await runJob(admin, jobBody(SEP, [STUDENT.A1], { hold_back_arrears: true }));
        expect(job.held_back_count).toBe(1);
        const [julVoucher] = await prisma.vouchers.findMany({ where: { student_id: STUDENT.A1, fee_date: new Date(JUL) } });

        const held = await parent().get(`/vouchers/parent/student/${STUDENT.A1}/hold`);
        expect(held.status).toBe(200);
        expect(held.body.data.hold).toMatchObject({
            fee_date: SEP,
            month_label: 'September 2026',
            old_month_label: 'July 2026',
            old_arrears_amount: MTF,
            oldest_unpaid_fee_date: JUL,
            cleared: false,
            pay_voucher_id: julVoucher.id,
            title: 'September 2026 voucher on hold',
        });
        expect(held.body.data.hold.message).toContain('Rs 18,995 is still unpaid from July 2026 and earlier');

        // Another family can't read it.
        const other = await client(app, parentToken(OTHER_FAMILY)).get(`/vouchers/parent/student/${STUDENT.A1}/hold`);
        expect(other.status).toBe(403);

        // Paid: still no voucher, so the card says it is coming.
        await payJulyByHand(STUDENT.A1);
        const cleared = await parent().get(`/vouchers/parent/student/${STUDENT.A1}/hold`);
        expect(cleared.body.data.hold).toMatchObject({ cleared: true, old_arrears_amount: 0, pay_voucher_id: null });

        // Issued by the follow-up: the hold is over.
        const res = await admin.post(`/bulk-voucher-jobs/${job.id}/held-back`).send({ ...jobBody(SEP, []), student_ccs: undefined });
        const followUp = await waitForJob(admin, res.body.data.job_id);
        expect(followUp.success_count).toBe(1);
        const over = await parent().get(`/vouchers/parent/student/${STUDENT.A1}/hold`);
        expect(over.body.data.hold).toBeNull();
    });

    it('a student never held back has no hold', async () => {
        const res = await parent().get(`/vouchers/parent/student/${STUDENT.A1}/hold`);
        expect(res.status).toBe(200);
        expect(res.body.data.hold).toBeNull();
    });

    it('a job that notifies parents writes one alert per held month, linked to the voucher to pay', async () => {
        const job = await runJob(admin, jobBody(SEP, [STUDENT.A1], { hold_back_arrears: true, send_notification: true }));
        const [julVoucher] = await prisma.vouchers.findMany({ where: { student_id: STUDENT.A1, fee_date: new Date(JUL) } });

        const alerts = await prisma.voucher_notifications.findMany();
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toMatchObject({
            family_id: FAMILY,
            student_cc: STUDENT.A1,
            voucher_id: julVoucher.id,
            alert_type: 'ARREARS_HOLD_2026_09',
            title: 'Fee voucher on hold: September 2026',
        });
        expect(alerts[0].body).toContain('Rs 18,995 is still unpaid from July 2026 and earlier');

        // Held back again for the same month by the follow-up: no second alert.
        const res = await admin.post(`/bulk-voucher-jobs/${job.id}/held-back`).send({ ...jobBody(SEP, []), student_ccs: undefined, send_notification: true });
        const followUp = await waitForJob(admin, res.body.data.job_id);
        expect(followUp.held_back_count).toBe(1);
        expect(await prisma.voucher_notifications.count()).toBe(1);
    });

    it('a job held for release tells nobody yet', async () => {
        await runJob(admin, jobBody(SEP, [STUDENT.A1], { hold_back_arrears: true, send_notification: true, hold_for_release: true }));
        expect(await prisma.voucher_holds.count()).toBe(1);
        expect(await prisma.voucher_notifications.count()).toBe(0);
    });
});

describe('single issuance warns about old arrears (TAFSD-639)', () => {
    async function issueSep(cc: number, extra: Record<string, unknown> = {}) {
        const sep = await prisma.student_fees.findFirstOrThrow({ where: { student_id: cc, fee_date: new Date(SEP) } });
        return admin.post('/vouchers').send({
            student_id: cc,
            campus_id: cc === STUDENT.B1 ? CAMPUS_B : CAMPUS_A,
            class_id: 10,
            section_id: 20,
            bank_account_id: 1,
            issue_date: SEP,
            due_date: '2026-09-10',
            validity_date: '2026-09-15',
            fee_date: SEP,
            academic_year: YEAR,
            month: 9,
            late_fee_charge: false,
            send_notification: false,
            orderedFeeIds: [sep.id],
            ...extra,
        });
    }

    it('refuses with what is owed, and issues once confirmed', async () => {
        const refused = await issueSep(STUDENT.A1);
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({
            code: 'OLD_ARREARS',
            message: expect.stringContaining('Rs 18,995 from July 2026 and earlier'),
            data: {
                old_arrears_amount: MTF,
                oldest_unpaid_fee_date: JUL,
                old_arrears_months: 1,
                old_month_label: 'July 2026',
                month_label: 'September 2026',
            },
        });
        expect(await liveSepVouchers(STUDENT.A1)).toHaveLength(0);

        const confirmed = await issueSep(STUDENT.A1, { allow_old_arrears: true });
        expect(confirmed.status).toBe(201);
        expect(await liveSepVouchers(STUDENT.A1)).toHaveLength(1);
    });

    it('lets a student with no old arrears through without asking', async () => {
        const res = await issueSep(STUDENT.A2);
        expect(res.status).toBe(201);
    });
});
