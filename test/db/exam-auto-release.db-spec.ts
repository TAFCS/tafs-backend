/**
 * TAFSD-630: a counter deposit that clears a student through the schedule's fee
 * date issues their exam document and releases it to the parent app, end to end
 * through the real guards into a real Postgres.
 *
 * Covered: the gate (switch on and one manual release first), the switch needs the
 * release grant, a clearing deposit issues and releases (paying from family credit too), a part payment does not,
 * "Don't release yet" issues and prints without releasing, a waiver never triggers,
 * the cutoff after the class's last paper, the reversal note, the catch-up when the
 * switch goes on, the sweep, the counter preview and the day's run report.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { ExamDocumentsService } from '../../src/modules/exam-documents/exam-documents.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CLASS_AUG, FEE, SECTION, STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';

const TILE = 'student.exam_documents';
const FAMILY = 731;
const FEE_DATE = '2026-11-01';
const MTF = 10000;

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let clerk: ReturnType<typeof client>;
let scheduleId: number;
let voucherId: number;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await prisma.families.createMany({
        data: [
            { id: FAMILY, household_name: 'Auto Family', password_hash: 'x' },
            { id: FAMILY + 1, household_name: 'Hand Family', password_hash: 'x' },
        ],
    });
    await prisma.students.update({ where: { cc: STUDENT.A1 }, data: { family_id: FAMILY } });
    await prisma.students.update({ where: { cc: STUDENT.A2 }, data: { family_id: FAMILY + 1 } });
    // The campus-A clerk can open Exam Documents but holds no release grant.
    await prisma.user_tile_grants.create({ data: { user_id: USERS.clerk.id, tile_id: TILE, allow: true, granted_by: USERS.admin.id } });
    admin = client(app, tokenFor(jwt, USERS.admin));
    clerk = client(app, tokenFor(jwt, USERS.clerk));
});

afterAll(async () => {
    await app?.close();
});

beforeEach(async () => {
    await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "exam_document_notifications", "exam_document_runs", "exam_documents", "exam_schedules", "audit_logs", ' +
            '"deposit_allocations", "family_credit_ledger", "deposits", "voucher_arrear_surcharges", "voucher_heads", "vouchers", "student_fees" RESTART IDENTITY CASCADE',
    );
    const schedule = await prisma.exam_schedules.create({
        data: {
            exam_schedule_campuses: { create: [{ campus_id: CAMPUS_A }] },
            academic_year: YEAR,
            title: 'FIRST SEMESTER ASSESSMENTS',
            fee_date: new Date('2026-12-01'),
            status: 'PUBLISHED',
            // TAFSD-676: automatic releases send the schedule's card message.
            app_card_message: 'Bring it on the first day.',
            exam_schedule_classes: { create: [{ class_id: CLASS_AUG }] },
            exam_schedule_papers: {
                create: [{ class_id: CLASS_AUG, paper_date: new Date('2099-12-14'), time_text: '8:00 – 11:30', subject: 'ENGLISH' }],
            },
        },
    });
    scheduleId = schedule.id;

    // A1 owes one month through the fee date, on a voucher. A2 owes nothing.
    const fee = await prisma.student_fees.create({
        data: {
            student_id: STUDENT.A1,
            fee_type_id: FEE.MTF,
            academic_year: YEAR,
            target_month: 11,
            month: 11,
            fee_date: new Date(FEE_DATE),
            amount_before_discount: new Prisma.Decimal(MTF),
            amount: new Prisma.Decimal(MTF),
            term_start_month: 8,
        },
    });
    const res = await admin.post('/vouchers').send({
        student_id: STUDENT.A1,
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
        bank_account_id: 1,
        issue_date: '2026-10-23',
        due_date: '2099-11-09',
        validity_date: '2099-11-13',
        fee_date: FEE_DATE,
        academic_year: YEAR,
        month: 11,
        late_fee_charge: false,
        send_notification: false,
        orderedFeeIds: [fee.id],
    });
    expect(res.status).toBe(201);
    voucherId = res.body.data.id;
});

const headId = async () => (await prisma.voucher_heads.findFirstOrThrow({ where: { voucher_id: voucherId } })).id;
const deposit = async (amount: number, extra: object = {}) =>
    admin.post(`/vouchers/${voucherId}/deposit`).send({ amount, distributions: { [await headId()]: amount }, payment_method: 'cash', ...extra });
const parentOf = (familyId: number) => client(app, jwt.sign({ sub: familyId, familyId, userType: 'PARENT' }));
const switchOn = (body: object = { enabled: true }) =>
    admin.patch(`/exam-documents/schedules/${scheduleId}/auto-release`).send(body);
/** Staff issue and release A2 by hand: the gate opens. */
const releaseByHand = async () => {
    await admin.post(`/exam-documents/schedules/${scheduleId}/documents`).send({ student_ids: [STUDENT.A2] });
    const r = await admin.post(`/exam-documents/schedules/${scheduleId}/documents/release`).send({ student_ids: [STUDENT.A2] });
    expect(r.body.data.released).toBe(1);
    // A first manual release starts the catch-up in the background; let it finish.
    await new Promise((res) => setTimeout(res, 400));
};
const docOf = (cc: number) => prisma.exam_documents.findUnique({ where: { schedule_id_student_id: { schedule_id: scheduleId, student_id: cc } } });
const waitFor = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 50; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('timed out');
};

