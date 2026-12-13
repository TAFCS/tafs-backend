import {
    BadRequestException,
    BeforeApplicationShutdown,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
    OnModuleInit,
} from '@nestjs/common';
import { BulkJobStatus, Prisma } from '@prisma/client';
import { PDFDocument } from 'pdf-lib';
import { PrismaService } from '../../../prisma/prisma.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { VoucherNotificationService } from '../vouchers/voucher-notification.service';
import { PreviewBulkRequestDto } from './dto/preview-bulk-request.dto';
import { StartBulkJobDto } from './dto/start-bulk-job.dto';
import { StartHeldBackJobDto } from './dto/start-held-back-job.dto';
import { VoucherPdfService } from '../voucher-pdf/voucher-pdf.service';
import { StorageService } from '../../common/storage/storage.service';
import { deriveAcademicYear } from '../../common/utils/academic-labels';
import { BulkVoucherLogicService } from '../vouchers/bulk-voucher-logic.service';
import { getMonthlyFeeDates } from './utils/bulk-date.utils';
import {
    RUN_LATE_JOB_TYPE,
    recordRunGood,
    recordRunHeld,
    recordRunLateOutcome,
    resolveJobVoucherRun,
} from '../voucher-runs/voucher-run-ledger';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ScopeService } from '../../common/scope/scope.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';

// ─── Timing helpers ──────────────────────────────────────────────────────────

function nsToMs(ns: bigint): number {
    return Number(ns / 1_000_000n);
}

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(Math.floor(sorted.length * p), sorted.length - 1);
    return sorted[idx];
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────


// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** TAFSD-547: report `status` of a student the job held back for arrears. */
export const HELD_BACK_ARREARS = 'HELD_BACK_ARREARS';

/** Job statuses after which a job will not write to its report again. */
const FINISHED_JOB_STATUSES: BulkJobStatus[] = ['DONE', 'PARTIAL_FAILURE', 'FAILED', 'INTERRUPTED'];

/**
 * TAFSD-547: the report row for a student held back because they owe arrears.
 * `arrears` is VouchersService.computeArrears() as of `asOfFeeDate`, the fee
 * date of the first voucher the job would have issued them.
 */
export function heldBackReportRow(
    student: {
        cc: number;
        full_name: string;
        campus_id: number | null;
        classes?: { description: string | null } | null;
        sections?: { description: string | null } | null;
    },
    campusName: string | null,
    arrears: { total_arrears: number; surcharge_groups: unknown[]; rows: Array<{ isSurcharge: boolean; fee_date: string }> },
    asOfFeeDate: string,
    itemsHeld: number,
) {
    const unpaid = arrears.rows.filter((r) => !r.isSurcharge);
    const oldest = unpaid.length > 0 ? unpaid[0].fee_date : null;
    const months = arrears.surcharge_groups.length;
    const amount = arrears.total_arrears;
    return {
        cc: student.cc,
        student_name: student.full_name,
        status: HELD_BACK_ARREARS,
        reason:
            `Held back: arrears of Rs ${amount.toLocaleString('en-US')}` +
            (months > 0 ? ` over ${months} month(s)` : '') +
            (oldest ? `, oldest unpaid fee date ${oldest}` : '') +
            `. No voucher issued.`,
        arrears_amount: amount,
        arrears_months: months,
        oldest_unpaid_fee_date: oldest,
        arrears_as_of: asOfFeeDate,
        class_name: student.classes?.description ?? null,
        section_name: student.sections?.description ?? null,
        campus_id: student.campus_id,
        campus_name: campusName,
        items_held: itemsHeld,
    };
}

/** TAFSD-547: the distinct ccs a job held back for arrears, in report order. */
export function heldBackCcs(report: unknown): number[] {
    if (!Array.isArray(report)) return [];
    const out: number[] = [];
    for (const r of report as any[]) {
        if (r?.status === HELD_BACK_ARREARS && typeof r.cc === 'number' && !out.includes(r.cc)) out.push(r.cc);
    }
    return out;
}

export interface BulkStudentPreview {
    cc: number;
    student_full_name: string;
    gr_number: string | null;
    class_name: string;
    section_name: string;
    is_already_issued: boolean;
}

/**
 * The settings a job was started with, all columns that predate TAFSD-547.
 * The status endpoint returns them so the webapp can prefill a follow-up job.
 */
