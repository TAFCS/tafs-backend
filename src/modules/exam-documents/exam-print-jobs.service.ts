import { BadRequestException, BeforeApplicationShutdown, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma, type exam_print_jobs } from '@prisma/client';
import { PDFDocument } from 'pdf-lib';
import { PrismaService } from '../../../prisma/prisma.service';
import { ScopeService } from '../../common/scope/scope.service';
import { whereForExamDocuments } from './exam-schedule-scope';
import { StorageService } from '../../common/storage/storage.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { findStudentSearchHits } from '../students/student-search-match';
import type { ExamDocumentFiltersDto, ExamDocumentListQueryDto, ExamPrintJobCreateDto, PrintJobOutput } from './dto/exam-print-jobs.dto';
import { SYSTEM_PREFIX } from './exam-auto-release';
import { DOC_TYPE_LABEL, formatSerial, type ExamDocType } from './exam-document-rules';
import { ExamDocumentsService } from './exam-documents.service';
import { runDocumentCcs, zipEntryName, zipFiles } from './exam-print-zip';

type Staff = IJwtStaffPayload;

/** Most documents one job prints: each page carries a photo, so the merged PDF grows fast. */
export const PRINT_JOB_MAX = 1000;
/** Documents drawn per step; progress is saved after each. */
const CHUNK = 20;
/** Auto-issued documents are issued by "System (…)". */
const AUTO_PREFIX = `${SYSTEM_PREFIX} (`;
const INTERRUPTED_NOTE = 'The server restarted while this job was running. Nothing in it was counted as printed; start it again.';

const DOC_SELECT = {
    id: true,
    schedule_id: true,
    student_id: true,
    doc_type: true,
    serial_no: true,
    campus_id: true,
    class_id: true,
    section_id: true,
    issued_at: true,
    issued_by: true,
    released_at: true,
    print_count: true,
    last_printed_at: true,
    students: { select: { full_name: true, gr_number: true } },
    exam_schedules: { select: { title: true, academic_year: true } },
    classes: { select: { description: true } },
    campuses: { select: { campus_name: true } },
} satisfies Prisma.exam_documentsSelect;

type DocRow = Prisma.exam_documentsGetPayload<{ select: typeof DOC_SELECT }>;

export type PrintOutcome = 'PRINTED' | 'SKIPPED' | 'FAILED';
export interface PrintReportRow {
    document_id: number;
    cc: number | null;
    name: string;
    schedule: string;
    class: string;
    section: string;
    doc_type: string;
    serial: string;
    outcome: PrintOutcome;
    reason: string | null;
}

/** "2026-12-04T09:30" without a zone is Karachi time; a bare date is the start (or, for `end`, the end) of that day. */
export function karachiInstant(v: string, end: boolean): Date {
    const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::(\d{2}))?)?$/.exec(v.trim());
    if (!m) throw new BadRequestException(`Not a date and time: ${v}`);
    const time = m[2] ? `${m[2]}:${m[3] ?? (end ? '59' : '00')}` : end ? '23:59:59' : '00:00:00';
    const d = new Date(`${m[1]}T${time}${end ? '.999' : '.000'}+05:00`);
    if (Number.isNaN(d.getTime())) throw new BadRequestException(`Not a date and time: ${v}`);
    return d;
}

const karachiDmy = (d: Date) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', year: 'numeric' }).format(d);

const karachiDmyHm = (d: Date) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

/**
 * TAFSD-650: a past issue run as the filter shows it: "Run #15 · Mid-Term 2026 · Sr. I – A · 04 Dec 2026, 10:30 · 14 documents".
 * The run number, as on the run's report, tells apart two runs made in the same minute for the same class.
 */