describe('the switch', () => {
    it('needs the release grant', async () => {
        expect((await clerk.patch(`/exam-documents/schedules/${scheduleId}/auto-release`).send({ enabled: true })).status).toBe(403);
        const res = await switchOn();
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ auto_release: true, app_card_message: 'Bring it on the first day.' });
    });
});

describe('the gate', () => {
    it('does nothing while no one has released by hand', async () => {
        await switchOn();
        const res = await deposit(MTF);
        expect(res.status).toBe(200);
        expect(res.body.exam_documents).toEqual([]);
        expect(await docOf(STUDENT.A1)).toBeNull();
    });

    it('does nothing with the switch off', async () => {
        await releaseByHand();
        const res = await deposit(MTF);
        expect(res.body.exam_documents).toEqual([]);
        expect(await docOf(STUDENT.A1)).toBeNull();
    });
});

describe('a counter deposit once the gate is open', () => {
    beforeEach(async () => {
        await switchOn();
        await releaseByHand();
    });

    it('issues and releases when it clears the student', async () => {
        const res = await deposit(MTF);
        // No tick, no hold recorded (TAFSD-633).
        expect(await prisma.exam_auto_holds.count()).toBe(0);
        expect(res.status).toBe(200);
        expect(res.body.exam_documents).toEqual([
            expect.objectContaining({ schedule_id: scheduleId, outcome: 'RELEASED', serial: '0002' }),
        ]);
        const doc = (await docOf(STUDENT.A1))!;
        expect(doc).toMatchObject({
            issued_by: `System (deposit #${res.body.deposit_id})`,
            released_by: `System (deposit #${res.body.deposit_id})`,
            auto_deposit_id: res.body.deposit_id,
            release_message: 'Bring it on the first day.',
            print_count: 0,
        });
        const card = await prisma.exam_document_notifications.findFirstOrThrow({ where: { exam_document_id: doc.id } });
        expect(card.family_id).toBe(FAMILY);

        const roster = await admin.get(`/exam-documents/schedules/${scheduleId}/students`);
        const row = roster.body.data.rows.find((r: any) => r.cc === STUDENT.A1);
        expect(row.document).toMatchObject({ auto_issued: true, auto_deposit_id: res.body.deposit_id });

        const runs = await prisma.exam_document_runs.findMany({ where: { auto_date: { not: null } } });
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ created_by: 'System', issued: 1, skipped: 0 });
        expect(runs[0].label).toMatch(/^Auto-release, \d+ \w{3}$/);
    });

    it('issues and releases when the family pays from credit', async () => {
        await prisma.family_credit_ledger.create({
            data: { family_id: FAMILY, amount: new Prisma.Decimal(MTF), kind: 'MANUAL_CREDIT', notes: 'Test credit', created_by: 'test' },
        });
        const res = await admin
            .post(`/vouchers/${voucherId}/deposit`)
            .send({ amount: MTF, distributions: { [await headId()]: MTF }, pay_from_credit: true });
        expect(res.status).toBe(200);
        expect(res.body.exam_documents).toEqual([expect.objectContaining({ outcome: 'RELEASED', serial: '0002' })]);
        const dep = await prisma.deposits.findUniqueOrThrow({ where: { id: res.body.deposit_id } });
        expect(dep.from_credit).toBe(true);
        expect((await docOf(STUDENT.A1))!.auto_deposit_id).toBe(dep.id);
    });

    it('leaves a part payment alone, and reports it', async () => {
        const res = await deposit(MTF / 2);
        expect(res.body.exam_documents).toEqual([expect.objectContaining({ outcome: 'NOT_CLEARED' })]);
        expect(await docOf(STUDENT.A1)).toBeNull();
        const [run] = await prisma.exam_document_runs.findMany({ where: { auto_date: { not: null } } });
        expect(run).toMatchObject({ issued: 0, skipped: 1 });
    });

    it("with Don't release yet, issues and prints it at the counter without releasing", async () => {
        const res = await deposit(MTF, { hold_exam_documents: true });
        const [out] = res.body.exam_documents;
        expect(out).toMatchObject({ outcome: 'HELD', serial: '0002' });
        expect((await docOf(STUDENT.A1))!.released_at).toBeNull();
        expect(await prisma.exam_document_notifications.count({ where: { student_cc: STUDENT.A1 } })).toBe(0);

        const pdf = await admin.get(`/vouchers/exam-documents/held/${out.document_id}/pdf`);
        expect(pdf.status).toBe(200);
        expect(pdf.headers['content-type']).toContain('application/pdf');
        expect((await docOf(STUDENT.A1))!.print_count).toBe(1);

        // The sweep never releases a held document.
        await app.get(ExamDocumentsService).autoReleaseSweep();
        expect((await docOf(STUDENT.A1))!.released_at).toBeNull();
    });

    it('stops the day after the class’s last paper', async () => {
        await prisma.exam_schedule_papers.updateMany({ where: { schedule_id: scheduleId }, data: { paper_date: new Date('2026-01-05') } });
        const res = await deposit(MTF);
        expect(res.body.exam_documents).toEqual([]);
        expect(await docOf(STUDENT.A1)).toBeNull();
    });

    it('is never started by a waiver', async () => {
        const res = await admin.post(`/vouchers/${voucherId}/waive`).send({ reason: 'Hardship case approved' });
        expect(res.status).toBeLessThan(300);
        await app.get(ExamDocumentsService).autoReleaseSweep();
        expect(await docOf(STUDENT.A1)).toBeNull();
    });

    it('keeps the document when the deposit is reversed, and says so', async () => {
        const dep = await deposit(MTF);
        const res = await admin.post(`/vouchers/${voucherId}/clear-deposit`).send({ depositId: dep.body.deposit_id });
        expect(res.status).toBe(200);
        expect(res.body.message).toContain('This payment issued the');
        expect(res.body.message).toContain('#0002');
        const doc = (await docOf(STUDENT.A1))!;
        expect(doc.released_at).toBeTruthy();

        const roster = await admin.get(`/exam-documents/schedules/${scheduleId}/students`);
        const row = roster.body.data.rows.find((r: any) => r.cc === STUDENT.A1);
        expect(row.owed).toBe(MTF);
        expect(row.document.released_at).toBeTruthy();
    });

    it('is picked up by the sweep when the first attempt missed it', async () => {
        // A deposit booked with no after-deposit attempt (as if the server restarted).
        await prisma.student_fees.updateMany({ where: { student_id: STUDENT.A1 }, data: { amount_paid: new Prisma.Decimal(MTF), status: 'PAID' } });
        await prisma.deposits.create({ data: { student_id: STUDENT.A1, total_amount: new Prisma.Decimal(MTF), deposit_date: new Date(), payment_method: 'meezan' } });
        expect(await app.get(ExamDocumentsService).autoReleaseSweep()).toBe(1);
        expect((await docOf(STUDENT.A1))!.released_at).toBeTruthy();
        // Again: nothing new.
        expect(await app.get(ExamDocumentsService).autoReleaseSweep()).toBe(0);
    });

    it("keeps Don't release yet when the counter's attempt was missed (TAFSD-633)", async () => {
        // Paid at the counter with the tick, but the issue never ran (as if the server restarted).
        await prisma.student_fees.updateMany({ where: { student_id: STUDENT.A1 }, data: { amount_paid: new Prisma.Decimal(MTF), status: 'PAID' } });
        const dep = await prisma.deposits.create({ data: { student_id: STUDENT.A1, total_amount: new Prisma.Decimal(MTF), deposit_date: new Date(), payment_method: 'cash' } });
        await prisma.exam_auto_holds.create({ data: { deposit_id: dep.id } });

        expect(await app.get(ExamDocumentsService).autoReleaseSweep()).toBe(1);
        const doc = (await docOf(STUDENT.A1))!;
        expect(doc.auto_deposit_id).toBe(dep.id);
        expect(doc.released_at).toBeNull();
        expect(await prisma.exam_document_notifications.count({ where: { student_cc: STUDENT.A1 } })).toBe(0);
    });

    it("records the hold when the counter ticks Don't release yet", async () => {
        const res = await deposit(MTF, { hold_exam_documents: true });
        expect(await prisma.exam_auto_holds.count({ where: { deposit_id: res.body.deposit_id } })).toBe(1);
    });

    it('previews what the payment will do', async () => {
        const res = await admin.post('/vouchers/exam-documents/auto-release-preview').send({
            student_id: STUDENT.A1,
            voucher_id: voucherId,
            distributions: { [await headId()]: MTF },
        });
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([
            expect.objectContaining({ schedule_id: scheduleId, owed_now: MTF, owed_after: 0, clears: true, fee_date: '2026-12-01' }),
        ]);
        const part = await admin.post('/vouchers/exam-documents/auto-release-preview').send({
            student_id: STUDENT.A1,
            voucher_id: voucherId,
            distributions: { [await headId()]: 4000 },
        });
        expect(part.body.data[0]).toMatchObject({ owed_after: 6000, clears: false });
    });
});