const JOB_SETTINGS_SELECT = {
    academic_year: true,
    fee_date_from: true,
    fee_date_to: true,
    issue_date: true,
    due_date: true,
    validity_date: true,
    bank_account_id: true,
    skip_already_issued: true,
    apply_late_fee: true,
    late_fee_amount: true,
    waive_surcharge: true,
    send_notification: true,
    hold_for_release: true,
    job_type: true,
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Service
// ─────────────────────────────────────────────────────────────────────────────

@Injectable()
export class BulkVoucherJobsService implements OnModuleInit, BeforeApplicationShutdown {
    private readonly logger = new Logger(BulkVoucherJobsService.name);
    private isShuttingDown = false;
    private readonly activeJobIds = new Set<number>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly vouchersService: VouchersService,
        private readonly voucherNotification: VoucherNotificationService,
        private readonly voucherPdfService: VoucherPdfService,
        private readonly storage: StorageService,
        private readonly bulkLogic: BulkVoucherLogicService,
        private readonly auditLogs: AuditLogsService,
        private readonly scope: ScopeService,
    ) {}

    async onModuleInit() {
        this.registerSignalHandlers();
        await this.recoverStaleProcessingJobs();
    }

    async beforeApplicationShutdown() {
        this.isShuttingDown = true;
    }

    private registerSignalHandlers() {
        const handleShutdown = async (signal: string) => {
            if (this.isShuttingDown) return;
            this.isShuttingDown = true;
            this.logger.warn(`[BulkVoucherJobsService] Received ${signal}. Stopping new batches and marking active jobs INTERRUPTED...`);
            for (const jobId of this.activeJobIds) {
                try {
                    await this.finalizeInterruptedJob(
                        jobId,
                        `Process received ${signal} during deploy/shutdown. Halting execution.`,
                    );
                } catch (err: any) {
                    this.logger.error(`[BulkVoucherJobsService] Error interrupting job #${jobId} during ${signal}: ${err.message}`);
                }
            }
        };

        process.once('SIGTERM', () => handleShutdown('SIGTERM'));
        process.once('SIGINT', () => handleShutdown('SIGINT'));
    }

    /**
     * Fix 2: Never leave a job PROCESSING after the process dies.
     * On boot, any job still PROCESSING belongs to a dead process.
     * Mark it INTERRUPTED with a note and rebuild report from vouchers.
     */
    async recoverStaleProcessingJobs() {
        try {
            const staleJobs = await this.prisma.bulk_voucher_jobs.findMany({
                where: { status: 'PROCESSING' },
            });

            if (staleJobs.length === 0) return;

            this.logger.warn(
                `[BulkVoucherJobsService] Found ${staleJobs.length} bulk voucher job(s) left in PROCESSING state on startup. Finalizing as INTERRUPTED...`,
            );

            for (const job of staleJobs) {
                await this.finalizeInterruptedJob(
                    job.id,
                    'Process died while job was PROCESSING (server resize, crash, or deployment killed the instance).',
                );
            }
        } catch (err: any) {
            this.logger.error(`[BulkVoucherJobsService] Error recovering stale jobs on boot: ${err.message}`, err.stack);
        }
    }

    /**
     * Defensively updates bulk_voucher_jobs:
     * - Drops phase / pdf_rendered_count if DB columns do not exist yet (Finance Rule 11).
     * - Falls back to PARTIAL_FAILURE if INTERRUPTED enum value does not exist yet.
     */
    private async updateJobDefensively(
        jobId: number,
        data: Prisma.bulk_voucher_jobsUpdateInput,
    ) {
        try {
            return await this.prisma.bulk_voucher_jobs.update({
                where: { id: jobId },
                data,
            });
        } catch (err: any) {
            const workingData: any = { ...data };
            if (err?.code === 'P2022' || err?.message?.includes('does not exist')) {
                delete workingData.phase;
                delete workingData.pdf_rendered_count;
                delete workingData.held_back_count;
            }
            if (err?.message?.includes('BulkJobStatus') || err?.message?.includes('INTERRUPTED')) {
                if (workingData.status === 'INTERRUPTED') {
                    workingData.status = 'PARTIAL_FAILURE';
                }
            }
            return await this.prisma.bulk_voucher_jobs.update({
                where: { id: jobId },
                data: workingData,
            });
        }
    }

    /**
     * Rebuilds report from vouchers.bulk_voucher_job_id, reconciles counters,
     * appends an interruption note, and marks the job INTERRUPTED.
     */
    async finalizeInterruptedJob(jobId: number, note: string) {
        try {
            const job = await this.prisma.bulk_voucher_jobs.findUnique({
                where: { id: jobId },
            });
            if (!job) return;

            // Fetch all vouchers generated under this job
            const vouchers = await this.prisma.vouchers.findMany({
                where: { bulk_voucher_job_id: jobId },
                select: {
                    id: true,
                    student_id: true,
                    status: true,
                    fee_date: true,
                    pdf_url: true,
                    students: { select: { full_name: true } },
                },
                orderBy: { id: 'asc' },
            });

            // Reconstruct report if partial or empty
            const report: any[] = Array.isArray(job.report) ? [...job.report] : [];
            const existingVoucherIds = new Set(
                report.filter((r) => r.voucher_id).map((r) => r.voucher_id),
            );

            for (const v of vouchers) {
                if (!existingVoucherIds.has(v.id)) {
                    report.push({
                        cc: v.student_id,
                        student_name: v.students?.full_name ?? 'Unknown',
                        voucher_id: v.id,
                        status: v.status === 'VOID' ? 'SKIPPED' : 'SUCCESS',
                        pdf_url: v.pdf_url ?? null,
                        reason: v.status === 'VOID' ? 'Superseded by later month' : undefined,
                    });
                }
            }

            // Cross-check counters: non-void vouchers are successful
            const nonVoidVouchers = vouchers.filter((v) => v.status !== 'VOID');
            const reconciledSuccess = Math.max(job.success_count, nonVoidVouchers.length);

            // Append INTERRUPTED note to report
            report.push({
                status: 'INTERRUPTED',
                reason: note,
                interrupted_at: new Date().toISOString(),
            });

            await this.updateJobDefensively(jobId, {
                status: 'INTERRUPTED',
                phase: 'INTERRUPTED',
                success_count: reconciledSuccess,
                report: report as any,
            });

            this.logger.warn(`[Job #${jobId}] Interrupted: ${note} (reconciled ${nonVoidVouchers.length} vouchers)`);

            await this.auditLogs.log({
                entity_type: 'BULK_VOUCHER',
                entity_id: String(jobId),
                action: 'UPDATED',
                field: 'status',
                new_value: 'INTERRUPTED',
                changed_by: 'system',
                note: `Bulk voucher job #${jobId} marked INTERRUPTED. ${note}`,
            });
        } catch (err: any) {
            this.logger.error(`[Job #${jobId}] Failed to finalize interrupted job: ${err.message}`, err.stack);
        }
    }

    /**
     * Confirms every cc is inside the caller's own scope, or throws — the
     * `student_ccs` path bypasses the campus/class/section query filters
     * entirely, so it needs its own check rather than a where-fragment.
     */
    private async assertStudentsInScope(user: IJwtStaffPayload, ccs: number[]): Promise<void> {
        if (this.scope.isExempt(user) || ccs.length === 0) return;
        const universal = this.scope.whereForStudents(user);
        if (Object.keys(universal).length === 0) return;
        const students = await this.prisma.students.findMany({
            where: { cc: { in: ccs } },
            select: { cc: true, campus_id: true, class_id: true, section_id: true, classes: { select: { segment_id: true } } },
        });
        const byCc = new Map(students.map((s) => [s.cc, s]));
        const outOfScope = ccs.filter((cc) => {
            const s = byCc.get(cc);
            return !s || !this.scope.canSeeStudent(user, {
                campus_id: s.campus_id,
                class_id: s.class_id,
                section_id: s.section_id,
                segment_id: s.classes?.segment_id ?? null,
            });
        });
        if (outOfScope.length > 0) {
            throw new ForbiddenException(`Outside your scope: student CC ${outOfScope.join(', ')}.`);
        }
    }

    // ── Preview ─────────────────────────────────────────────────────────────

    async preview(dto: PreviewBulkRequestDto, user: IJwtStaffPayload): Promise<BulkStudentPreview[]> {
        const academicYear = dto.academic_year || deriveAcademicYear(dto.fee_date_to);

        // 0. Normalize singular IDs into plural arrays for internal logic
        const campusIds = dto.campus_ids || (dto.campus_id ? [dto.campus_id] : []);
        const classIds = dto.class_ids || (dto.class_id ? [dto.class_id] : []);
        const sectionIds = dto.section_ids || (dto.section_id ? [dto.section_id] : []);

        if (dto.student_ccs?.length) {
            await this.assertStudentsInScope(user, dto.student_ccs);
        }

        // 1. Fetch matching student records
        // Query filters and the universal scope fragment are ANDed, not
        // spread into one object — both can key on campus_id/class_id, and a
        // spread would let one silently overwrite the other.
        const queryFilter = dto.student_ccs?.length
            ? { cc: { in: dto.student_ccs } }
            : {
                ...(campusIds.length ? { campus_id: { in: campusIds } } : {}),
                ...(classIds.length ? { class_id: { in: classIds } } : {}),
                ...(sectionIds.length ? { section_id: { in: sectionIds } } : {}),
            };
        const universalScope = this.scope.whereForStudents(user);
        const students = await this.prisma.students.findMany({
            where: {
                deleted_at: null,
                status: 'ENROLLED',
                ...(Object.keys(universalScope).length > 0
                    ? { AND: [queryFilter, universalScope] }
                    : queryFilter) as any,
            },
            select: {
                cc: true,
                full_name: true,
                gr_number: true,
                status: true,
                classes: { select: { description: true } },
                sections: { select: { description: true } },
            },
            orderBy: [{ classes: { description: 'asc' } }, { full_name: 'asc' }],
        });

        if (students.length === 0) return [];

        const studentIds = students.map((s) => s.cc);
        const feeDateFrom = new Date(dto.fee_date_from);
        const feeDateTo = new Date(dto.fee_date_to);

        // 2. Find students that have fee records in the date range
        const [studentFees, existingVouchers] = await Promise.all([
            this.prisma.student_fees.findMany({
                where: {
                    student_id: { in: studentIds },
                    fee_date: { gte: feeDateFrom, lte: feeDateTo },
                },
                select: { student_id: true, status: true },
            }),
            this.prisma.vouchers.findMany({
                where: {
                    student_id: { in: studentIds },
                    fee_date: { gte: feeDateFrom, lte: feeDateTo },
                    status: { not: 'VOID' },
                },
                select: { student_id: true },
            }),
        ]);

        // Track who has what
        const hasNotIssuedSet = new Set<number>();
        const hasAnyFeesSet = new Set<number>();
        const alreadyIssuedSet = new Set(existingVouchers.map(v => v.student_id));

        for (const f of studentFees) {
            hasAnyFeesSet.add(f.student_id);
            if (f.status === 'NOT_ISSUED') {
                hasNotIssuedSet.add(f.student_id);
            }
        }

        // 3. Build response
        const results = students.map((s) => {
            const isAlreadyIssued = alreadyIssuedSet.has(s.cc);
            const hasAnyFees = hasAnyFeesSet.has(s.cc);
            const hasNotIssuedFees = hasNotIssuedSet.has(s.cc);
            
            // A student is "Ready" if they have NOT_ISSUED fee heads — even if a prior
            // voucher exists for the period (prior voucher may not have captured all heads).
            const isReady = hasNotIssuedFees;

            return {
                cc: s.cc,
                student_full_name: s.full_name,
                gr_number: s.gr_number ?? null,
                class_name: s.classes?.description ?? 'N/A',
                section_name: s.sections?.description ?? 'N/A',
                is_already_issued: isAlreadyIssued,
                has_not_issued: hasNotIssuedFees,
                has_any_fees: hasAnyFees,
                is_ready: isReady,
                status: s.status,
            };
        });

        // We return everything to the preview, the frontend can handle the display/selection logic
        return results;
    }

    // ── Start Job ───────────────────────────────────────────────────────────

    async startJob(
        dto: StartBulkJobDto,
        createdBy: string,
        createdByDisplayName: string | undefined,
        user: IJwtStaffPayload,
        opts: { sourceJobId?: number; runLateRunId?: number } = {},
    ): Promise<{ job_id: number }> {
        if (!dto.student_ccs || dto.student_ccs.length === 0) {
            throw new BadRequestException('student_ccs cannot be empty.');
        }
        await this.assertStudentsInScope(user, dto.student_ccs);

        // TAFSD-729: a month with a voucher Run is issued only from inside it,
        // and a job inside a Run always holds back students with arrears.
        const voucherRunId = await resolveJobVoucherRun(this.prisma, dto, { runLateRunId: opts.runLateRunId });
        if (voucherRunId != null) {
            dto.voucher_run_id = voucherRunId;
            if (opts.runLateRunId == null) dto.hold_back_arrears = true;
        } else {
            delete dto.voucher_run_id;
        }

        const academicYear = dto.academic_year || deriveAcademicYear(dto.fee_date_to);

        const feeDates = getMonthlyFeeDates(dto.fee_date_from, dto.fee_date_to);
        if (feeDates.length === 0) {
            throw new BadRequestException(
                'fee_date_from must be before or equal to fee_date_to.',
            );
        }

        // Total work items = students × months
        const totalCount = dto.student_ccs.length * feeDates.length;

        const campusIds = dto.campus_ids || (dto.campus_id ? [dto.campus_id] : []);
        const classIds = dto.class_ids || (dto.class_id ? [dto.class_id] : []);
        const sectionIds = dto.section_ids || (dto.section_id ? [dto.section_id] : []);

        // 1. Resolve default bank if not provided
        let bankAccountId = dto.bank_account_id;
        if (!bankAccountId) {
            const defaultBank = await this.prisma.bank_accounts.findFirst({
                where: { is_default: true },
            });
            if (defaultBank) {
                bankAccountId = defaultBank.id;
            } else {
                const firstBank = await this.prisma.bank_accounts.findFirst();
                if (!firstBank) {
                    throw new BadRequestException('No bank account found in the system to issue bulk vouchers.');
                }
                bankAccountId = firstBank.id;
            }
        }

        // 2. Create the job record
        const job = await this.prisma.bulk_voucher_jobs.create({
            data: {
                created_by: createdBy,
                campus_ids: campusIds,
                class_ids: classIds,
                section_ids: sectionIds,
                academic_year: academicYear,
                fee_date_from: new Date(dto.fee_date_from),
                fee_date_to: new Date(dto.fee_date_to),
                issue_date: new Date(dto.issue_date),
                due_date: new Date(dto.due_date),
                validity_date: dto.validity_date ? new Date(dto.validity_date) : null,
                bank_account_id: bankAccountId!,
                skip_already_issued: dto.skip_already_issued ?? true,
                apply_late_fee: dto.apply_late_fee ?? true,
                late_fee_amount: dto.late_fee_amount ?? 1000,
                status: 'PENDING',
                phase: 'ISSUING',
                pdf_rendered_count: 0,
                total_count: totalCount,
                success_count: 0,
                skip_count: 0,
                fail_count: 0,
                waive_surcharge: dto.waive_surcharge ?? false,
                send_notification: dto.send_notification ?? true,
                hold_for_release: dto.hold_for_release ?? false,
                job_type: dto.job_type || 'BULK',
                updated_at: new Date(),
                // TAFSD-547 columns are written only by jobs that use the
                // feature, so an ordinary job never depends on the migration.
                ...(dto.hold_back_arrears || opts.sourceJobId
                    ? {
                        hold_back_arrears: dto.hold_back_arrears ?? false,
                        pay_immediately_custom_dates: dto.pay_immediately_custom_dates ?? false,
                        is_revised: dto.is_revised ?? false,
                        ...(opts.sourceJobId ? { source_job_id: opts.sourceJobId } : {}),
                    }
                    : {}),
                // TAFSD-729: written only by Run jobs, like the 547 columns above.
                ...(voucherRunId != null ? { voucher_run_id: voucherRunId } : {}),
            },
        });

        // 2. Fire-and-forget async pipeline (no external queue needed)
        const auditParentId = await this.auditLogs.log({
            entity_type: 'BULK_VOUCHER',
            entity_id: String(job.id),
            action: 'CREATED',
            changed_by: createdBy || 'system',
            note: [
                `Bulk voucher job #${job.id} started.`,
                `Students=${dto.student_ccs.length}`,
                `Period=${dto.fee_date_from}→${dto.fee_date_to}`,
                `Total items=${totalCount}`,
                `Academic year=${academicYear}`,
                `Instant parent notification=${dto.send_notification === false ? 'No' : 'Yes'}`,
                `Hold for release=${dto.hold_for_release ? 'Yes' : 'No'}`,
                ...(dto.hold_back_arrears ? ['Hold back students with arrears=Yes'] : []),
                ...(opts.sourceJobId ? [`Issues the students held back by job #${opts.sourceJobId}`] : []),
                ...(voucherRunId != null ? [`Voucher Run #${voucherRunId}`] : []),
            ].join(' | '),
        });

        setImmediate(() =>
            this.processJob(job.id, dto, feeDates, createdBy, createdByDisplayName, auditParentId),
        );

        return { job_id: job.id };
    }

    /**
     * A job created against specific students (`student_ccs`, the only path
     * `startJob` supports) may carry no campus_ids label at all — in that
     * case scope falls back to "you started it, or you're unrestricted"
     * rather than blocking every viewer. When campus_ids IS present, the
     * caller must be able to see every one of them.
     */
    private canSeeJob(user: IJwtStaffPayload, job: { campus_ids: number[]; created_by: string }): boolean {
        if (this.scope.isExempt(user)) return true;
        if (job.campus_ids.length > 0) {
            return job.campus_ids.every((id) => {
                try {
                    this.scope.assertCampus(user, id);
                    return true;
                } catch {
                    return false;
                }
            });
        }
        return job.created_by === (user.username ?? user.sub);
    }

    // ── Job Status ──────────────────────────────────────────────────────────

    async getJobStatus(jobId: number, user: IJwtStaffPayload) {
        let job: any;
        try {
            job = await this.prisma.bulk_voucher_jobs.findUnique({
                where: { id: jobId },
                select: {
                    id: true,
                    status: true,
                    phase: true,
                    pdf_rendered_count: true,
                    total_count: true,
                    success_count: true,
                    skip_count: true,
                    fail_count: true,
                    merged_pdf_url: true,
                    created_at: true,
                    updated_at: true,
                    created_by: true,
                    campus_ids: true,
                    class_ids: true,
                    section_ids: true,
                    report: true,
                    ...JOB_SETTINGS_SELECT,
                    // TAFSD-547 (defensive fallback below until the migration lands)
                    hold_back_arrears: true,
                    held_back_count: true,
                    pay_immediately_custom_dates: true,
                    is_revised: true,
                    source_job_id: true,
                    follow_up_jobs: {
                        select: { id: true, status: true, created_at: true },
                        orderBy: { id: 'asc' },
                    },
                },
            });
        } catch (err: any) {
            // Defensive read: if phase / pdf_rendered_count do not exist in DB yet
            if (err?.code === 'P2022' || err?.message?.includes('does not exist')) {
                job = await this.prisma.bulk_voucher_jobs.findUnique({
                    where: { id: jobId },
                    select: {
                        id: true,
                        status: true,
                        total_count: true,
                        success_count: true,
                        skip_count: true,
                        fail_count: true,
                        merged_pdf_url: true,
                        created_at: true,
                        updated_at: true,
                        created_by: true,
                        campus_ids: true,
                        class_ids: true,
                        section_ids: true,
                        report: true,
                        ...JOB_SETTINGS_SELECT,
                    },
                });
                if (job) {
                    job.phase = job.status === 'DONE' ? 'DONE' : 'ISSUING';
                    job.pdf_rendered_count = 0;
                    job.hold_back_arrears = false;
                    job.held_back_count = 0;
                    job.source_job_id = null;
                    job.follow_up_jobs = [];
                }
            } else {
                throw err;
            }
        }

        if (!job || !this.canSeeJob(user, job)) {
            throw new NotFoundException(`Job #${jobId} not found.`);
        }

        // Fetch campus names for display
        const campusList = job.campus_ids.length > 0 
            ? await this.prisma.campuses.findMany({
                where: { id: { in: job.campus_ids } },
                select: { id: true, campus_name: true }
              })
            : [];

        // TAFSD-547: a held-back student stands for every month the job would
        // have issued them, so progress counts their items as processed.
        const heldBackItemCount = Array.isArray(job.report)
            ? (job.report as any[])
                .filter((r) => r?.status === HELD_BACK_ARREARS)
                .reduce((n, r) => n + (Number(r.items_held) || 0), 0)
            : 0;

        return { ...job, campuses: campusList, held_back_item_count: heldBackItemCount };
    }

    // ── Job History ─────────────────────────────────────────────────────────

    async listJobs(campusIds: number[] | undefined, user: IJwtStaffPayload) {
        const requestedFilter = campusIds?.length ? { campus_ids: { hasSome: campusIds } } : {};
        const scopeCampuses = this.scope.isExempt(user) ? null : this.scope.scopeOf(user).campuses;
        const scopeFilter = scopeCampuses && scopeCampuses.length > 0
            ? {
                OR: [
                    { campus_ids: { hasSome: scopeCampuses } },
                    { created_by: user.username ?? user.sub },
                ],
            }
            : {};

        try {
            return await this.prisma.bulk_voucher_jobs.findMany({
                where: {
                    ...requestedFilter,
                    ...(Object.keys(scopeFilter).length > 0 ? { AND: [scopeFilter] } : {}),
                },
                orderBy: { created_at: 'desc' },
                take: 50,
                select: {
                    id: true,
                    status: true,
                    phase: true,
                    pdf_rendered_count: true,
                    total_count: true,
                    success_count: true,
                    skip_count: true,
                    fail_count: true,
                    academic_year: true,
                    fee_date_from: true,
                    fee_date_to: true,
                    merged_pdf_url: true,
                    created_at: true,
                    campus_ids: true,
                    report: true,
                    // TAFSD-547 (defensive fallback below until the migration lands)
                    hold_back_arrears: true,
                    held_back_count: true,
                    source_job_id: true,
                },
            });
        } catch (err: any) {
            // Defensive read: fallback without phase / pdf_rendered_count
            if (err?.code === 'P2022' || err?.message?.includes('does not exist')) {
                const legacyJobs = await this.prisma.bulk_voucher_jobs.findMany({
                    where: {
                        ...requestedFilter,
                        ...(Object.keys(scopeFilter).length > 0 ? { AND: [scopeFilter] } : {}),
                    },
                    orderBy: { created_at: 'desc' },
                    take: 50,
                    select: {
                        id: true,
                        status: true,
                        total_count: true,
                        success_count: true,
                        skip_count: true,
                        fail_count: true,
                        academic_year: true,
                        fee_date_from: true,
                        fee_date_to: true,
                        merged_pdf_url: true,
                        created_at: true,
                        campus_ids: true,
                        report: true,
                    },
                });
                return legacyJobs.map((j) => ({
                    ...j,
                    phase: j.status === 'DONE' ? 'DONE' : 'ISSUING',
                    pdf_rendered_count: 0,
                    hold_back_arrears: false,
                    held_back_count: 0,
                    source_job_id: null,
                }));
            }
            throw err;
        }
    }

    /**
     * Fix 4: Deploy gate query. Returns whether any bulk voucher job is currently PROCESSING.
     */
    async getActiveJobs(): Promise<{ active: boolean; count: number; job_ids: number[] }> {
        const activeJobs = await this.prisma.bulk_voucher_jobs.findMany({
            where: { status: 'PROCESSING' },
            select: { id: true },
        });
        return {
            active: activeJobs.length > 0,
            count: activeJobs.length,
            job_ids: activeJobs.map((j) => j.id),
        };
    }

    /**
     * Fix 5: Resume instead of redo.
     * Reruns the same settings with skip_already_issued: true,
     * so only unprocessed students get vouchers.
     */
    async resumeJob(
        jobId: number,
        user: IJwtStaffPayload,
    ): Promise<{ job_id: number; resumed_from: number }> {
        const oldJob = await this.prisma.bulk_voucher_jobs.findUnique({
            where: { id: jobId },
        });

        if (!oldJob || !this.canSeeJob(user, oldJob)) {
            throw new NotFoundException(`Job #${jobId} not found.`);
        }

        if (this.activeJobIds.has(jobId)) {
            throw new BadRequestException(`Job #${jobId} is currently running in this process.`);
        }

        if (oldJob.status === 'DONE' && oldJob.fail_count === 0) {
            throw new BadRequestException(`Job #${jobId} is already completed successfully.`);
        }
        // TAFSD-729: the Run retries its own late issues.
        if (oldJob.job_type === RUN_LATE_JOB_TYPE) {
            throw new BadRequestException(`Job #${jobId} was started by a voucher Run, which retries it on its own.`);
        }

        // If it was left PROCESSING, finalize it as INTERRUPTED first
        if (oldJob.status === 'PROCESSING') {
            await this.finalizeInterruptedJob(
                jobId,
                'Marked INTERRUPTED before resuming.',
            );
        }

        // Collect student CCs from old job's report or campus/class filters
        let studentCcs: number[] = [];
        if (Array.isArray(oldJob.report) && oldJob.report.length > 0) {
            studentCcs = [
                ...new Set(
                    (oldJob.report as any[])
                        .map((r) => r.cc)
                        .filter((cc) => typeof cc === 'number' && cc > 0),
                ),
            ];
        }

        if (studentCcs.length === 0) {
            const students = await this.prisma.students.findMany({
                where: {
                    deleted_at: null,
                    status: 'ENROLLED',
                    ...(oldJob.campus_ids.length ? { campus_id: { in: oldJob.campus_ids } } : {}),
                    ...(oldJob.class_ids.length ? { class_id: { in: oldJob.class_ids } } : {}),
                    ...(oldJob.section_ids.length ? { section_id: { in: oldJob.section_ids } } : {}),
                },
                select: { cc: true },
            });
            studentCcs = students.map((s) => s.cc);
        }

        if (studentCcs.length === 0) {
            throw new BadRequestException('Could not determine candidate students to resume.');
        }

        const dateFromStr = oldJob.fee_date_from.toISOString().slice(0, 10);
        const dateToStr = oldJob.fee_date_to.toISOString().slice(0, 10);
        const issueDateStr = oldJob.issue_date.toISOString().slice(0, 10);
        const dueDateStr = oldJob.due_date.toISOString().slice(0, 10);
        const validityDateStr = oldJob.validity_date
            ? oldJob.validity_date.toISOString().slice(0, 10)
            : undefined;

        const dto: StartBulkJobDto = {
            student_ccs: studentCcs,
            campus_ids: oldJob.campus_ids,
            class_ids: oldJob.class_ids,
            section_ids: oldJob.section_ids,
            academic_year: oldJob.academic_year,
            fee_date_from: dateFromStr,
            fee_date_to: dateToStr,
            issue_date: issueDateStr,
            due_date: dueDateStr,
            validity_date: validityDateStr,
            bank_account_id: oldJob.bank_account_id,
            skip_already_issued: true, // Crucial: avoid re-issuing and avoid double notifications
            apply_late_fee: oldJob.apply_late_fee,
            late_fee_amount: oldJob.late_fee_amount,
            waive_surcharge: oldJob.waive_surcharge,
            send_notification: oldJob.send_notification,
            hold_for_release: oldJob.hold_for_release,
            job_type: oldJob.job_type,
            // TAFSD-547: a resumed job keeps holding back students with arrears,
            // and a resumed follow-up still points at the job it follows up.
            ...(oldJob.hold_back_arrears || oldJob.source_job_id
                ? {
                    hold_back_arrears: oldJob.hold_back_arrears,
                    pay_immediately_custom_dates: oldJob.pay_immediately_custom_dates,
                    is_revised: oldJob.is_revised,
                }
                : {}),
            ...((oldJob as any).voucher_run_id != null ? { voucher_run_id: (oldJob as any).voucher_run_id } : {}),
        };

        const createdBy = user.username ?? user.sub;
        const result = await this.startJob(dto, createdBy, user.fullName, user, {
            sourceJobId: oldJob.source_job_id ?? undefined,
        });

        await this.auditLogs.log({
            entity_type: 'BULK_VOUCHER',
            entity_id: String(result.job_id),
            action: 'CREATED',
            changed_by: createdBy,
            note: `Resumed bulk voucher job #${result.job_id} from interrupted job #${jobId} (skip_already_issued=true).`,
        });

        return { job_id: result.job_id, resumed_from: jobId };
    }

    /**
     * TAFSD-547: start a new job for the students `sourceJobId` held back for
     * arrears, with the settings in `dto` (the webapp prefills the original
     * job's). The new job records `source_job_id`, so both jobs show the link.
     *
     * - Only students the original job reported HELD_BACK_ARREARS; `student_ccs`
     *   can narrow that list, never widen it.
     * - Every one must be in the caller's scope (startJob refuses otherwise).
     * - `skip_already_issued` is forced on: a student issued since the original
     *   job ran is reported SKIPPED ("Voucher already issued ..."), and create()'s
     *   one-live-voucher-per-head check (TAFSD-511) still stands behind that.
     * - `hold_back_arrears` defaults off, since the point is to issue them.
     */
    async startHeldBackJob(
        sourceJobId: number,
        dto: StartHeldBackJobDto,
        user: IJwtStaffPayload,
    ): Promise<{ job_id: number; source_job_id: number; student_count: number }> {
        const source = await this.prisma.bulk_voucher_jobs.findUnique({
            where: { id: sourceJobId },
        });
        if (!source || !this.canSeeJob(user, source)) {
            throw new NotFoundException(`Job #${sourceJobId} not found.`);
        }
        if (!FINISHED_JOB_STATUSES.includes(source.status) || this.activeJobIds.has(sourceJobId)) {
            throw new BadRequestException(`Job #${sourceJobId} has not finished yet.`);
        }

        // TAFSD-729: a Run's held students are issued by the Run when they pay.
        if ((source as any).voucher_run_id != null) {
            throw new BadRequestException(
                `Job #${sourceJobId} belongs to a voucher Run. Its held students get their voucher automatically once they clear their dues.`,
            );
        }

        const heldBack = heldBackCcs(source.report);
        if (heldBack.length === 0) {
            throw new BadRequestException(`Job #${sourceJobId} held back no students.`);
        }

        let studentCcs = heldBack;
        if (dto.student_ccs?.length) {
            const allowed = new Set(heldBack);
            const extra = dto.student_ccs.filter((cc) => !allowed.has(cc));
            if (extra.length > 0) {
                throw new BadRequestException(
                    `Job #${sourceJobId} did not hold back student CC ${[...new Set(extra)].join(', ')}.`,
                );
            }
            const wanted = new Set(dto.student_ccs);
            studentCcs = heldBack.filter((cc) => wanted.has(cc));
        }

        const startDto: StartBulkJobDto = {
            ...dto,
            campus_ids: dto.campus_ids ?? (dto.campus_id ? undefined : source.campus_ids),
            class_ids: dto.class_ids ?? (dto.class_id ? undefined : source.class_ids),
            section_ids: dto.section_ids ?? (dto.section_id ? undefined : source.section_ids),
            skip_already_issued: true,
            hold_back_arrears: dto.hold_back_arrears ?? false,
            student_ccs: studentCcs,
        };

        const createdBy = user.username ?? user.sub;
        const result = await this.startJob(startDto, createdBy, user.fullName, user, {
            sourceJobId,
        });
        return { job_id: result.job_id, source_job_id: sourceJobId, student_count: studentCcs.length };
    }

    /**
     * TAFSD-729: write one chunk's outcomes to the job's voucher Run. A Run job
     * records who it issued (GOOD) and who it held (HELD); a RUN_LATE job
     * records whether the paid-up student got their voucher. Never fatal: the
     * vouchers are already issued, and the Run's sweep re-derives what it needs.
     */
    private async recordRunChunk(
        jobId: number,
        dto: StartBulkJobDto,
        held: Array<{ cc: number; arrears: number }>,
        issued: Array<{ cc: number; voucherId: number }>,
        notIssued: Array<{ cc: number; error: string }>,
    ): Promise<void> {
        const runId = dto.voucher_run_id!;
        try {
            if (dto.job_type === RUN_LATE_JOB_TYPE) {
                for (const r of issued) await recordRunLateOutcome(this.prisma, jobId, r.cc, { voucherId: r.voucherId });
                for (const r of notIssued) await recordRunLateOutcome(this.prisma, jobId, r.cc, { error: r.error });
                return;
            }
            for (const r of held) await recordRunHeld(this.prisma, runId, jobId, r.cc, r.arrears);
            for (const r of issued) await recordRunGood(this.prisma, runId, jobId, r.cc, r.voucherId);
        } catch (err) {
            this.logger.error(`[Job #${jobId}] Could not record Run #${runId} outcomes: ${(err as Error).message}`);
        }
    }

    // ── Async Pipeline ──────────────────────────────────────────────────────

    private async processJob(
        jobId: number,
        dto: StartBulkJobDto,
        expectedFeeDates: string[],
        createdBy: string,
        createdByDisplayName?: string,
        auditParentId?: number | null,
    ) {
        this.activeJobIds.add(jobId);
        const jobReport: any[] = [];
        const academicYear = dto.academic_year || deriveAcademicYear(dto.fee_date_to);
        const generatedByName =
            (await this.vouchersService.resolveGeneratedByName(createdBy)) ??
            createdByDisplayName;
        this.logger.log(
            `[Job #${jobId}] Starting: ${dto.student_ccs.length} students × ${expectedFeeDates.length} month(s).`,
        );

        try {
            await this.updateJobDefensively(jobId, {
                status: 'PROCESSING',
                phase: 'ISSUING',
                pdf_rendered_count: 0,
            });
        } catch (err) {
            this.activeJobIds.delete(jobId);
            this.logger.error(`[Job #${jobId}] Failed to mark PROCESSING: ${(err as Error).message}`);
            return;
        }

        let successCount = 0;
        let failCountTotal = 0;
        let skipCountTotal = 0;
        // TAFSD-547: students held back because they owe arrears.
        const holdBackArrears = dto.hold_back_arrears === true;
        let heldBackTotal = 0;

        // Per-step timing collectors (ms) — filled by processWorkItem.
        const timings = {
            arrears: [] as number[],
            create: [] as number[],
            total: [] as number[],
        };

        // Phase B: survivor voucher IDs (one per student) and notification queue.
        const survivorVoucherIds: number[] = [];
        const notifQueue: number[] = [];

        try {
            // Students are processed concurrently; one student's own months are NOT.
            // Each student can hold two connections at once (its transaction plus
            // a lookup outside it), and two are left for the rest of the app.
            // Running more students than the pool fits timed out 753 of 1049
            // items in job #159 (pool of 5, batch of 10).
            const connectionLimit = Number(this.prisma.connectionLimit) || 5;
            const STUDENT_BATCH_SIZE = Math.max(
                1,
                Math.min(10, Math.floor((connectionLimit - 2) / 2)),
            );
            // Phase B PDF concurrency: saturate the Piscina pool (2 threads by
            // default) without stacking CPU pressure on top of Phase A.
            const PDF_CONCURRENCY = Math.max(
                1,
                Number(process.env.BULK_PDF_CONCURRENCY) || 2,
            );
            this.logger.log(
                `[Job #${jobId}] Processing ${STUDENT_BATCH_SIZE} students at a time (connection_limit=${connectionLimit}). PDF_CONCURRENCY=${PDF_CONCURRENCY}.`,
            );

            const campusIds = dto.campus_ids || (dto.campus_id ? [dto.campus_id] : []);
            const classIds = dto.class_ids || (dto.class_id ? [dto.class_id] : []);
            const sectionIds = dto.section_ids || (dto.section_id ? [dto.section_id] : []);

            const skipAlreadyIssued = dto.skip_already_issued ?? true;
            const { studentRecords, matchingFees, existingVouchers } = await this.bulkLogic.fetchBaseData({
                campus_ids: campusIds,
                class_ids: classIds,
                section_ids: sectionIds,
                fee_date_from: dto.fee_date_from,
                fee_date_to: dto.fee_date_to,
                student_ccs: dto.student_ccs,
                include_statuses: skipAlreadyIssued ? ['NOT_ISSUED'] : ['NOT_ISSUED', 'ISSUED'],
            });

            // ── PHASE 2: BUILD WORK ITEMS + RESOLVE SKIPS (no DB calls) ─────────
            const { workItems, skips } = this.bulkLogic.resolveWorkItems({
                studentRecords,
                matchingFees,
                existingVouchers,
                fee_date_from: dto.fee_date_from,
                fee_date_to: dto.fee_date_to,
                expectedFeeDates,
                skipAlreadyIssued: skipAlreadyIssued,
                academic_year_override: dto.academic_year,
            });

            // TAFSD-547: a "new voucher was split off" note belongs to a work item,
            // so with hold-back on it waits until that student is actually issued.
            // A held-back student gets no voucher, and the note would be false.
            const deferredSkipsByCc = new Map<number, typeof skips>();
            let upfrontSkips = skips;
            if (holdBackArrears) {
                const workItemKeys = new Set(workItems.map((w) => `${w.cc}|${w.dateStr}`));
                upfrontSkips = [];
                for (const sk of skips) {
                    if (sk.partially_paid && workItemKeys.has(`${sk.cc}|${sk.dateStr}`)) {
                        if (!deferredSkipsByCc.has(sk.cc)) deferredSkipsByCc.set(sk.cc, []);
                        deferredSkipsByCc.get(sk.cc)!.push(sk);
                    } else {
                        upfrontSkips.push(sk);
                    }
                }
            }
            const skipReportRow = (s: (typeof skips)[number]) => ({
                cc: s.cc,
                student_name: s.student_name,
                status: s.status,
                reason: s.reason,
                ...(s.partially_paid ? { partially_paid: true } : {}),
            });

            skipCountTotal = upfrontSkips.length;
            jobReport.push(...upfrontSkips.map(skipReportRow));

            // Fix 3: Persist skips and initial report immediately
            if (skipCountTotal > 0) {
                await this.updateJobDefensively(jobId, {
                    skip_count: skipCountTotal,
                    report: jobReport as any,
                });
            }

            this.logger.log(
                `[Job #${jobId}] ${workItems.length} items to process, ${skipCountTotal} skipped upfront.`,
            );

            // ── PHASE A PREFETCH: one arrear query for all students ───────────────
            const allStudentIds = [...new Set(workItems.map((w) => w.cc))];
            const allArrearRows = allStudentIds.length > 0
                ? await this.prisma.student_fees.findMany({
                    where: {
                        student_id: { in: allStudentIds },
                        fee_date: { lt: new Date(dto.fee_date_from) },
                        status: { notIn: ['PAID', 'DISCOUNT', 'WAIVED'] as any[] },
                        is_arrear_surcharge: false,
                        is_discount: false,
                    },
                    include: { fee_types: true },
                    orderBy: { fee_date: 'asc' },
                })
                : [];

            const arrearsByStudent = new Map<number, typeof allArrearRows>();
            for (const row of allArrearRows) {
                if (!arrearsByStudent.has(row.student_id)) arrearsByStudent.set(row.student_id, []);
                arrearsByStudent.get(row.student_id)!.push(row);
            }
            this.logger.log(
                `[Job #${jobId}] Prefetched ${allArrearRows.length} arrear rows for ${allStudentIds.length} students.`,
            );

            // ── PHASE A: DB-ONLY ISSUANCE ─────────────────────────────────────────
            const itemsByStudent = new Map<number, any[]>();
            for (const item of workItems) {
                if (!itemsByStudent.has(item.cc)) itemsByStudent.set(item.cc, []);
                itemsByStudent.get(item.cc)!.push(item);
            }
            const studentGroups = [...itemsByStudent.values()];

            // TAFSD-547: campus names for the held-back rows of the report.
            const campusNameById = new Map<number, string>();
            if (holdBackArrears && studentRecords.length > 0) {
                const campusIdsInJob = [
                    ...new Set(studentRecords.map((s) => s.campus_id).filter((id): id is number => id != null)),
                ];
                const campusRows = await this.prisma.campuses.findMany({
                    where: { id: { in: campusIdsInJob } },
                    select: { id: true, campus_name: true },
                });
                for (const c of campusRows) campusNameById.set(c.id, c.campus_name);
            }

            for (let i = 0; i < studentGroups.length; i += STUDENT_BATCH_SIZE) {
                // Fix 2: Check SIGTERM shutdown between batches
                if (this.isShuttingDown) {
                    this.logger.warn(`[Job #${jobId}] Server shutdown in progress. Halting Phase A batch processing.`);
                    await this.finalizeInterruptedJob(jobId, 'Job halted during Phase A due to process shutdown (SIGTERM).');
                    return;
                }

                const groupChunk = studentGroups.slice(i, i + STUDENT_BATCH_SIZE);

                const chunkOutcomes = await Promise.all(
                    groupChunk.map(async (studentItems) => {
                        const perItem: Array<{
                            workItem: any;
                            outcome: 'SUCCESS' | 'SKIPPED' | 'FAILED';
                            value?: { voucher_id: number };
                            error?: string;
                        }> = [];

                        // TAFSD-547: hold back a student who owes arrears. Arrears
                        // come only from computeArrears, as of the fee date of the
                        // first voucher this job would issue them (their work items
                        // run in fee-date order), and are read just before issuing.
                        if (holdBackArrears) {
                            const first = studentItems[0];
                            try {
                                const arrears = await this.vouchersService.computeArrears(
                                    first.cc,
                                    new Date(first.dateStr),
                                    false,
                                );
                                if (arrears.total_arrears > 0) {
                                    return {
                                        perItem,
                                        heldBack: heldBackReportRow(
                                            first.student,
                                            campusNameById.get(first.student.campus_id) ?? null,
                                            arrears,
                                            first.dateStr,
                                            studentItems.length,
                                        ),
                                    };
                                }
                            } catch (err) {
                                // The caller asked not to bill students with arrears;
                                // if that can't be checked, issue nothing to them.
                                const errorMsg = `Arrears check failed, no voucher issued: ${String((err as any)?.message ?? err)}`;
                                this.logger.error(`[Job #${jobId}] cc ${first.cc}: ${errorMsg}`);
                                for (const workItem of studentItems) {
                                    perItem.push({ workItem, outcome: 'FAILED', error: errorMsg });
                                }
                                return { perItem, heldBack: null };
                            }
                        }

                        for (const workItem of studentItems) {
                            try {
                                const value = await this.processWorkItem(
                                    workItem,
                                    dto,
                                    createdBy,
                                    arrearsByStudent.get(workItem.cc) ?? [],
                                    auditParentId,
                                    jobId,
                                    timings,
                                );
                                perItem.push({ workItem, outcome: 'SUCCESS', value });
                            } catch (err) {
                                const errorMsg = String((err as any)?.message ?? err);
                                if (
                                    errorMsg.includes('already fully paid') ||
                                    errorMsg.includes('No voucher needed')
                                ) {
                                    perItem.push({ workItem, outcome: 'SKIPPED', error: errorMsg });
                                } else {
                                    this.logger.error(
                                        `[Job #${jobId}] Work item failed (cc ${workItem.cc}, ${workItem.dateStr}): ${errorMsg}`,
                                    );
                                    perItem.push({ workItem, outcome: 'FAILED', error: errorMsg });
                                }
                            }
                        }
                        return { perItem, heldBack: null };
                    }),
                );

                let chunkSuccess = 0;
                let chunkFail = 0;
                let chunkSkip = 0;
                let chunkHeldBack = 0;
                // TAFSD-729: what this chunk means for the job's voucher Run.
                const runHeld: Array<{ cc: number; arrears: number }> = [];
                const runIssued: Array<{ cc: number; voucherId: number }> = [];
                const runNotIssued: Array<{ cc: number; error: string }> = [];

                for (const { perItem, heldBack } of chunkOutcomes) {
                    if (heldBack) {
                        chunkHeldBack++;
                        heldBackTotal++;
                        jobReport.push(heldBack);
                        runHeld.push({ cc: Number(heldBack.cc), arrears: Number(heldBack.arrears_amount) || 0 });
                        continue;
                    }
                    if (perItem.length > 0) {
                        const winners = perItem.filter((r) => r.outcome === 'SUCCESS');
                        const cc = perItem[0].workItem.cc;
                        if (winners.length > 0) {
                            runIssued.push({ cc, voucherId: winners[winners.length - 1].value!.voucher_id });
                        } else {
                            const failed = perItem.find((r) => r.outcome === 'FAILED');
                            runNotIssued.push({ cc, error: failed?.error ?? perItem[0].error ?? 'No voucher was issued.' });
                        }
                    }
                    if (holdBackArrears && perItem.length > 0) {
                        const deferred = deferredSkipsByCc.get(perItem[0].workItem.cc) ?? [];
                        chunkSkip += deferred.length;
                        skipCountTotal += deferred.length;
                        jobReport.push(...deferred.map(skipReportRow));
                    }
                    const successes = perItem.filter((r) => r.outcome === 'SUCCESS');
                    const survivor = successes.length > 0 ? successes[successes.length - 1] : null;

                    for (const r of perItem) {
                        const { workItem } = r;
                        if (r.outcome === 'SUCCESS' && r === survivor) {
                            survivorVoucherIds.push(r.value!.voucher_id);
                            if (dto.send_notification !== false && !dto.hold_for_release) {
                                notifQueue.push(r.value!.voucher_id);
                            }
                            chunkSuccess++;
                            successCount++;
                            jobReport.push({
                                cc: workItem.cc,
                                student_name: workItem.student.full_name,
                                voucher_id: r.value!.voucher_id,
                                status: 'SUCCESS',
                                ...(successes.length > 1
                                    ? { reason: `Single voucher covering ${successes.length} month(s) in range — earlier months folded in and superseded.` }
                                    : {}),
                                ...(workItem.splitFromPartiallyPaid
                                    ? { reason: 'Split from a partially-paid period — new voucher created for the remaining unpaid fee heads only.', split_from_partially_paid: true }
                                    : {}),
                            });
                        } else if (r.outcome === 'SUCCESS') {
                            chunkSkip++;
                            skipCountTotal++;
                            jobReport.push({
                                cc: workItem.cc,
                                student_name: workItem.student.full_name,
                                voucher_id: r.value!.voucher_id,
                                status: 'SKIPPED',
                                reason: `Folded into voucher #${survivor!.value!.voucher_id} for ${survivor!.workItem.dateStr} (later month in the same range).`,
                            });
                        } else if (r.outcome === 'SKIPPED') {
                            chunkSkip++;
                            skipCountTotal++;
                            jobReport.push({
                                cc: workItem.cc,
                                student_name: workItem.student.full_name,
                                status: 'SKIPPED',
                                reason: 'All fee heads for this period are already fully paid',
                            });
                        } else {
                            chunkFail++;
                            failCountTotal++;
                            jobReport.push({
                                cc: workItem.cc,
                                student_name: workItem.student.full_name,
                                status: 'FAILED',
                                error: r.error,
                            });
                        }
                    }
                }

                if (dto.voucher_run_id != null) {
                    await this.recordRunChunk(jobId, dto, runHeld, runIssued, runNotIssued);
                }

                // Fix 3: Persist report rows alongside counter updates on every batch
                await this.updateJobDefensively(jobId, {
                    ...(chunkSuccess > 0 ? { success_count: { increment: chunkSuccess } } : {}),
                    ...(chunkFail > 0 ? { fail_count: { increment: chunkFail } } : {}),
                    ...(chunkSkip > 0 ? { skip_count: { increment: chunkSkip } } : {}),
                    ...(chunkHeldBack > 0 ? { held_back_count: { increment: chunkHeldBack } } : {}),
                    report: jobReport as any,
                });

                this.logger.log(
                    `[Job #${jobId}] Phase A batch ${Math.floor(i / STUDENT_BATCH_SIZE) + 1}/${Math.ceil(studentGroups.length / STUDENT_BATCH_SIZE)}: ${chunkSuccess} ok, ${chunkFail} failed, ${chunkSkip} skipped/folded` +
                    (holdBackArrears ? `, ${chunkHeldBack} held back for arrears` : ''),
                );
            }

            // ── TIMING SUMMARY ────────────────────────────────────────────────────
            if (timings.total.length > 0) {
                const sortedArrears = [...timings.arrears].sort((a, b) => a - b);
                const sortedCreate  = [...timings.create].sort((a, b) => a - b);
                const sortedTotal   = [...timings.total].sort((a, b) => a - b);
                this.logger.log(
                    `[Job #${jobId}] Phase A timing (${timings.total.length} items): ` +
                    `arrears p50/p95=${percentile(sortedArrears, 0.5)}/${percentile(sortedArrears, 0.95)}ms ` +
                    `create p50/p95=${percentile(sortedCreate, 0.5)}/${percentile(sortedCreate, 0.95)}ms ` +
                    `total p50/p95=${percentile(sortedTotal, 0.5)}/${percentile(sortedTotal, 0.95)}ms`,
                );
            }

            // ── PHASE B: NOTIFICATIONS ────────────────────────────────────────────
            if (this.isShuttingDown) {
                this.logger.warn(`[Job #${jobId}] Server shutdown in progress. Halting before notifications.`);
                await this.finalizeInterruptedJob(jobId, 'Job halted before notifications due to process shutdown (SIGTERM).');
                return;
            }

            if (notifQueue.length > 0) {
                const NOTIF_BATCH = 20;
                this.logger.log(`[Job #${jobId}] Sending ${notifQueue.length} notifications in batches of ${NOTIF_BATCH}.`);
                for (let i = 0; i < notifQueue.length; i += NOTIF_BATCH) {
                    await Promise.all(
                        notifQueue.slice(i, i + NOTIF_BATCH).map((voucherId) =>
                            this.voucherNotification
                                .sendVoucherIssuedNotification(voucherId)
                                .catch((e: Error) =>
                                    this.logger.warn(
                                        `[Job #${jobId}] Notification failed for voucher ${voucherId}: ${e.message}`,
                                    ),
                                ),
                        ),
                    );
                }
            }

            // ── PHASE B: PDF RENDER + INCREMENTAL MERGE ──────────────────────────
            let mergedPdfUrl: string | null = null;
            if (survivorVoucherIds.length > 0) {
                try {
                    // Fix 1: Transition phase to RENDERING
                    await this.updateJobDefensively(jobId, {
                        phase: 'RENDERING',
                        pdf_rendered_count: 0,
                    });

                    this.logger.log(
                        `[Job #${jobId}] Phase B: rendering and merging ${survivorVoucherIds.length} PDFs (concurrency=${PDF_CONCURRENCY}).`,
                    );
                    const mergedPdf = await PDFDocument.create();
                    const pdfTimings: number[] = [];
                    let pdfRenderedCount = 0;

                    for (let i = 0; i < survivorVoucherIds.length; i += PDF_CONCURRENCY) {
                        if (this.isShuttingDown) {
                            this.logger.warn(`[Job #${jobId}] Server shutdown in progress. Halting Phase B PDF rendering.`);
                            await this.finalizeInterruptedJob(jobId, 'Job halted during PDF rendering due to process shutdown (SIGTERM).');
                            return;
                        }

                        const slice = survivorVoucherIds.slice(i, i + PDF_CONCURRENCY);
                        const results = await Promise.all(
                            slice.map(async (voucherId) => {
                                const t0 = process.hrtime.bigint();
                                try {
                                    const r = await this.vouchersService.generatePdfBuffer(
                                        voucherId,
                                        false,
                                        generatedByName,
                                    );
                                    pdfTimings.push(nsToMs(process.hrtime.bigint() - t0));
                                    // Back-fill pdf_url into the job report for this voucher.
                                    const entry = jobReport.find(
                                        (e: any) => e.voucher_id === voucherId && e.status === 'SUCCESS',
                                    );
                                    if (entry) entry.pdf_url = r.url;
                                    return r.buffer;
                                } catch (pdfErr) {
                                    this.logger.error(
                                        `[Job #${jobId}] PDF render failed for voucher ${voucherId}: ${(pdfErr as Error).message}`,
                                    );
                                    return null;
                                }
                            }),
                        );

                        for (const buf of results) {
                            if (!buf) continue;
                            const doc = await PDFDocument.load(buf);
                            const pages = await mergedPdf.copyPages(doc, doc.getPageIndices());
                            pages.forEach((p) => mergedPdf.addPage(p));
                        }

                        // Fix 1 & 3: Update pdf_rendered_count and persist report progressively
                        pdfRenderedCount += results.filter((b) => b !== null).length;
                        await this.updateJobDefensively(jobId, {
                            pdf_rendered_count: pdfRenderedCount,
                            report: jobReport as any,
                        });
                    }

                    if (pdfTimings.length > 0) {
                        const sortedPdf = [...pdfTimings].sort((a, b) => a - b);
                        this.logger.log(
                            `[Job #${jobId}] Phase B PDF timing (${pdfTimings.length} items): ` +
                            `p50/p95=${percentile(sortedPdf, 0.5)}/${percentile(sortedPdf, 0.95)}ms`,
                        );
                    }

                    if (mergedPdf.getPageCount() > 0) {
                        // Fix 1: Transition phase to MERGING
                        await this.updateJobDefensively(jobId, {
                            phase: 'MERGING',
                        });

                        const mergedKey = `bulk-vouchers/job-${jobId}-${Date.now()}.pdf`;
                        mergedPdfUrl = await this.storage.upload(
                            mergedKey,
                            Buffer.from(await mergedPdf.save()),
                        );
                    }
                } catch (mergeErr) {
                    this.logger.error(`[Job #${jobId}] Phase B merge failed: ${(mergeErr as Error).message}`);
                }
            }

            const jobWasSuccessful = successCount > 0;
            const hasFailures = failCountTotal > 0;
            let finalStatus: BulkJobStatus = 'DONE';
            if (!jobWasSuccessful && hasFailures) finalStatus = 'FAILED';
            else if (hasFailures) finalStatus = 'PARTIAL_FAILURE';

            await this.updateJobDefensively(jobId, {
                status: finalStatus,
                phase: 'DONE',
                merged_pdf_url: mergedPdfUrl,
                report: jobReport as any,
            });

            this.logger.log(
                `[Job #${jobId}] Complete → status=${finalStatus} success=${successCount} skip=${skipCountTotal} fail=${failCountTotal}` +
                (holdBackArrears ? ` held_back=${heldBackTotal}` : ''),
            );

            await this.auditLogs.log({
                entity_type: 'BULK_VOUCHER',
                entity_id: String(jobId),
                action: 'UPDATED',
                field: 'status',
                new_value: finalStatus,
                changed_by: createdBy || 'system',
                parent_id: auditParentId ?? null,
                note: [
                    `Bulk voucher job #${jobId} completed with status ${finalStatus}.`,
                    `Success=${successCount}`,
                    `Skip=${skipCountTotal}`,
                    `Fail=${failCountTotal}`,
                    ...(holdBackArrears ? [`Held back for arrears=${heldBackTotal}`] : []),
                    `Period=${dto.fee_date_from}→${dto.fee_date_to}`,
                ].join(' | '),
            });
        } catch (fatalError) {
            this.logger.error(`[Job #${jobId}] Fatal error in job processing: ${(fatalError as Error).message}`, (fatalError as Error).stack);
            
            const jobWasSuccessful = successCount > 0;
            let finalStatus: BulkJobStatus = 'FAILED';
            if (jobWasSuccessful) finalStatus = 'PARTIAL_FAILURE';

            await this.updateJobDefensively(jobId, {
                status: finalStatus,
                phase: 'FAILED',
                report: [
                    ...jobReport,
                    {
                        status: 'FAILED',
                        error: `Fatal system error: ${(fatalError as Error).message}`,
                    },
                ] as any,
            });

            await this.auditLogs.log({
                entity_type: 'BULK_VOUCHER',
                entity_id: String(jobId),
                action: 'UPDATED',
                field: 'status',
                new_value: finalStatus,
                changed_by: createdBy || 'system',
                parent_id: auditParentId ?? null,
                note: [
                    `Bulk voucher job #${jobId} ended with status ${finalStatus} after fatal error.`,
                    `Success=${successCount}`,
                    `Skip=${skipCountTotal}`,
                    `Fail=${failCountTotal}`,
                    `Period=${dto.fee_date_from}→${dto.fee_date_to}`,
                    `Error=${(fatalError as Error).message}`,
                ].join(' | '),
            });
        } finally {
            this.activeJobIds.delete(jobId);
        }
    }

    // ── Per-item worker (Phase A — DB only) ──────────────────────────────────
    //
    // PDF rendering has been moved to Phase B so Phase A can run at full DB
    // concurrency. Notifications are also deferred — they are sent in bulk after
    // Phase A by processJob.

    private async processWorkItem(
        item: { cc: number; dateStr: string; fees: any[]; student: any; academicYear: string; splitFromPartiallyPaid?: boolean },
        dto: StartBulkJobDto,
        createdBy: string,
        prefetchedArrearRows: Array<{
            id: number;
            fee_date: Date | null;
            amount: any;
            amount_before_discount: any;
            amount_paid: any;
            academic_year: string | null;
            target_month: number | null;
            fee_types: { description: string } | null;
            student_id: number;
            is_arrear_surcharge: boolean;
            is_discount: boolean;
        }>,
        auditParentId?: number | null,
        jobId?: number,
        timings?: { arrears: number[]; create: number[]; total: number[] },
    ): Promise<{ voucher_id: number }> {
        const { cc, dateStr, fees: feesForThisVoucher, student } = item;
        const feeDate = new Date(dateStr);
        const t0 = process.hrtime.bigint();

        // Derive arrears in-memory from the prefetched rows instead of hitting DB.
        // Only rows strictly before this fee_date qualify — mirror computeArrears WHERE.
        const eligibleRows = prefetchedArrearRows.filter(
            (r) => r.fee_date !== null && r.fee_date < feeDate,
        );
        const arrearsResult = VouchersService.deriveArrearsFromPrefetchedRows(
            eligibleRows,
            dto.waive_surcharge ?? false,
        );
        const tArrears = process.hrtime.bigint();

        const arrearFeeIds = arrearsResult.arrear_fee_ids ?? [];
        const arrearFeeLines = (arrearsResult.rows ?? [])
            .filter((r) => !r.isSurcharge)
            .map((r) => ({ student_fee_id: r.student_fee_id, discount_amount: 0, discount_label: '' }));

        const currentFeeLines = feesForThisVoucher.map((f: any) => {
            const gross = Math.max(Number(f.amount_before_discount || 0), Number(f.amount || 0));
            const net = Number(f.amount || 0);
            return {
                student_fee_id: f.id,
                discount_amount: Math.max(0, gross - net),
                discount_label: gross > net ? 'Discount' : '',
            };
        });

        const voucher = await this.vouchersService.create({
            student_id: cc,
            campus_id: student.campus_id!,
            class_id: student.class_id!,
            section_id: student.section_id ?? undefined,
            bank_account_id: dto.bank_account_id,
            issue_date: dto.issue_date,
            due_date: dto.due_date,
            validity_date: dto.validity_date,
            pay_immediately_custom_dates: dto.pay_immediately_custom_dates ?? false,
            is_revised: dto.is_revised ?? false,
            late_fee_charge: dto.apply_late_fee ?? true,
            late_fee_amount: dto.late_fee_amount ?? 1000,
            waive_surcharge: dto.waive_surcharge ?? false,
            // Only stamp a waiver author when a waiver is actually being applied —
            // otherwise a charged bulk voucher looks "waived by <operator>" in audit.
            waived_by: (dto.waive_surcharge ?? false) ? createdBy : undefined,
            // Notification is deferred to Phase B bulk send — suppress the per-item
            // in-transaction push so it does not serialize on the hot path.
            send_notification: false,
            requires_release: dto.hold_for_release ?? false,
            academic_year: item.academicYear,
            month: Number(dateStr.slice(5, 7)),
            fee_date: dateStr,
            precedence: 1,
            // arrears + surcharge months are re-derived authoritatively inside
            // create()'s transaction; we only hand it this month's own heads.
            // arrearFeeIds are still prepended so ordering stays arrears-first when
            // create() folds them back in.
            orderedFeeIds: [...arrearFeeIds, ...feesForThisVoucher.map((f: any) => f.id)],
            fee_lines: [...arrearFeeLines, ...currentFeeLines],
        }, undefined, createdBy, auditParentId, jobId);

        const tCreate = process.hrtime.bigint();

        if (timings) {
            const arrearsMs = nsToMs(tArrears - t0);
            const createMs  = nsToMs(tCreate - tArrears);
            const totalMs   = nsToMs(tCreate - t0);
            timings.arrears.push(arrearsMs);
            timings.create.push(createMs);
            timings.total.push(totalMs);
            // Verbose per-item line: useful for spotting outliers, suppress in prod
            // by setting LOG_BULK_ITEM_TIMING=false.
            if (process.env.LOG_BULK_ITEM_TIMING !== 'false') {
                this.logger.debug(
                    `[Job #${jobId ?? '?'}] item cc=${cc} date=${dateStr} arrears=${arrearsMs}ms create=${createMs}ms total=${totalMs}ms`,
                );
            }
        }

        return { voucher_id: voucher.id };
    }
}