export function runOptionLabel(r: { id: number; label: string; created_at: Date; auto_date: Date | null; issued: number; reprinted: number; exam_schedules: { title: string } }) {
    const n = r.issued + r.reprinted;
    // The day's auto-release report is added to all day: its label already names the day.
    const when = r.auto_date ? '' : karachiDmyHm(r.created_at);
    return [`Run #${r.id}`, r.exam_schedules.title, r.label, when, `${n} document${n === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
}

/** Where a job's output kind is kept: in its filters JSON, so no new column is needed. */
const jobOutput = (filters: unknown): PrintJobOutput => ((filters as { output?: string } | null)?.output === 'ZIP' ? 'ZIP' : 'PDF');

/**
 * TAFSD-661: the Issued documents page. Lists admit cards and statements of entry across
 * schedules, and prints them as a background job that merges them into one PDF, as Bulk
 * Voucher Issuance does: documents printed before are skipped unless asked otherwise, and
 * the report says who was printed, skipped or failed, and why.
 */
@Injectable()
export class ExamPrintJobsService implements OnModuleInit, BeforeApplicationShutdown {
    private readonly logger = new Logger(ExamPrintJobsService.name);
    private shuttingDown = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly scope: ScopeService,
        private readonly storage: StorageService,
        private readonly auditLogs: AuditLogsService,
        private readonly examDocs: ExamDocumentsService,
    ) {}

    async onModuleInit() {
        const stop = () => {
            this.shuttingDown = true;
        };
        process.once('SIGTERM', stop);
        process.once('SIGINT', stop);
        // A job still RUNNING belongs to a process that died. Nothing in it was counted as printed.
        try {
            const { count } = await this.prisma.exam_print_jobs.updateMany({
                where: { status: 'RUNNING' },
                data: { status: 'INTERRUPTED', error: INTERRUPTED_NOTE, finished_at: new Date() },
            });
            if (count) this.logger.warn(`Marked ${count} exam print job(s) left running as INTERRUPTED.`);
        } catch (e) {
            this.logger.error(`Could not recover exam print jobs: ${(e as Error).message}`);
        }
    }

    beforeApplicationShutdown() {
        this.shuttingDown = true;
    }

    private by(user: Staff) {
        return String(user?.username || user?.sub || 'system').slice(0, 100);
    }

    // ─── The list ──────────────────────────────────────────────────────────

    /**
     * TAFSD-691: the person's scope over issued documents: the student where they are today
     * AND the campus / class / section the document was issued in.
     */
    private scoped(user: Staff): Prisma.exam_documentsWhereInput {
        return {
            students: this.scope.whereForStudents(user) as Prisma.studentsWhereInput,
            ...whereForExamDocuments(this.scope.isExempt(user) ? null : this.scope.scopeOf(user)),
        };
    }

    /** The filters as a where clause, inside the person's scope. Null: the search matched nobody. */
    private async where(f: ExamDocumentFiltersDto, user: Staff): Promise<Prisma.exam_documentsWhereInput | null> {
        const and: Prisma.exam_documentsWhereInput[] = [this.scoped(user)];
        if (f.campus_ids?.length) and.push({ campus_id: { in: f.campus_ids } });
        if (f.schedule_ids?.length) and.push({ schedule_id: { in: f.schedule_ids } });
        if (f.class_ids?.length) and.push({ class_id: { in: f.class_ids } });
        if (f.section_ids?.length) and.push({ section_id: { in: f.section_ids } });
        if (f.doc_types?.length) and.push({ doc_type: { in: f.doc_types } });
        // Two-valued filters: both ticked, or neither, is everything.
        if (f.sources?.length === 1) {
            and.push(f.sources[0] === 'AUTO' ? { issued_by: { startsWith: AUTO_PREFIX } } : { NOT: { issued_by: { startsWith: AUTO_PREFIX } } });
        }
        if (f.released?.length === 1) and.push({ released_at: f.released[0] === 'RELEASED' ? { not: null } : null });
        if (f.printed?.length === 1) and.push({ print_count: f.printed[0] === 'PRINTED' ? { gt: 0 } : 0 });
        if (f.issued_from) and.push({ issued_at: { gte: karachiInstant(f.issued_from, false) } });
        if (f.issued_to) and.push({ issued_at: { lte: karachiInstant(f.issued_to, true) } });
        if (f.run_ids?.length) {
            // TAFSD-650: the documents these past issue runs issued or reprinted.
            const runs = await this.prisma.exam_document_runs.findMany({ where: { id: { in: f.run_ids } }, select: { schedule_id: true, students: true } });
            const any = runs.map((r) => ({ schedule_id: r.schedule_id, ccs: runDocumentCcs(r.students) })).filter((r) => r.ccs.length);
            if (!any.length) return null;
            and.push({ OR: any.map((r) => ({ schedule_id: r.schedule_id, student_id: { in: r.ccs } })) });
        }
        if (f.q?.trim()) {
            const ccs = (await findStudentSearchHits(this.prisma, f.q, 500)).map((h) => h.cc);
            if (!ccs.length) return null;
            and.push({ student_id: { in: ccs } });
        }
        return { AND: and };
    }

    private async sectionNames(docs: { section_id: number | null }[]): Promise<Map<number, string>> {
        const ids = [...new Set(docs.map((d) => d.section_id).filter((x): x is number => x != null))];
        if (!ids.length) return new Map();
        const rows = await this.prisma.sections.findMany({ where: { id: { in: ids } }, select: { id: true, description: true } });
        return new Map(rows.map((r) => [r.id, r.description]));
    }

    private row(d: DocRow, sections: Map<number, string>) {
        return {
            id: d.id,
            doc_type: d.doc_type as ExamDocType,
            serial: formatSerial(d.serial_no),
            schedule_id: d.schedule_id,
            schedule_title: d.exam_schedules.title,
            academic_year: d.exam_schedules.academic_year,
            campus_id: d.campus_id,
            campus_name: d.campuses.campus_name,
            class_id: d.class_id,
            class_name: d.classes.description,
            section_id: d.section_id,
            section_name: d.section_id != null ? (sections.get(d.section_id) ?? null) : null,
            cc: d.student_id,
            student_name: d.students.full_name,
            gr_number: d.students.gr_number,
            issued_at: d.issued_at,
            issued_by: d.issued_by,
            auto_issued: d.issued_by.startsWith(AUTO_PREFIX),
            released_at: d.released_at,
            print_count: d.print_count,
            last_printed_at: d.last_printed_at,
        };
    }

    async list(query: ExamDocumentListQueryDto, user: Staff) {
        const page = query.page ?? 1;
        const pageSize = query.page_size ?? 50;
        const where = await this.where(query, user);
        if (!where) return { rows: [], total: 0, already_printed: 0, page, page_size: pageSize };
        const [total, alreadyPrinted, docs] = await Promise.all([
            this.prisma.exam_documents.count({ where }),
            this.prisma.exam_documents.count({ where: { AND: [where, { print_count: { gt: 0 } }] } }),
            this.prisma.exam_documents.findMany({
                where,
                select: DOC_SELECT,
                orderBy: [{ issued_at: 'desc' }, { id: 'desc' }],
                skip: (page - 1) * pageSize,
                take: pageSize,
            }),
        ]);
        const sections = await this.sectionNames(docs);
        return { rows: docs.map((d) => this.row(d, sections)), total, already_printed: alreadyPrinted, page, page_size: pageSize };
    }

    /** The campuses, schedules, classes and sections the person's documents fall in, for the filter lists. */
    async filterOptions(user: Staff) {
        const where: Prisma.exam_documentsWhereInput = this.scoped(user);
        const [campuses, schedules, classes, sections] = await Promise.all([
            this.prisma.exam_documents.groupBy({ by: ['campus_id'], where }),
            this.prisma.exam_documents.groupBy({ by: ['schedule_id'], where }),
            this.prisma.exam_documents.groupBy({ by: ['class_id'], where }),
            this.prisma.exam_documents.groupBy({ by: ['class_id', 'section_id'], where }),
        ]);
        const sectionIds = [...new Set(sections.map((s) => s.section_id).filter((x): x is number => x != null))];
        const [campusRows, scheduleRows, classRows, sectionRows] = await Promise.all([
            this.prisma.campuses.findMany({ where: { id: { in: campuses.map((c) => c.campus_id) } }, select: { id: true, campus_name: true }, orderBy: { campus_name: 'asc' } }),
            this.prisma.exam_schedules.findMany({
                where: { id: { in: schedules.map((s) => s.schedule_id) } },
                select: { id: true, title: true, academic_year: true },
                orderBy: [{ academic_year: 'desc' }, { created_at: 'desc' }],
            }),
            this.prisma.classes.findMany({ where: { id: { in: classes.map((c) => c.class_id) } }, select: { id: true, description: true }, orderBy: { id: 'asc' } }),
            this.prisma.sections.findMany({ where: { id: { in: sectionIds } }, select: { id: true, description: true } }),
        ]);
        const sectionName = new Map(sectionRows.map((s) => [s.id, s.description]));
        const className = new Map(classRows.map((c) => [c.id, c.description]));
        // TAFSD-650: past issue runs on those schedules that produced documents, newest first.
        const runRows = await this.prisma.exam_document_runs.findMany({
            where: { schedule_id: { in: scheduleRows.map((s) => s.id) }, OR: [{ issued: { gt: 0 } }, { reprinted: { gt: 0 } }] },
            select: { id: true, schedule_id: true, label: true, created_at: true, auto_date: true, issued: true, reprinted: true, exam_schedules: { select: { title: true } } },
            orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
            take: 300,
        });
        return {
            runs: runRows.map((r) => ({ id: r.id, schedule_id: r.schedule_id, label: runOptionLabel(r) })),
            campuses: campusRows.map((c) => ({ id: c.id, label: c.campus_name })),
            schedules: scheduleRows.map((s) => ({ id: s.id, label: `${s.title} (${s.academic_year})` })),
            classes: classRows.map((c) => ({ id: c.id, label: c.description })),
            sections: sections
                .filter((s): s is { class_id: number; section_id: number } => s.section_id != null)
                .map((s) => ({ id: s.section_id, class_id: s.class_id, label: `${className.get(s.class_id) ?? ''} – ${sectionName.get(s.section_id) ?? s.section_id}` }))
                .sort((a, b) => a.class_id - b.class_id || a.label.localeCompare(b.label)),
        };
    }

    // ─── Printing ──────────────────────────────────────────────────────────

    private reportRow(d: DocRow, sections: Map<number, string>, outcome: PrintOutcome, reason: string | null): PrintReportRow {
        return {
            document_id: d.id,
            cc: d.student_id,
            name: d.students.full_name,
            schedule: d.exam_schedules.title,
            class: d.classes.description,
            section: d.section_id != null ? (sections.get(d.section_id) ?? '') : '',
            doc_type: DOC_TYPE_LABEL[d.doc_type as ExamDocType] ?? d.doc_type,
            serial: formatSerial(d.serial_no),
            outcome,
            reason,
        };
    }

    private label(dto: ExamPrintJobCreateDto, f: ExamDocumentFiltersDto, runLabel: string | null): string {
        const zip = dto.output === 'ZIP' ? ' (zip, one PDF each)' : '';
        if (dto.mode === 'SELECTED') return `${dto.document_ids?.length ?? 0} selected${zip}`;
        const n = (xs: unknown[] | undefined, one: string, many: string) => (xs?.length ? (xs.length === 1 ? one : `${xs.length} ${many}`) : '');
        const parts = [
            n(f.campus_ids, '1 campus', 'campuses'),
            n(f.schedule_ids, '1 schedule', 'schedules'),
            n(f.class_ids, '1 class', 'classes'),
            n(f.section_ids, '1 section', 'sections'),
            f.doc_types?.length === 1 ? DOC_TYPE_LABEL[f.doc_types[0]] : '',
            f.sources?.length === 1 ? (f.sources[0] === 'AUTO' ? 'auto-issued' : 'issued by staff') : '',
            f.released?.length === 1 ? (f.released[0] === 'RELEASED' ? 'released' : 'not released') : '',
            f.printed?.length === 1 ? (f.printed[0] === 'PRINTED' ? 'printed before' : 'never printed') : '',
            f.issued_from || f.issued_to ? `issued ${f.issued_from?.replace('T', ' ') ?? '…'} to ${f.issued_to?.replace('T', ' ') ?? '…'}` : '',
            runLabel ?? '',
            f.q?.trim() ? `"${f.q.trim()}"` : '',
        ].filter(Boolean);
        return `${parts.length ? `All matching: ${parts.join(', ')}` : 'All issued documents'}${zip}`.slice(0, 300);
    }

    /**
     * Start a print job. The documents are resolved now, inside the person's scope; those
     * printed before are skipped when `skip_printed`, and ticked ids that no longer resolve are
     * reported. Nothing to print: the job is saved as done, with its report and no PDF.
     */
    async createJob(dto: ExamPrintJobCreateDto, user: Staff) {
        const filters = dto.mode === 'FILTERS' ? (dto.filters ?? {}) : {};
        const ticked = dto.mode === 'SELECTED' ? [...new Set(dto.document_ids ?? [])] : null;
        if (ticked && !ticked.length) throw new BadRequestException('Tick at least one document to print');

        let where = await this.where(filters, user);
        if (where && ticked) where = { AND: [where, { id: { in: ticked } }] };
        const docs = where ? await this.prisma.exam_documents.findMany({ where, select: DOC_SELECT }) : [];
        if (!docs.length && !ticked) throw new BadRequestException('No issued documents match these filters');

        const sections = await this.sectionNames(docs);
        docs.sort(
            (a, b) =>
                a.schedule_id - b.schedule_id ||
                a.class_id - b.class_id ||
                (sections.get(a.section_id ?? -1) ?? '').localeCompare(sections.get(b.section_id ?? -1) ?? '') ||
                a.students.full_name.localeCompare(b.students.full_name),
        );

        const report: PrintReportRow[] = [];
        const toPrint: DocRow[] = [];
        for (const d of docs) {
            if (dto.skip_printed && d.print_count > 0) {
                const last = d.last_printed_at ? `, last ${karachiDmy(d.last_printed_at)}` : '';
                report.push(this.reportRow(d, sections, 'SKIPPED', `Already printed ${d.print_count}×${last}`));
            } else {
                toPrint.push(d);
            }
        }
        if (ticked) {
            const found = new Set(docs.map((d) => d.id));
            for (const id of ticked.filter((x) => !found.has(x))) {
                report.push({ document_id: id, cc: null, name: '—', schedule: '', class: '', section: '', doc_type: '', serial: '', outcome: 'SKIPPED', reason: 'Not found: un-issued, or outside your access' });
            }
        }
        if (toPrint.length > PRINT_JOB_MAX) {
            throw new BadRequestException(
                `${toPrint.length} documents would be printed; one job prints at most ${PRINT_JOB_MAX}. Narrow the filters (for example by class or section) and print in parts.`,
            );
        }

        const output: PrintJobOutput = dto.output ?? 'PDF';
        let runLabel: string | null = null;
        if (filters.run_ids?.length === 1) {
            const r = await this.prisma.exam_document_runs.findUnique({
                where: { id: filters.run_ids[0] },
                select: { id: true, label: true, created_at: true, auto_date: true, issued: true, reprinted: true, exam_schedules: { select: { title: true } } },
            });
            runLabel = r ? `issue ${runOptionLabel(r).replace(/^Run/, 'run')}` : `issue run #${filters.run_ids[0]}`;
        } else if (filters.run_ids?.length) {
            runLabel = `${filters.run_ids.length} issue runs`;
        }

        const by = this.by(user);
        const job = await this.prisma.exam_print_jobs.create({
            data: {
                status: toPrint.length ? 'RUNNING' : 'DONE',
                label: this.label(dto, filters, runLabel),
                mode: dto.mode,
                filters: { ...filters, ...(output === 'ZIP' && { output }) } as unknown as Prisma.InputJsonValue,
                skip_printed: dto.skip_printed,
                requested: ticked?.length ?? docs.length,
                skipped: report.length,
                report: report as unknown as Prisma.InputJsonValue,
                created_by: by,
                finished_at: toPrint.length ? null : new Date(),
            },
        });
        if (toPrint.length) {
            setImmediate(() => {
                void this.run(job.id, toPrint, sections, report, by, output);
            });
        }
        return this.serialize(job, false);
    }

    private async run(jobId: number, docs: DocRow[], sections: Map<number, string>, report: PrintReportRow[], by: string, output: PrintJobOutput = 'PDF') {
        const merged = await PDFDocument.create();
        // TAFSD-650: for a zip, each document is drawn on its own and kept as its own file.
        const files: { name: string; buffer: Buffer }[] = [];
        const usedNames = new Set<string>();
        const printed: number[] = [];
        let failed = 0;
        let processed = 0;
        try {
            for (let i = 0; i < docs.length; i += CHUNK) {
                if (this.shuttingDown) {
                    await this.prisma.exam_print_jobs.update({
                        where: { id: jobId },
                        data: { status: 'INTERRUPTED', error: INTERRUPTED_NOTE, processed, failed, report: report as unknown as Prisma.InputJsonValue, finished_at: new Date() },
                    });
                    return;
                }
                const chunk = docs.slice(i, i + CHUNK);
                try {
                    const ok = new Set<number>();
                    if (output === 'ZIP') {
                        for (const d of chunk) {
                            const { buffers, rendered } = await this.examDocs.renderForPrint([d.id], by);
                            if (!rendered.length || !buffers[0]) continue;
                            files.push({
                                name: zipEntryName({ gr_number: d.students.gr_number, cc: d.student_id, name: d.students.full_name, doc_type: d.doc_type }, usedNames),
                                buffer: buffers[0],
                            });
                            ok.add(d.id);
                        }
                    } else {
                        const { buffers, rendered } = await this.examDocs.renderForPrint(
                            chunk.map((d) => d.id),
                            by,
                        );
                        for (const b of buffers) {
                            const src = await PDFDocument.load(b);
                            for (const p of await merged.copyPages(src, src.getPageIndices())) merged.addPage(p);
                        }
                        for (const id of rendered) ok.add(id);
                    }
                    for (const d of chunk) {
                        if (ok.has(d.id)) {
                            printed.push(d.id);
                            report.push(this.reportRow(d, sections, 'PRINTED', null));
                        } else {
                            failed++;
                            report.push(this.reportRow(d, sections, 'FAILED', 'Un-issued, or the student record is gone'));
                        }
                    }
                } catch (e) {
                    this.logger.error(`[Print job #${jobId}] Could not draw documents ${chunk.map((d) => d.id).join(', ')}: ${(e as Error).message}`);
                    failed += chunk.length;
                    for (const d of chunk) report.push(this.reportRow(d, sections, 'FAILED', 'Could not be drawn. Try printing it on its own.'));
                }
                processed += chunk.length;
                await this.prisma.exam_print_jobs.update({ where: { id: jobId }, data: { processed, failed } });
            }

            // Counted as printed only once the merged PDF (or the zip) is saved.
            let pdfKey: string | null = null;
            if (printed.length) {
                if (output === 'ZIP') {
                    pdfKey = `exam-print-jobs/job-${jobId}-${Date.now()}.zip`;
                    await this.storage.uploadPrivate(pdfKey, await zipFiles(files), 'application/zip');
                } else {
                    pdfKey = `exam-print-jobs/job-${jobId}-${Date.now()}.pdf`;
                    await this.storage.uploadPrivate(pdfKey, Buffer.from(await merged.save()), 'application/pdf');
                }
                await this.prisma.exam_documents.updateMany({
                    where: { id: { in: printed } },
                    data: { print_count: { increment: 1 }, last_printed_at: new Date() },
                });
            }
            const status = printed.length ? (failed ? 'PARTIAL' : 'DONE') : 'FAILED';
            const job = await this.prisma.exam_print_jobs.update({
                where: { id: jobId },
                data: { status, printed: printed.length, failed, processed, pdf_key: pdfKey, report: report as unknown as Prisma.InputJsonValue, finished_at: new Date() },
            });
            await this.auditLogs.log({
                entity_type: 'EXAM_DOCUMENT',
                entity_id: `print-job-${jobId}`,
                action: 'PRINTED',
                new_value: `Print job #${jobId}: ${printed.length} printed, ${job.skipped} skipped, ${failed} failed`,
                note: job.label,
                changed_by: by,
            });
        } catch (e) {
            this.logger.error(`[Print job #${jobId}] Failed: ${(e as Error).stack ?? e}`);
            await this.prisma.exam_print_jobs
                .update({
                    where: { id: jobId },
                    data: {
                        status: 'FAILED',
                        error: `The job stopped: ${(e as Error).message}. Nothing in it was counted as printed.`,
                        processed,
                        failed,
                        report: report as unknown as Prisma.InputJsonValue,
                        finished_at: new Date(),
                    },
                })
                .catch(() => undefined);
        }
    }

    // ─── Job history ───────────────────────────────────────────────────────

    /** A job holds documents resolved in its creator's scope: only they, or someone unrestricted, see it. */
    private visible(user: Staff): Prisma.exam_print_jobsWhereInput {
        return this.scope.isUnrestricted(user) ? {} : { created_by: this.by(user) };
    }

    private serialize(job: exam_print_jobs, withReport: boolean) {
        return {
            id: job.id,
            status: job.status,
            label: job.label,
            mode: job.mode,
            output: jobOutput(job.filters),
            skip_printed: job.skip_printed,
            requested: job.requested,
            printed: job.printed,
            skipped: job.skipped,
            failed: job.failed,
            processed: job.processed,
            /** How many the job is drawing: everything not skipped up front. */
            to_print: Math.max(0, job.requested - job.skipped),
            has_pdf: Boolean(job.pdf_key),
            error: job.error,
            created_by: job.created_by,
            created_at: job.created_at,
            finished_at: job.finished_at,
            ...(withReport && { filters: job.filters, report: job.report as unknown as PrintReportRow[] }),
        };
    }

    async listJobs(user: Staff) {
        const jobs = await this.prisma.exam_print_jobs.findMany({ where: this.visible(user), orderBy: { created_at: 'desc' }, take: 30 });
        return jobs.map((j) => this.serialize(j, false));
    }

    async getJob(id: number, user: Staff) {
        const job = await this.prisma.exam_print_jobs.findFirst({ where: { AND: [{ id }, this.visible(user)] } });
        if (!job) throw new NotFoundException('Print job not found');
        return this.serialize(job, true);
    }

    /** The job's merged PDF, or its zip of one PDF per student (TAFSD-650). */
    async jobPdf(id: number, user: Staff): Promise<{ buffer: Buffer; filename: string; contentType: string }> {
        const job = await this.prisma.exam_print_jobs.findFirst({ where: { AND: [{ id }, this.visible(user)] }, select: { pdf_key: true } });
        if (!job) throw new NotFoundException('Print job not found');
        if (!job.pdf_key) throw new NotFoundException('This job has no PDF: nothing in it was printed');
        const { buffer } = await this.storage.getFile(job.pdf_key);
        const zip = job.pdf_key.endsWith('.zip');
        return { buffer, filename: `exam-documents-print-job-${id}.${zip ? 'zip' : 'pdf'}`, contentType: zip ? 'application/zip' : 'application/pdf' };
    }

    // ─── One document ──────────────────────────────────────────────────────

    /** Print one document straight away, inside the person's scope, and count it printed. */
    async printOne(documentId: number, user: Staff): Promise<{ buffer: Buffer; filename: string }> {
        const where = await this.where({}, user);
        const doc = where ? await this.prisma.exam_documents.findFirst({ where: { AND: [where, { id: documentId }] }, select: DOC_SELECT }) : null;
        if (!doc) throw new NotFoundException('Document not found');
        const { buffers, rendered } = await this.examDocs.renderForPrint([doc.id], this.by(user));
        if (!rendered.length) throw new NotFoundException("The student's record is gone, so the document can't be drawn");
        await this.prisma.exam_documents.update({ where: { id: doc.id }, data: { print_count: { increment: 1 }, last_printed_at: new Date() } });
        await this.auditLogs.log({
            entity_type: 'EXAM_DOCUMENT',
            entity_id: String(doc.id),
            action: 'PRINTED',
            new_value: `${DOC_TYPE_LABEL[doc.doc_type as ExamDocType] ?? doc.doc_type} #${formatSerial(doc.serial_no)}, ${doc.exam_schedules.title}`,
            changed_by: this.by(user),
            student_id: doc.student_id,
        });
        const kind = doc.doc_type === 'ADMIT_CARD' ? 'admit-card' : 'statement-of-entry';
        return { buffer: buffers[0], filename: `${kind}-${formatSerial(doc.serial_no)}-CC${doc.student_id}.pdf` };
    }
}
