/**
 * TAFSD-729: the monthly voucher Run, end to end over HTTP against the
 * throwaway database. The real bulk pipeline issues every voucher.
 *
 * School: A1, A2 (campus A) and B1 (campus B), each with an August and a
 * September tuition head. August was billed by an ordinary job:
 *   - A1 and B1 left August unpaid -> held by the September Run.
 *   - A2 paid August -> issued by the Run.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { FEE, STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';
import { lateVoucherDates, todayPktKey } from '../../src/modules/voucher-runs/voucher-run-dates.util';

const MTF = 18995;
const AUG = '2026-08-01';
const SEP = '2026-09-01';
const FINISHED = ['DONE', 'PARTIAL_FAILURE', 'FAILED', 'INTERRUPTED'];

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    admin = client(app, tokenFor(jwt, USERS.admin));
});

afterAll(async () => {
    // A Run left behind would lock its month for every later spec.
    await prisma?.$executeRawUnsafe('TRUNCATE TABLE "voucher_run_students", "voucher_runs" RESTART IDENTITY CASCADE');
    await app?.close();
});

beforeEach(async () => {
    await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "audit_logs", "voucher_run_students", "voucher_runs", "deposit_allocations", "deposits", ' +
        '"voucher_arrear_surcharges", "voucher_heads", "vouchers", "bulk_voucher_jobs", "student_fees" RESTART IDENTITY CASCADE',
    );
    for (const cc of [STUDENT.A1, STUDENT.A2, STUDENT.B1]) {
        for (const [feeDate, month] of [[AUG, 8], [SEP, 9]] as const) {
            await prisma.student_fees.create({
                data: {
                    student_id: cc, fee_type_id: FEE.MTF, academic_year: YEAR, target_month: month, month,
                    fee_date: new Date(feeDate), amount_before_discount: new Prisma.Decimal(MTF),
                    amount: new Prisma.Decimal(MTF), term_start_month: 8,
                },
            });
        }
    }
    await prisma.student_fees.updateMany({
        where: { student_id: STUDENT.A2, fee_date: new Date(AUG) },
        data: { status: 'PAID', amount_paid: new Prisma.Decimal(MTF) },
    });
    await runJob(jobBody(AUG, [STUDENT.A1, STUDENT.B1], { fee_date_to: '2026-08-28' }));
});

function jobBody(feeDate: string, ccs: number[], extra: Record<string, unknown> = {}) {
    return {
        fee_date_from: feeDate,
        fee_date_to: feeDate,
        issue_date: feeDate,
        due_date: feeDate.slice(0, 8) + '10',
        validity_date: feeDate.slice(0, 8) + '20',
        bank_account_id: 1,
        send_notification: false,
        student_ccs: ccs,
        ...extra,
    };
}

async function waitForJob(jobId: number) {
    for (let i = 0; i < 300; i++) {
        const res = await admin.get(`/bulk-voucher-jobs/${jobId}/status`);
        expect(res.status).toBe(200);
        if (FINISHED.includes(res.body.data.status)) return res.body.data;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`job #${jobId} did not finish`);
}

async function runJob(body: Record<string, unknown>) {
    const res = await admin.post('/bulk-voucher-jobs').send(body);
    expect(res.status).toBe(202);
    return waitForJob(res.body.data.job_id);
}

async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    let v = await read();
    for (let i = 0; i < 100 && !ok(v); i++) {
        await new Promise((r) => setTimeout(r, 100));
        v = await read();
    }
    return v;
}

const runRow = (runId: number, cc: number) =>
    prisma.voucher_run_students.findUnique({ where: { run_id_student_id: { run_id: runId, student_id: cc } } });

async function openRun() {
    const res = await admin.post('/voucher-runs').send({ fee_date: SEP });
    expect(res.status).toBe(201);
    return res.body.data.id as number;
}

describe('voucher Run (TAFSD-729)', () => {
    it('jobs for the Run month join the open Run and hold back students with arrears', async () => {
        const runId = await openRun();

        // A range that only touches the Run month is refused.
        const ranged = await admin.post('/bulk-voucher-jobs').send(jobBody(SEP, [STUDENT.A1], { fee_date_to: '2026-10-28' }));
        expect(ranged.status).toBe(400);

        // hold_back_arrears is not sent: the Run forces it on.
        const job = await runJob(jobBody(SEP, [STUDENT.A1, STUDENT.A2]));
        expect(job.status).toBe('DONE');
        expect(job.hold_back_arrears).toBe(true);
        expect(job.held_back_count).toBe(1);
        expect((await prisma.bulk_voucher_jobs.findUniqueOrThrow({ where: { id: job.id } })).voucher_run_id).toBe(runId);

        expect(await runRow(runId, STUDENT.A1)).toMatchObject({ status: 'HELD', job_id: job.id, held_arrears: new Prisma.Decimal(MTF) });
        const a2 = await runRow(runId, STUDENT.A2);
        expect(a2).toMatchObject({ status: 'GOOD', job_id: job.id });
        expect(a2!.voucher_id).not.toBeNull();

        const view = await admin.get(`/voucher-runs/${runId}`);
        expect(view.status).toBe(200);
        expect(view.body.data.counts).toMatchObject({ good: 1, held: 1 });
        // B1 has September fees and is in no job yet.
        expect(view.body.data.uncovered.map((u: any) => u.cc)).toEqual([STUDENT.B1]);
    });

    it('cannot close while a student is uncovered; leaving them out by name lets it close', async () => {
        const runId = await openRun();
        await runJob(jobBody(SEP, [STUDENT.A1, STUDENT.A2]));

        const refused = await admin.post(`/voucher-runs/${runId}/close`);
        expect(refused.status).toBe(400);
        expect(refused.body.message).toContain('1 enrolled student(s)');

        expect((await admin.post(`/voucher-runs/${runId}/students/${STUDENT.B1}/exclude`).send({ reason: 'Leaving in September' })).status).toBe(201);
        const closed = await admin.post(`/voucher-runs/${runId}/close`);
        expect(closed.status).toBe(201);

        const run = await prisma.voucher_runs.findUniqueOrThrow({ where: { id: runId } });
        expect(run.status).toBe('CLOSED');
        expect((run.close_snapshot as any).totals).toEqual({ good: 1, held: 1, excluded: 1 });

        // The held family is told, once.
        const a1 = await waitFor(() => runRow(runId, STUDENT.A1), (r) => r?.notified_at != null);
        expect(a1!.notice_post_id).not.toBeNull();

        // The month is locked: no more jobs for it.
        const late = await admin.post('/bulk-voucher-jobs').send(jobBody(SEP, [STUDENT.B1]));
        expect(late.status).toBe(400);
        expect(late.body.message).toContain('closed');
    });

    it('paying the old dues issues the held voucher at once; that payment then cannot be reversed', async () => {
        const runId = await openRun();
        const job = await runJob(jobBody(SEP, [STUDENT.A1, STUDENT.A2, STUDENT.B1]));
        expect(job.held_back_count).toBe(2);
        expect((await admin.post(`/voucher-runs/${runId}/close`)).status).toBe(201);

        const aug = await prisma.vouchers.findFirstOrThrow({ where: { student_id: STUDENT.A1, fee_date: new Date(AUG) } });
        const head = await prisma.voucher_heads.findFirstOrThrow({ where: { voucher_id: aug.id } });
        const paid = await admin.post(`/vouchers/${aug.id}/deposit`).send({ amount: MTF, distributions: { [head.id]: MTF }, payment_method: 'cash' });
        expect(paid.status).toBe(200);
        const depositId = paid.body.data.depositId ?? (await prisma.deposits.findFirstOrThrow({ where: { student_id: STUDENT.A1 } })).id;

        const row = await waitFor(() => runRow(runId, STUDENT.A1), (r) => r?.status === 'LATE_ISSUED');
        expect(row).toMatchObject({ status: 'LATE_ISSUED', cleared_by_deposit_id: depositId, cleared_source: 'DEPOSIT' });

        const sep = await prisma.vouchers.findUniqueOrThrow({ where: { id: row!.voucher_id! } });
        expect(sep.fee_date?.toISOString().slice(0, 10)).toBe(SEP);
        expect(Number(sep.total_arrears)).toBe(0);
        const lateJob = await prisma.bulk_voucher_jobs.findUniqueOrThrow({ where: { id: sep.bulk_voucher_job_id! } });
        expect(lateJob).toMatchObject({ job_type: 'RUN_LATE', source_job_id: job.id, voucher_run_id: runId, bank_account_id: 1 });
        // The job's due date (10 Sep) is long gone: 4 working days from today.
        const expected = lateVoucherDates(todayPktKey(), { due_date: '2026-09-10', validity_date: '2026-09-20' }, new Set());
        expect(sep.due_date.toISOString().slice(0, 10)).toBe(expected.due_date);
        expect(sep.validity_date?.toISOString().slice(0, 10)).toBe(expected.validity_date);

        // The counter can find it from the deposit.
        const outcome = await admin.get(`/voucher-runs/deposits/${depositId}`);
        expect(outcome.body.data).toMatchObject({ status: 'ISSUED', voucher_id: sep.id, months: ['September 2026'] });

        // Reversing the payment is refused while the released voucher stands.
        const reversed = await admin.delete(`/deposits/${depositId}`);
        expect(reversed.status).toBe(400);
        expect(reversed.body.message).toContain(`#${sep.id}`);

        // B1 still owes: still held.
        expect((await runRow(runId, STUDENT.B1))!.status).toBe('HELD');
    });
});
