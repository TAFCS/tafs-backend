import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
    OnModuleInit,
} from '@nestjs/common';
import { Prisma, StaffRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { DuesEventsService, DuesMayHaveClearedEvent } from '../../common/dues-events/dues-events.service';
import { ScopeService } from '../../common/scope/scope.service';
import { auditActorLabel } from '../../common/utils/audit-actor.util';
import { isTemplateDisabled, resolveTemplate } from '../../utils/notification-templates.util';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { BulkVoucherJobsService } from '../bulk-voucher-jobs/bulk-voucher-jobs.service';
import type { StartBulkJobDto } from '../bulk-voucher-jobs/dto/start-bulk-job.dto';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { NoticeBoardService } from '../notice-board/notice-board.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { addDaysKey, dateKey, lateVoucherDates, todayPktKey } from './voucher-run-dates.util';
import { RUN_LATE_JOB_TYPE, runMonthLabel } from './voucher-run-ledger';

/**
 * TAFSD-729: monthly voucher Runs.
 *
 * Open a Run for a fee date → every bulk job for that date joins it and holds
 * back students with arrears (computeArrears, as TAFSD-547 does) → close it.
 * Closing needs every enrolled student billed for that month to be issued,
 * held, or excluded by name. It then freezes the GOOD/HELD counts, issues
 * anyone who has paid since being held, and posts the held families a notice.
 * After that a held student's voucher is issued as soon as their arrears reach
 * zero: on the payment itself (DuesEventsService) and by a 15-minute sweep.
 *
 * A late voucher is a one-student bulk job (job_type RUN_LATE) with the
 * settings of the Run job that held the student, so it comes out exactly like
 * the bulk-issued ones. A student held by several closed Runs gets one voucher
 * covering all those months, with the latest Run's settings.
 */

export const RUN_HELD_TITLE_KEY = 'notif_voucher_run_held_title';
export const RUN_HELD_BODY_KEY = 'notif_voucher_run_held_body';
export const DEFAULT_RUN_HELD_TITLE = '{month} fee voucher on hold';
export const DEFAULT_RUN_HELD_BODY =
    'Dear Parent, {month} fee vouchers have been issued, but {student_name}\'s voucher is on hold because of an ' +
    'unpaid balance of {amount} (voucher {voucher_number}). Please clear it; the {month} voucher will be issued ' +
    'as soon as the payment is received.';

/** Statuses of a Run job that is still issuing. */
const ACTIVE_JOB_STATUSES = ['PENDING', 'PROCESSING'] as const;
/** A late issue is retried this many times, then left for staff. */
const MAX_ISSUE_ATTEMPTS = 3;

const SYSTEM_USER: IJwtStaffPayload = {
    sub: 'system',
    username: 'system',
    fullName: 'Voucher Run',
    role: StaffRole.SUPER_ADMIN,
    campusId: null,
    allowedClassIds: [],
    userType: 'STAFF',
    permissions: [],
};

function pkr(amount: number): string {
    return `Rs. ${Math.round(amount).toLocaleString('en-PK')}`;
}

type RunCounts = { good: number; held: number; late_issued: number; issuing: number; excluded: number };

@Injectable()
export class VoucherRunsService implements OnModuleInit {
    private readonly logger = new Logger(VoucherRunsService.name);
    /** Students whose late issue is being decided right now in this process. */
    private readonly inFlight = new Set<number>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly vouchers: VouchersService,
        private readonly bulkJobs: BulkVoucherJobsService,
        private readonly noticeBoard: NoticeBoardService,
        private readonly auditLogs: AuditLogsService,
        private readonly scope: ScopeService,
        private readonly duesEvents: DuesEventsService,
    ) {}

    onModuleInit() {
        this.duesEvents.subscribe((event) => this.onDuesMayHaveCleared(event));
    }

    // ── Open / list / read ──────────────────────────────────────────────────

    async openRun(feeDate: string, user: IJwtStaffPayload) {
        if (!/^\d{4}-\d{2}-01$/.test(feeDate ?? '')) {
            throw new BadRequestException('A Run is for one month: fee_date must be the 1st (YYYY-MM-01).');
        }
        const open = await this.prisma.voucher_runs.findFirst({ where: { status: { in: ['OPEN', 'CLOSING'] } } });
        if (open) {
            throw new BadRequestException(`The ${runMonthLabel(open.fee_date)} Run is still open. Close it first.`);
        }
        const existing = await this.prisma.voucher_runs.findUnique({ where: { fee_date: new Date(`${feeDate}T00:00:00.000Z`) } });
        if (existing) {
            throw new BadRequestException(`There is already a Run for ${runMonthLabel(existing.fee_date)} (#${existing.id}).`);
        }
        const issued = await this.prisma.student_fees.count({
            where: {
                fee_date: new Date(`${feeDate}T00:00:00.000Z`),
                status: { notIn: ['NOT_ISSUED', 'DISCOUNT'] as any[] },
                is_discount: false,
                is_arrear_surcharge: false,
            } as any,
        });
        const run = await this.prisma.voucher_runs.create({
            data: {
                fee_date: new Date(`${feeDate}T00:00:00.000Z`),
                status: 'OPEN',
                opened_by: user.sub,
                opened_by_name: auditActorLabel(user),
            },
        });
        await this.auditLogs.log({
            entity_type: 'VOUCHER_RUN',
            entity_id: String(run.id),
            action: 'CREATED',
            changed_by: user.sub,
            note: `Opened the ${runMonthLabel(run.fee_date)} voucher Run.` +
                (issued > 0 ? ` ${issued} fee head(s) for this month were already issued before the Run opened.` : ''),
        });
        return { ...run, already_issued_heads: issued };
    }

    async listRuns() {
        const runs = await this.prisma.voucher_runs.findMany({ orderBy: { fee_date: 'desc' }, take: 36 });
        const counts = await this.countsByRun(runs.map((r) => r.id));
        return runs.map((r) => ({ ...r, month: runMonthLabel(r.fee_date), counts: counts.get(r.id) ?? emptyCounts() }));
    }

    /** The Run that is open now, if any (the bulk voucher page joins its jobs to it). */
    async currentOpenRun() {
        const run = await this.prisma.voucher_runs.findFirst({ where: { status: 'OPEN' } });
        return run ? { id: run.id, fee_date: dateKey(run.fee_date), month: runMonthLabel(run.fee_date) } : null;
    }

    async getRun(id: number, user: IJwtStaffPayload) {
        const run = await this.prisma.voucher_runs.findUnique({ where: { id } });
        if (!run) throw new NotFoundException(`Voucher Run #${id} not found.`);

        const [jobs, rows, uncovered] = await Promise.all([
            this.prisma.bulk_voucher_jobs.findMany({
                where: { voucher_run_id: id, job_type: { not: RUN_LATE_JOB_TYPE } },
                select: {
                    id: true, status: true, created_by: true, created_at: true, campus_ids: true, class_ids: true,
                    total_count: true, success_count: true, fail_count: true, skip_count: true, held_back_count: true,
                    due_date: true, validity_date: true, bank_account_id: true, hold_for_release: true,
                },
                orderBy: { id: 'asc' },
            }),
            this.prisma.voucher_run_students.findMany({ where: { run_id: id }, orderBy: { id: 'asc' } }),
            this.uncoveredStudents(run.fee_date, id),
        ]);

        const students = await this.prisma.students.findMany({
            where: { cc: { in: [...new Set([...rows.map((r) => r.student_id), ...uncovered.map((u) => u.cc)])] } },
            select: {
                cc: true, full_name: true, gr_number: true, campus_id: true, class_id: true, section_id: true,
                campuses: { select: { campus_name: true } },
                classes: { select: { description: true, segment_id: true } },
                sections: { select: { description: true } },
            },
        });
        const visible = students.filter((s) =>
            this.scope.isExempt(user) ||
            this.scope.canSeeStudent(user, {
                campus_id: s.campus_id, class_id: s.class_id, section_id: s.section_id,
                segment_id: s.classes?.segment_id ?? null,
            }),
        );
        const byCc = new Map(visible.map((s) => [s.cc, s]));
        const describe = (cc: number) => {
            const s = byCc.get(cc)!;
            return {
                cc,
                student_name: s.full_name,
                gr_number: s.gr_number,
                campus_id: s.campus_id,
                campus_name: s.campuses?.campus_name ?? null,
                class_id: s.class_id,
                class_name: s.classes?.description ?? null,
                section_name: s.sections?.description ?? null,
            };
        };

        const studentRows = rows
            .filter((r) => byCc.has(r.student_id))
            .map((r) => ({
                ...describe(r.student_id),
                status: r.status,
                job_id: r.job_id,
                voucher_id: r.voucher_id,
                held_arrears: r.held_arrears != null ? Number(r.held_arrears) : null,
                held_at: r.held_at,
                late_job_id: r.late_job_id,
                cleared_at: r.cleared_at,
                cleared_by_deposit_id: r.cleared_by_deposit_id,
                cleared_source: r.cleared_source,
                issue_attempts: r.issue_attempts,
                last_error: r.last_error,
                notified_at: r.notified_at,
                note: r.note,
            }));

        // GOOD / HELD by campus and class, for the bar chart. LATE_ISSUED counts
        // as paid-after-hold, ISSUING as held until its voucher exists.
        const breakdown = new Map<string, any>();
        for (const r of studentRows) {
            const key = `${r.campus_id}:${r.class_id}`;
            const b = breakdown.get(key) ?? {
                campus_id: r.campus_id, campus_name: r.campus_name, class_id: r.class_id, class_name: r.class_name,
                good: 0, held: 0, late_issued: 0, excluded: 0,
            };
            if (r.status === 'GOOD') b.good++;
            else if (r.status === 'LATE_ISSUED') b.late_issued++;
            else if (r.status === 'EXCLUDED') b.excluded++;
            else b.held++;
            breakdown.set(key, b);
        }

        return {
            ...run,
            fee_date: dateKey(run.fee_date),
            month: runMonthLabel(run.fee_date),
            counts: countRows(studentRows),
            jobs,
            students: studentRows,
            breakdown: [...breakdown.values()].sort((a, b) =>
                String(a.campus_name).localeCompare(String(b.campus_name)) || String(a.class_name).localeCompare(String(b.class_name), undefined, { numeric: true }),
            ),
            uncovered: uncovered.filter((u) => byCc.has(u.cc)).map((u) => ({ ...describe(u.cc), heads: u.heads })),
            uncovered_total: uncovered.length,
        };
    }

    /**
     * Enrolled students with a head for the Run's month that nobody issued and
     * the Run neither held nor excluded. Closing waits until there are none.
     */
    private async uncoveredStudents(feeDate: Date, runId: number): Promise<Array<{ cc: number; heads: number }>> {
        const rows = await this.prisma.$queryRaw<Array<{ cc: number; heads: bigint }>>`
            SELECT sf.student_id AS cc, COUNT(*) AS heads
              FROM student_fees sf
              JOIN students s ON s.cc = sf.student_id
             WHERE sf.fee_date = ${feeDate}
               AND sf.status = 'NOT_ISSUED'
               AND sf.is_discount = false
               AND sf.is_arrear_surcharge = false
               AND COALESCE(sf.amount, sf.amount_before_discount, 0) > 0
               AND s.status = 'ENROLLED'
               AND s.deleted_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM voucher_run_students r
                    WHERE r.run_id = ${runId} AND r.student_id = sf.student_id)
             GROUP BY sf.student_id
             ORDER BY sf.student_id`;
        return rows.map((r) => ({ cc: Number(r.cc), heads: Number(r.heads) }));
    }

    // ── Exclude / include ───────────────────────────────────────────────────

    async excludeStudent(runId: number, cc: number, reason: string, user: IJwtStaffPayload) {
        const run = await this.requireRun(runId, ['OPEN']);
        if (!reason?.trim()) throw new BadRequestException('Give a reason for leaving this student out of the Run.');
        await this.assertCanSee(user, cc);
        const existing = await this.prisma.voucher_run_students.findUnique({
            where: { run_id_student_id: { run_id: runId, student_id: cc } },
        });
        if (existing && existing.status !== 'HELD') {
            throw new BadRequestException(`CC ${cc} is ${existing.status} in this Run; only a held or uncovered student can be left out.`);
        }
        await this.prisma.voucher_run_students.upsert({
            where: { run_id_student_id: { run_id: runId, student_id: cc } },
            create: { run_id: runId, student_id: cc, status: 'EXCLUDED', note: reason.trim(), updated_by: user.sub },
            update: { status: 'EXCLUDED', note: reason.trim(), updated_by: user.sub },
        });
        await this.auditLogs.log({
            entity_type: 'VOUCHER_RUN', entity_id: String(runId), action: 'UPDATED', changed_by: user.sub, student_id: cc,
            field: 'student_status', old_value: existing?.status ?? null, new_value: 'EXCLUDED',
            note: `Left CC ${cc} out of the ${runMonthLabel(run.fee_date)} Run: ${reason.trim()}`,
        });
        return { cc, status: 'EXCLUDED' };
    }

    async includeStudent(runId: number, cc: number, user: IJwtStaffPayload) {
        const run = await this.requireRun(runId, ['OPEN']);
        await this.assertCanSee(user, cc);
        const row = await this.prisma.voucher_run_students.findUnique({
            where: { run_id_student_id: { run_id: runId, student_id: cc } },
        });
        if (!row || row.status !== 'EXCLUDED') throw new BadRequestException(`CC ${cc} is not left out of this Run.`);
        await this.prisma.voucher_run_students.delete({ where: { id: row.id } });
        await this.auditLogs.log({
            entity_type: 'VOUCHER_RUN', entity_id: String(runId), action: 'UPDATED', changed_by: user.sub, student_id: cc,
            field: 'student_status', old_value: 'EXCLUDED', new_value: null,
            note: `Put CC ${cc} back into the ${runMonthLabel(run.fee_date)} Run.`,
        });
        return { cc, status: null };
    }

    // ── Close ───────────────────────────────────────────────────────────────

    async closeRun(runId: number, user: IJwtStaffPayload) {
        const run = await this.requireRun(runId, ['OPEN']);
        const month = runMonthLabel(run.fee_date);

        const active = await this.prisma.bulk_voucher_jobs.count({
            where: { voucher_run_id: runId, status: { in: [...ACTIVE_JOB_STATUSES] as any[] } },
        });
        if (active > 0) throw new BadRequestException(`${active} job(s) in the ${month} Run are still issuing. Close it when they finish.`);

        const uncovered = await this.uncoveredStudents(run.fee_date, runId);
        if (uncovered.length > 0) {
            throw new BadRequestException(
                `${uncovered.length} enrolled student(s) have ${month} fees that no job in this Run has covered. ` +
                'Run a job for them, or leave them out by name, before closing.',
            );
        }

        // Only one closer wins.
        const claimed = await this.prisma.voucher_runs.updateMany({
            where: { id: runId, status: 'OPEN' },
            data: { status: 'CLOSING' },
        });
        if (claimed.count === 0) throw new BadRequestException(`The ${month} Run is already being closed.`);

        try {
            const snapshot = await this.snapshot(runId);
            await this.prisma.voucher_runs.update({
                where: { id: runId },
                data: {
                    status: 'CLOSED',
                    closed_by: user.sub,
                    closed_by_name: auditActorLabel(user),
                    closed_at: new Date(),
                    close_snapshot: snapshot as any,
                },
            });
            await this.auditLogs.log({
                entity_type: 'VOUCHER_RUN', entity_id: String(runId), action: 'UPDATED', changed_by: user.sub,
                field: 'status', old_value: 'OPEN', new_value: 'CLOSED',
                note: `Closed the ${month} Run: ${snapshot.totals.good} issued, ${snapshot.totals.held} held, ${snapshot.totals.excluded} left out.`,
            });
        } catch (err) {
            await this.prisma.voucher_runs.update({ where: { id: runId }, data: { status: 'OPEN' } }).catch(() => undefined);
            throw err;
        }

        // Issue anyone who already paid; post the rest a notice. Runs after the
        // response: a few hundred students take a while.
        setImmediate(() => {
            this.afterClose(runId, user).catch((err) =>
                this.logger.error(`[Run #${runId}] after-close failed: ${(err as Error).message}`),
            );
        });
        return { id: runId, status: 'CLOSED' };
    }

    private async snapshot(runId: number) {
        const rows = await this.prisma.$queryRaw<Array<{ campus_id: number; class_id: number; status: string; n: bigint }>>`
            SELECT s.campus_id, s.class_id, r.status, COUNT(*) AS n
              FROM voucher_run_students r JOIN students s ON s.cc = r.student_id
             WHERE r.run_id = ${runId}
             GROUP BY s.campus_id, s.class_id, r.status`;
        const by: Record<string, { campus_id: number; class_id: number; good: number; held: number; excluded: number }> = {};
        const totals = { good: 0, held: 0, excluded: 0 };
        for (const r of rows) {
            const key = `${r.campus_id}:${r.class_id}`;
            const b = (by[key] ??= { campus_id: r.campus_id, class_id: r.class_id, good: 0, held: 0, excluded: 0 });
            const n = Number(r.n);
            if (r.status === 'GOOD' || r.status === 'LATE_ISSUED') { b.good += n; totals.good += n; }
            else if (r.status === 'EXCLUDED') { b.excluded += n; totals.excluded += n; }
            else { b.held += n; totals.held += n; }
        }
        return { taken_at: new Date().toISOString(), totals, by_class: Object.values(by) };
    }

    private async afterClose(runId: number, closer: IJwtStaffPayload) {
        const held = await this.prisma.voucher_run_students.findMany({
            where: { run_id: runId, status: 'HELD' },
            select: { student_id: true },
        });
        let issued = 0;
        let notified = 0;
        for (const { student_id: cc } of held) {
            try {
                const result = await this.tryIssue(cc, { source: 'RUN_CLOSE' });
                if (result?.started) { issued++; continue; }
                if (await this.notifyHeld(runId, cc, closer)) notified++;
            } catch (err) {
                this.logger.error(`[Run #${runId}] cc ${cc}: ${(err as Error).message}`);
            }
        }
        this.logger.log(`[Run #${runId}] closed: ${issued} paid since being held and issued, ${notified} held notices posted.`);
    }

    // ── The app notice ──────────────────────────────────────────────────────

    /** Posts the "voucher on hold" notice to one held student's family. Returns true if posted. */
    private async notifyHeld(runId: number, cc: number, actor: IJwtStaffPayload): Promise<boolean> {
        if (await isTemplateDisabled(this.prisma, RUN_HELD_TITLE_KEY)) return false;
        const row = await this.prisma.voucher_run_students.findUnique({
            where: { run_id_student_id: { run_id: runId, student_id: cc } },
            include: { run: true },
        });
        if (!row || row.status !== 'HELD' || row.notified_at) return false;

        const { title, body } = await this.renderHeldNotice(row.run.fee_date, cc);
        const post = await this.noticeBoard.createPost(
            actor.sub,
            { title, body, student_ccs: [cc] } as any,
            auditActorLabel(actor),
            actor,
            { skipReview: true },
        );
        await this.prisma.voucher_run_students.update({
            where: { id: row.id },
            data: { notified_at: new Date(), notice_post_id: (post as any)?.id ?? null },
        });
        return true;
    }

    async renderHeldNotice(feeDate: Date, cc: number) {
        const [student, arrears, oldest] = await Promise.all([
            this.prisma.students.findUnique({ where: { cc }, select: { full_name: true, gr_number: true } }),
            this.vouchers.computeArrears(cc, feeDate, false),
            this.prisma.vouchers.findFirst({
                where: {
                    student_id: cc,
                    fee_date: { lt: feeDate },
                    status: { in: ['UNPAID', 'OVERDUE', 'EXPIRED', 'PARTIALLY_PAID'] },
                },
                orderBy: [{ fee_date: 'desc' }, { id: 'desc' }],
                select: { id: true, voucher_number: true },
            }),
        ]);
        const vars = {
            student_name: student?.full_name ?? `CC ${cc}`,
            gr_number: student?.gr_number ?? '',
            month: runMonthLabel(feeDate),
            amount: pkr(arrears.total_arrears),
            voucher_number: oldest ? String((oldest as any).voucher_number ?? oldest.id) : '-',
        };
        const [title, body] = await Promise.all([
            resolveTemplate(this.prisma, RUN_HELD_TITLE_KEY, DEFAULT_RUN_HELD_TITLE, vars),
            resolveTemplate(this.prisma, RUN_HELD_BODY_KEY, DEFAULT_RUN_HELD_BODY, vars),
        ]);
        return { title, body, vars };
    }

    // ── Issue a held student once their dues are cleared ────────────────────

    private async onDuesMayHaveCleared(event: DuesMayHaveClearedEvent) {
        await this.tryIssue(event.studentId, { source: event.source, depositId: event.depositId ?? null });
    }

    /**
     * If `cc` is held by a closed Run and their arrears are now zero, start
     * their late voucher. Arrears are computeArrears as of the earliest held
     * month; the voucher covers every held month with the latest Run's job
     * settings. Safe to call any number of times: rows are claimed atomically.
     */
    async tryIssue(
        cc: number,
        ctx: { source: string; depositId?: number | null; force?: boolean },
    ): Promise<{ started: boolean; job_id?: number; reason?: string } | null> {
        if (this.inFlight.has(cc)) return { started: false, reason: 'already being decided' };
        this.inFlight.add(cc);
        try {
            const rows = await this.prisma.voucher_run_students.findMany({
                where: { student_id: cc, status: 'HELD', run: { status: 'CLOSED' } },
                include: { run: { select: { id: true, fee_date: true } } },
                orderBy: { run: { fee_date: 'asc' } },
            });
            if (rows.length === 0) return null;
            if (!ctx.force && rows.some((r) => r.issue_attempts >= MAX_ISSUE_ATTEMPTS)) {
                return { started: false, reason: `gave up after ${MAX_ISSUE_ATTEMPTS} attempts` };
            }

            // Issued by hand meanwhile (Single Voucher Issuance is the override):
            // nothing left for the Run to bill, so stop holding them.
            const unbilled = await this.prisma.student_fees.count({
                where: {
                    student_id: cc,
                    fee_date: { in: rows.map((r) => r.run.fee_date) },
                    status: 'NOT_ISSUED',
                    is_discount: false,
                    is_arrear_surcharge: false,
                } as any,
            });
            if (unbilled === 0) {
                await this.prisma.voucher_run_students.updateMany({
                    where: { id: { in: rows.map((r) => r.id) }, status: 'HELD' },
                    data: {
                        status: 'LATE_ISSUED',
                        cleared_at: new Date(),
                        cleared_source: 'ISSUED_ELSEWHERE',
                        note: 'Issued outside the Run (Single Voucher Issuance); nothing left to bill.',
                    },
                });
                return { started: false, reason: 'already issued outside the Run' };
            }

            const earliest = rows[0].run.fee_date;
            const arrears = await this.vouchers.computeArrears(cc, earliest, false);
            if (arrears.total_arrears > 0) return { started: false, reason: `owes ${pkr(arrears.total_arrears)}` };

            const latest = rows[rows.length - 1];
            const ids = rows.map((r) => r.id);

            const claimed = await this.prisma.voucher_run_students.updateMany({
                where: { id: { in: ids }, status: 'HELD' },
                data: {
                    status: 'ISSUING',
                    late_job_id: null,
                    cleared_at: new Date(),
                    cleared_by_deposit_id: ctx.depositId ?? null,
                    cleared_source: ctx.source.slice(0, 30),
                    issue_attempts: { increment: 1 },
                },
            });
            if (claimed.count !== ids.length) {
                // Someone else got some of them first; put back what we took.
                await this.prisma.voucher_run_students.updateMany({
                    where: { id: { in: ids }, status: 'ISSUING', late_job_id: null, cleared_source: ctx.source.slice(0, 30) },
                    data: { status: 'HELD' },
                });
                return { started: false, reason: 'claimed elsewhere' };
            }

            try {
                const jobId = await this.startLateJob(cc, rows[0].run.fee_date, latest.run.fee_date, latest.run.id, latest.job_id, ctx);
                await this.prisma.voucher_run_students.updateMany({
                    where: { id: { in: ids }, status: 'ISSUING', late_job_id: null },
                    data: { late_job_id: jobId },
                });
                return { started: true, job_id: jobId };
            } catch (err) {
                const message = (err as Error)?.message ?? String(err);
                await this.prisma.voucher_run_students.updateMany({
                    where: { id: { in: ids }, status: 'ISSUING' },
                    data: { status: 'HELD', last_error: message.slice(0, 1000) },
                });
                this.logger.error(`Late voucher for cc ${cc} not started: ${message}`);
                return { started: false, reason: message };
            }
        } finally {
            this.inFlight.delete(cc);
        }
    }

    private async startLateJob(
        cc: number,
        fromFeeDate: Date,
        toFeeDate: Date,
        runId: number,
        heldByJobId: number | null,
        ctx: { source: string; depositId?: number | null },
    ): Promise<number> {
        if (heldByJobId == null) throw new Error('The Run row has no job to copy settings from.');
        const [job, student] = await Promise.all([
            this.prisma.bulk_voucher_jobs.findUnique({ where: { id: heldByJobId } }),
            this.prisma.students.findUnique({ where: { cc }, select: { campus_id: true, class_id: true, section_id: true } }),
        ]);
        if (!job) throw new Error(`Job #${heldByJobId} that held this student no longer exists.`);
        if (!student?.campus_id || !student.class_id) throw new Error('The student has no campus or class.');

        const today = todayPktKey();
        const holidays = await this.studentHolidays(student.campus_id, today, addDaysKey(today, 60));
        const dates = lateVoucherDates(today, job, holidays);

        const dto: StartBulkJobDto = {
            student_ccs: [cc],
            campus_ids: [student.campus_id],
            class_ids: [student.class_id],
            section_ids: student.section_id ? [student.section_id] : [],
            fee_date_from: dateKey(fromFeeDate),
            fee_date_to: dateKey(toFeeDate),
            issue_date: dates.issue_date,
            due_date: dates.due_date,
            validity_date: dates.validity_date,
            bank_account_id: job.bank_account_id,
            skip_already_issued: true,
            apply_late_fee: job.apply_late_fee,
            late_fee_amount: job.late_fee_amount,
            waive_surcharge: job.waive_surcharge,
            send_notification: job.send_notification,
            hold_for_release: job.hold_for_release,
            pay_immediately_custom_dates: (job as any).pay_immediately_custom_dates ?? false,
            is_revised: (job as any).is_revised ?? false,
            hold_back_arrears: false,
            job_type: RUN_LATE_JOB_TYPE,
        } as StartBulkJobDto;

        const { job_id } = await this.bulkJobs.startJob(dto, 'system', 'Voucher Run', SYSTEM_USER, {
            sourceJobId: job.id,
            runLateRunId: runId,
        });

        await this.auditLogs.log({
            entity_type: 'VOUCHER_RUN', entity_id: String(runId), action: 'UPDATED', changed_by: 'system', student_id: cc,
            field: 'student_status', old_value: 'HELD', new_value: 'ISSUING',
            note: `CC ${cc} cleared their dues (${ctx.source}${ctx.depositId ? `, deposit #${ctx.depositId}` : ''}). ` +
                `Issuing ${dateKey(fromFeeDate) === dateKey(toFeeDate) ? runMonthLabel(toFeeDate) : `${runMonthLabel(fromFeeDate)} to ${runMonthLabel(toFeeDate)}`} ` +
                `in job #${job_id} with job #${job.id}'s settings; due ${dates.due_date}, expiry ${dates.validity_date}` +
                (dates.shifted ? ' (4 working days from today: the job\'s due date was too close).' : '.'),
        });
        return job_id;
    }

    /** Whole-campus student off days (holidays and declared weekends) in [from, to]. */
    private async studentHolidays(campusId: number, from: string, to: string): Promise<Set<string>> {
        const days = await this.prisma.academic_calendar_days.findMany({
            where: {
                campus_id: campusId,
                applies_to: 'STUDENT',
                day_type: { in: ['HOLIDAY', 'WEEKEND'] },
                class_id: null,
                section_id: null,
                date: { gte: new Date(`${from}T00:00:00.000Z`), lte: new Date(`${to}T00:00:00.000Z`) },
            },
            select: { date: true },
        });
        return new Set(days.map((d) => dateKey(d.date)));
    }

    // ── For the counter ─────────────────────────────────────────────────────

    /** What a deposit did for the Run: the late voucher it released, if any. */
    async depositOutcome(depositId: number) {
        const rows = await this.prisma.voucher_run_students.findMany({
            where: { cleared_by_deposit_id: depositId },
            include: { run: { select: { fee_date: true } } },
            orderBy: { run: { fee_date: 'asc' } },
        });
        if (rows.length === 0) return null;
        const lateJobId = rows.find((r) => r.late_job_id != null)?.late_job_id ?? null;
        const voucherId = rows.find((r) => r.voucher_id != null && r.status === 'LATE_ISSUED')?.voucher_id ?? null;
        let pdfUrl: string | null = null;
        if (voucherId) {
            const v = await this.prisma.vouchers.findUnique({ where: { id: voucherId }, select: { pdf_url: true } });
            pdfUrl = v?.pdf_url ?? null;
        }
        return {
            student_id: rows[0].student_id,
            months: rows.map((r) => runMonthLabel(r.run.fee_date)),
            status: rows.every((r) => r.status === 'LATE_ISSUED') ? 'ISSUED' : rows.some((r) => r.status === 'ISSUING') ? 'ISSUING' : 'NOT_ISSUED',
            late_job_id: lateJobId,
            voucher_id: voucherId,
            pdf_url: pdfUrl,
            last_error: rows.find((r) => r.last_error)?.last_error ?? null,
        };
    }

    // ── Sweep ───────────────────────────────────────────────────────────────

    /**
     * Every 15 minutes: issue held students whose dues reached zero without an
     * event (a discount, a fee edit, a missed hook), unstick ISSUING rows whose
     * job never reported back, and put back to HELD anyone whose late voucher
     * was deleted (so the next payment issues it again).
     */
    async sweep() {
        const stuck = await this.prisma.$executeRaw`
            UPDATE voucher_run_students r
               SET status = 'HELD', last_error = COALESCE(r.last_error, 'The late voucher job did not report back.'), updated_at = now()
             WHERE r.status = 'ISSUING'
               AND r.updated_at < now() - interval '30 minutes'
               AND (r.late_job_id IS NULL OR EXISTS (
                     SELECT 1 FROM bulk_voucher_jobs j
                      WHERE j.id = r.late_job_id AND j.status NOT IN ('PENDING', 'PROCESSING')))`;
        const reopened = await this.prisma.$executeRaw`
            UPDATE voucher_run_students r
               SET status = 'HELD', voucher_id = NULL, late_job_id = NULL, cleared_at = NULL,
                   cleared_by_deposit_id = NULL, cleared_source = NULL, issue_attempts = 0,
                   note = 'Late voucher was deleted; held again.', updated_at = now()
             WHERE r.status = 'LATE_ISSUED'
               AND r.voucher_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM vouchers v WHERE v.id = r.voucher_id)`;

        const held = await this.prisma.voucher_run_students.findMany({
            where: { status: 'HELD', run: { status: 'CLOSED' }, issue_attempts: { lt: MAX_ISSUE_ATTEMPTS } },
            select: { student_id: true },
            distinct: ['student_id'],
        });
        let started = 0;
        for (const { student_id } of held) {
            const r = await this.tryIssue(student_id, { source: 'SWEEP' }).catch(() => null);
            if (r?.started) started++;
        }
        if (stuck || reopened || started) {
            this.logger.log(`Run sweep: ${started} late voucher(s) started, ${stuck} stuck row(s) reset, ${reopened} reopened.`);
        }
        return { started, stuck, reopened, checked: held.length };
    }

    /** Staff retry for a student who hit the attempt limit. */
    async retryStudent(runId: number, cc: number, user: IJwtStaffPayload) {
        await this.requireRun(runId, ['CLOSED']);
        await this.assertCanSee(user, cc);
        return (await this.tryIssue(cc, { source: 'MANUAL_RETRY', force: true })) ?? { started: false, reason: 'not held' };
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    private async requireRun(id: number, statuses: string[]) {
        const run = await this.prisma.voucher_runs.findUnique({ where: { id } });
        if (!run) throw new NotFoundException(`Voucher Run #${id} not found.`);
        if (!statuses.includes(run.status)) {
            throw new BadRequestException(`The ${runMonthLabel(run.fee_date)} Run is ${run.status.toLowerCase()}.`);
        }
        return run;
    }

    private async assertCanSee(user: IJwtStaffPayload, cc: number) {
        if (this.scope.isExempt(user)) return;
        const s = await this.prisma.students.findUnique({
            where: { cc },
            select: { campus_id: true, class_id: true, section_id: true, classes: { select: { segment_id: true } } },
        });
        if (!s || !this.scope.canSeeStudent(user, {
            campus_id: s.campus_id, class_id: s.class_id, section_id: s.section_id, segment_id: s.classes?.segment_id ?? null,
        })) {
            throw new ForbiddenException(`Outside your scope: student CC ${cc}.`);
        }
    }

    private async countsByRun(runIds: number[]): Promise<Map<number, RunCounts>> {
        const out = new Map<number, RunCounts>();
        if (runIds.length === 0) return out;
        const rows = await this.prisma.voucher_run_students.groupBy({
            by: ['run_id', 'status'],
            where: { run_id: { in: runIds } },
            _count: { _all: true },
        });
        for (const r of rows) {
            const c = out.get(r.run_id) ?? emptyCounts();
            addCount(c, r.status, r._count._all);
            out.set(r.run_id, c);
        }
        return out;
    }
}

function emptyCounts(): RunCounts {
    return { good: 0, held: 0, late_issued: 0, issuing: 0, excluded: 0 };
}

function addCount(c: RunCounts, status: string, n: number) {
    if (status === 'GOOD') c.good += n;
    else if (status === 'HELD') c.held += n;
    else if (status === 'LATE_ISSUED') c.late_issued += n;
    else if (status === 'ISSUING') c.issuing += n;
    else if (status === 'EXCLUDED') c.excluded += n;
}

function countRows(rows: Array<{ status: string }>): RunCounts {
    const c = emptyCounts();
    for (const r of rows) addCount(c, r.status, 1);
    return c;
}