describe('the catch-up', () => {
    it('issues and releases everyone already cleared when the switch goes on after a manual release', async () => {
        await releaseByHand();
        // A1 pays before the switch is on: nothing happens yet.
        await deposit(MTF);
        expect(await docOf(STUDENT.A1)).toBeNull();

        await switchOn();
        await waitFor(async () => Boolean((await docOf(STUDENT.A1))?.released_at));
        expect((await docOf(STUDENT.A1))!.issued_by).toBe('System (catch-up)');
    });

    it('runs on the first manual release when the switch is already on', async () => {
        await switchOn();
        await deposit(MTF);
        expect(await docOf(STUDENT.A1)).toBeNull();
        await releaseByHand();
        await waitFor(async () => Boolean((await docOf(STUDENT.A1))?.released_at));
    });
});

// TAFSD-664: the parent app's card for a document held back by dues.
describe('the held card in the parent app', () => {
    const held = async () => (await parentOf(FAMILY).get('/exam-document-notifications/held')).body.data;

    it('shows nothing until the schedule releases automatically', async () => {
        expect(await held()).toEqual([]);
        await switchOn();
        // Switched on, but no one has released by hand yet: paying would not release.
        expect(await held()).toEqual([]);
    });

    it('shows what is due, then gives way to the document once paid', async () => {
        await switchOn();
        await releaseByHand();
        expect(await held()).toEqual([
            expect.objectContaining({
                schedule_id: scheduleId,
                assessment: 'FIRST SEMESTER ASSESSMENTS',
                doc_type: expect.any(String),
                student: expect.objectContaining({ cc: STUDENT.A1 }),
                fee_date: '2026-12-01',
                first_paper_date: '2099-12-14',
                reason: 'DUES',
                amount_due: MTF,
                not_billed: 0,
                months: [FEE_DATE],
                // TAFSD-676: the schedule's words, filled in for the student.
                texts: {
                    title: expect.stringMatching(/^(SOE|Admit Card) on hold$/),
                    message: expect.stringContaining(`is on hold: Rs ${MTF.toLocaleString('en-US')} is due. Pay it and the`),
                    first_paper_line: 'First paper: Mon 14 Dec',
                    button: 'Pay fees',
                },
            }),
        ]);
        await prisma.exam_schedules.update({ where: { id: scheduleId }, data: { app_held_button: 'Clear {AMOUNT_DUE}', app_held_title: '{STUDENT} waits' } });
        const [custom] = await held();
        expect(custom.texts).toMatchObject({ title: expect.stringMatching(/ waits$/), button: `Clear Rs ${MTF.toLocaleString('en-US')}` });
        // A2's family has its document, and no held card.
        expect((await parentOf(FAMILY + 1).get('/exam-document-notifications/held')).body.data).toEqual([]);

        expect((await deposit(MTF)).status).toBe(200);
        expect(await held()).toEqual([]);
        const feed = (await parentOf(FAMILY).get('/exam-document-notifications')).body.data;
        expect(feed).toHaveLength(1);
    });

    it('a staff token cannot read it', async () => {
        expect((await admin.get('/exam-document-notifications/held')).status).toBe(401);
    });
});
