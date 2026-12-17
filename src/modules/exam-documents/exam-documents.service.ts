import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
    UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, student_status } from '@prisma/client';
import { assertNotAlumniLocked, departureFor } from '../../common/student-departure';
import { DEPARTURE_STATUSES } from '../../constants/student-return-mode.constant';
import { renderToBuffer } from '@react-pdf/renderer';
import React from 'react';
import { PrismaService } from '../../../prisma/prisma.service';
import { ScopeService } from '../../common/scope/scope.service';
import type { UserScope } from '../../common/scope/scope.types';
import { actionsCover } from '../access/tiles.manifest';
import { classesOutsideScope, presetReach, scheduleReach, whereForSchedules } from './exam-schedule-scope';
import { FcmService } from '../../common/fcm/fcm.service';
import { StorageService } from '../../common/storage/storage.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { findStudentSearchHits } from '../students/student-search-match';
import {
    ExamFeeDatePreviewDto,
    ExamFrontNotePreviewDto,
    ExamIssueDto,
    FRONT_NOTE_MAX_LINES,
    ExamOverrideDto,
    ExamPresetCreateDto,
    ExamReleaseDto,
    ExamRosterQueryDto,
    ExamUnreleaseDto,
    ExamUnissueDto,
    ExamScheduleListQueryDto,
    ExamScheduleUpsertDto,
    ExamStudentFeeDatesDto,
} from './dto/exam-documents.dto';
import {
    DOC_TYPE_LABEL,
    DuesThrough,
    MonthOwed,
    NO_DUES,
    ROSTER_STATES,
    RosterState,
    billedOwed,
    cleanReportingTime,
    docTypeForClass,
    effectiveFeeDate,
    feeDateLabel,
    formatSerial,
    isSecondaryClass,
    isSessionLabel,
    issueWindowOpen,
    notOfferedClasses,
    rosterState,
    totalOwed,
} from './exam-document-rules';
import type { ExamDocType, ExamScheduleStatus } from './exam-document-rules';
import {
    RELEASE_OUTCOME_LABEL,
    ReleaseOutcome,
    cleanReleaseMessage,
    releaseOutcome,
} from './exam-document-release';
import { APP_TEXT_FIELDS, APP_TEXT_LABEL, appTextError, appTextsError, appTextsOf, pickAppTexts, renderAppText, renderHeldTexts } from './exam-app-texts';
import { BackPageDocument, ExamDocPage, ExamDocumentsPDF, pdfPageCount } from './ExamDocumentPDF';
import { CAMBRIDGE_CENTRE, ExamDocPageInput, buildExamDocPage, dmy, examFooterLines } from './exam-document-page';
import { cleanBackNoticeItems, noticeKind, standardBackNoticeText } from './exam-notices';
import { SettledFront, settleFrontFit } from './exam-front-fit';
import {
    AutoOutcome,
    AutoPreview,
    AutoResult,
    SWEEP_LOOKBACK_MINUTES,
    SYSTEM_PREFIX,
    autoIssuedReason,
    autoRunLabel,
    classStillOpen,
    lastPaperByClass,
    mergeAutoRows,
    owedAfterPayment,
    scheduleAutoReleaseOpen,
    systemActor,
} from './exam-auto-release';
import { buildScheduleWorkbook } from './exam-schedule-export';
import { HeldDues, heldDues } from './exam-document-held';
import {
    RunStudent,
    SKIP_REASONS,
    SkipCode,
    buildRunWorkbook,
    duesSkip,
    eligibilitySkip,
    gapsOf,
    runCounts,
    runLabel,
    sortRunStudents,
} from './exam-document-runs';
import { campusOnSheet, inferScheduleLayout, isScheduleLayout, presetRows } from './exam-schedule-layouts';
import { isSubjectClass, papersForStudent, samplePapers, subjectPaperError, subjectSkip, syllabusOf } from './exam-subjects';

type Staff = IJwtStaffPayload;

/** Advisory-lock namespace for serial allocation (the ticket number). */
const SERIAL_LOCK_NS = 510;
/** TAFSD-630: advisory-lock namespace for the day's auto-release report. */
const AUTO_RUN_LOCK_NS = 630;
const ROSTER_CAP = 3000;
const PHOTO_CONCURRENCY = 8;


const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

/** TAFSD-555: front-note lines, trimmed and without a typed "1." or bullet (the PDF numbers or bullets them). */
const cleanNotes = (lines: string[] | undefined) =>
    (lines ?? []).map((n) => n.replace(/^\s*(\d+[.)]|[•·-])\s*/, '').trim()).filter(Boolean);

/** TAFSD-555: a draft paper the front-note preview and the save check lay out. */
interface FrontPaper {
    class_id: number;
    paper_date?: string | null;
    time_text?: string | null;
    subject?: string | null;
    code?: string | null;
}

/**
 * TAFSD-555: the front page of a class's documents with a made-up student. Everything about the
 * student sits in fixed boxes (the name shrinks to one line, the photo box is a set size), so
 * this page is laid out exactly like every real student's. A paper without a date yet takes
 * Wednesday, 30 September, the longest date there is.
 */
/** What a sample front page needs of its campus. TAFSD-603: the footer prints on it too. */
export type SampleCampus = { campus_name: string; address: string | null; uan_number: string | null; document_footer?: string[] | null };

/**
 * TAFSD-657: of a schedule's campuses, the one whose document footer takes the most room. A front
 * note or back page that fits on its documents fits on every campus's, so drafts are checked on it.
 */
export function tightestCampus<T extends SampleCampus>(campuses: T[]): T {
    const lines = (c: SampleCampus) => examFooterLines({ footer: c.document_footer, address: c.address, uan: c.uan_number });
    return [...campuses].sort(
        (a, b) => lines(b).length - lines(a).length || lines(b).join('').length - lines(a).join('').length || b.campus_name.length - a.campus_name.length,
    )[0];
}

export function sampleFrontPage(
    s: { title: string; segmentLine: string | null; academicYear: string; documentNotes: string[]; reportingTime?: string | null; papers: FrontPaper[] },
    campus: SampleCampus,
    classId: number,
    className: string,
): ExamDocPage {
    return buildExamDocPage({
        schedule: {
            title: s.title || 'ASSESSMENTS',
            segmentLine: s.segmentLine,
            academicYear: s.academicYear,
            notes: [],
            documentNotes: s.documentNotes,
            reportingTime: s.reportingTime ?? null,
            campusName: campus.campus_name,
            campusAddress: campus.address,
            campusUan: campus.uan_number,
            campusFooter: campus.document_footer,
            papers: s.papers
                .filter((p) => p.class_id === classId)
                .map((p) => ({
                    class_id: p.class_id,
                    paper_date: new Date(`${(p.paper_date || '2026-09-30').slice(0, 10)}T00:00:00Z`),
                    time_text: p.time_text?.trim() || '-',
                    subject: p.subject?.trim() || '-',
                    code: p.code?.trim() || null,
                })),
        },
        classId,
        className,
        sectionName: 'A',
        serialNo: 1,
        issuedAt: new Date(),
        student: { cc: 1234, gr: '0000', fullName: 'Sample Student', father: 'Sample Father', dob: new Date('2012-01-01T00:00:00Z'), gender: null },
        photo: null,
    });
}

/** TAFSD-631: a sample statement of entry's input, for laying out its back page. */
function sampleInput(title: string, notes: string[], campus: SampleCampus, classId: number, className: string): ExamDocPageInput {
    return {
        schedule: {
            title: title || 'ASSESSMENTS',
            segmentLine: null,
            academicYear: '',
            notes,
            campusName: campus.campus_name,
            campusAddress: campus.address,
            campusUan: campus.uan_number,
            campusFooter: campus.document_footer,
            papers: [],
        },
        classId,
        className,
        sectionName: 'A',
        serialNo: 1,
        issuedAt: new Date(),
        student: { cc: 1234, gr: '0000', fullName: 'Sample Student', father: 'Sample Father', dob: null, gender: null },
        photo: null,
    };
}

function karachiToday(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
}


const CAMPUS_SELECT = { id: true, campus_name: true, campus_code: true, address: true, uan_number: true, document_footer: true } satisfies Prisma.campusesSelect;

/** TAFSD-664: one held card in the parent app. */
export interface FamilyHeldDocument extends HeldDues {
    schedule_id: number;
    assessment: string;
    academic_year: string;
    doc_type: ExamDocType;
    student: { cc: number; full_name: string; class_name: string | null };
    /** The fee date the student is checked against, 'YYYY-MM-DD'. */
    fee_date: string;
    /** The class's first paper, 'YYYY-MM-DD'. */
    first_paper_date: string | null;
    /** TAFSD-676: the card's words as the school wrote them, filled in for this student. */
    texts: { title: string; message: string; first_paper_line: string | null; button: string | null };
}

const SCHEDULE_INCLUDE = {
    // TAFSD-657: every campus the schedule serves, in id order.
    exam_schedule_campuses: { include: { campuses: { select: CAMPUS_SELECT } }, orderBy: { campus_id: 'asc' } },
    // TAFSD-691: segment_id, for the segment scope.
    exam_schedule_classes: { include: { classes: { select: { id: true, description: true, academic_system: true, segment_id: true } } } },
    exam_schedule_papers: { orderBy: [{ paper_date: 'asc' }, { sort_order: 'asc' }, { id: 'asc' }] },
    _count: { select: { exam_documents: true, exam_schedule_fee_dates: true } },
} satisfies Prisma.exam_schedulesInclude;

type ScheduleRow = Prisma.exam_schedulesGetPayload<{ include: typeof SCHEDULE_INCLUDE }>;
type ScheduleCampus = Prisma.campusesGetPayload<{ select: typeof CAMPUS_SELECT }>;

/** TAFSD-657: the schedule's campuses, and their ids, in id order. */
const campusesOf = (row: ScheduleRow): ScheduleCampus[] => row.exam_schedule_campuses.map((c) => c.campuses);
const campusIdsOf = (row: ScheduleRow): number[] => row.exam_schedule_campuses.map((c) => c.campus_id);
/** TAFSD-673: the schedule's classes whose documents list each student's own subjects (AS, A2). */
const subjectClassIdsOf = (row: ScheduleRow): Set<number> =>
    new Set(row.exam_schedule_classes.filter((c) => isSubjectClass(c.classes.academic_system)).map((c) => c.class_id));
type SubjectSkip = NonNullable<ReturnType<typeof subjectSkip>>;

const STUDENT_SELECT = {
    cc: true,
    full_name: true,
    gr_number: true,
    dob: true,
    gender: true,
    status: true,
    campus_id: true,
    class_id: true,
    section_id: true,
    photo_blue_bg_url: true,
    photograph_url: true,
    classes: { select: { id: true, description: true, segment_id: true } },
    sections: { select: { id: true, description: true } },
    student_guardians: { select: { relationship: true, guardians: { select: { full_name: true } } } },
    student_admissions: { select: { discipline: true }, orderBy: { application_date: 'desc' }, take: 1 },
} satisfies Prisma.studentsSelect;

type StudentRow = Prisma.studentsGetPayload<{ select: typeof STUDENT_SELECT }>;

const fatherOf = (s: StudentRow) =>
    s.student_guardians.find((g) => g.relationship?.toLowerCase() === 'father')?.guardians?.full_name ?? '';

/** TAFSD-543: what one Issue run hands back. No buffer when nothing could be printed. */
export interface IssueOutcome {
    buffer: Buffer | null;
    filename: string;
    issued: number;
    reprinted: number;
    skipped: number;
    /** The saved report, or null if it could not be saved. */
    run_id: number | null;
    /** Documents issued but the PDF failed. */
    error: string | null;
}

/**
 * TAFSD-510: exam schedules, and the admit cards (VI–X) / statements of entry
 * (every other class) issued from them to students whose dues are cleared
 * through the schedule's fee month. Reads money, never writes it.
 */
@Injectable()
export class ExamDocumentsService {
    private readonly logger = new Logger(ExamDocumentsService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly scope: ScopeService,
        private readonly auditLogs: AuditLogsService,
        private readonly storage: StorageService,
        private readonly fcm: FcmService,
    ) {}

    private by(user: Staff) {
        return String(user?.username || user?.sub || 'system').slice(0, 100);
    }

    // ─── Schedules ─────────────────────────────────────────────────────────

    private serializeSchedule(row: ScheduleRow, user: Staff) {
        const reach = this.reach(user, row);
        const classes = row.exam_schedule_classes
            .map((c) => ({ id: c.class_id, description: c.classes.description, doc_type: docTypeForClass(c.class_id) }))
            .sort((a, b) => a.id - b.id);
        return {
            id: row.id,
            /** TAFSD-657: every campus the schedule serves; `campus_name` lists them. */
            campus_ids: campusIdsOf(row),
            campuses: campusesOf(row).map((c) => ({ id: c.id, campus_name: c.campus_name })),
            campus_name: campusesOf(row)
                .map((c) => c.campus_name)
                .join(', '),
            academic_year: row.academic_year,
            title: row.title,
            /** TAFSD-591: null means the heading is built from the title. */
            schedule_heading: row.schedule_heading,
            segment_line: row.segment_line,
            reference_no: row.reference_no,
            fee_date: iso(row.fee_date)!,
            fee_date_label: feeDateLabel(iso(row.fee_date)!),
            students_with_own_fee_date: row._count.exam_schedule_fee_dates,
            issue_from: iso(row.issue_from),
            notes: row.notes,
            /** TAFSD-555: the front-of-document note; empty prints no note box (TAFSD-631). */
            document_notes: row.document_notes ?? [],
            /** TAFSD-631: the schedule's own back page; empty prints the standard notice. */
            back_notice_items: row.back_notice_items ?? [],
            back_notice_subtitle: row.back_notice_subtitle,
            /** TAFSD-632: REPORT BY on its statements of entry; null prints a dash. */
            reporting_time: row.reporting_time,
            /** TAFSD-630: auto-release when a payment clears the student, and its message. */
            auto_release: row.auto_release,
            /** TAFSD-676: every parent-app text, as the school wrote it. */
            ...appTextsOf(row),
            /** TAFSD-525: the sheet the export copies; `layout_chosen` false when it was taken from the classes. */
            layout: isScheduleLayout(row.layout) ? row.layout : inferScheduleLayout(classes.map((c) => c.id)),
            layout_chosen: isScheduleLayout(row.layout),
            status: row.status as ExamScheduleStatus,
            classes,
            papers: row.exam_schedule_papers.map((p) => ({
                id: p.id,
                class_id: p.class_id,
                paper_date: iso(p.paper_date),
                time_text: p.time_text,
                subject: p.subject,
                code: p.code,
                sort_order: p.sort_order,
            })),
            documents_issued: row._count.exam_documents,
            /**
             * TAFSD-691: how far the schedule is inside the caller's scope. The campuses and
             * classes of it they can reach (their students and documents are the only ones they
             * see), and whether they reach all of it, which changing it needs.
             */
            your_campus_ids: reach.campus_ids,
            your_class_ids: reach.class_ids,
            fully_in_your_scope: reach.full,
            created_by: row.created_by,
            updated_by: row.updated_by,
            created_at: row.created_at,
            updated_at: row.updated_at,
        };
    }

    private inScope(user: Staff, campusId: number): boolean {
        try {
            this.scope.assertCampus(user, campusId);
            return true;
        } catch {
            return false;
        }
    }

    /** TAFSD-691: the caller's scope, or null for someone nothing narrows (SUPER_ADMIN). */
    private scopeFor(user: Staff): UserScope | null {
        return this.scope.isExempt(user) ? null : this.scope.scopeOf(user);
    }

    /** TAFSD-691: how far a schedule is inside the caller's scope (exam-schedule-scope.ts). */
    private reach(user: Staff, row: ScheduleRow) {
        return scheduleReach(this.scopeFor(user), {
            campus_ids: campusIdsOf(row),
            classes: row.exam_schedule_classes.map((c) => ({ id: c.class_id, segment_id: c.classes.segment_id })),
        });
    }

    /** TAFSD-691: a sub-permission checked inside a route that a coarser one already let in. */
    private holds(user: Staff, actionId: string): boolean {
        return this.scope.isExempt(user) || actionsCover(new Set(user.actions ?? []), `student.exam_documents#${actionId}`);
    }

    /**
     * TAFSD-657 / TAFSD-691: a schedule serves several campuses and classes. Reading it (and
     * issuing from it: students are filtered by the caller's own scope) needs one of its campuses
     * and one of its classes in scope; out of scope it does not exist (404, so ids can't be probed).
     * Changing the schedule itself (`write`) needs every campus and every class, since the change
     * reaches all of them.
     */
    private async loadSchedule(id: number, user: Staff, mode: 'read' | 'write' = 'read'): Promise<ScheduleRow> {
        const row = await this.prisma.exam_schedules.findUnique({ where: { id }, include: SCHEDULE_INCLUDE });
        if (!row) throw new NotFoundException('Exam schedule not found');
        const reach = this.reach(user, row);
        if (!reach.visible) throw new NotFoundException('Exam schedule not found');
        if (mode === 'write' && !reach.full) {
            throw new ForbiddenException(
                'This schedule also covers campuses or classes outside your access, so only someone who can reach all of them can change it.',
            );
        }
        return row;
    }

    /**
     * TAFSD-691: every class a draft names must be in the caller's class and segment scope, or a
     * scoped person could make a schedule (or preset) for classes they can't see.
     */
    private async assertClassesInScope(classIds: number[], user: Staff) {
        const scope = this.scopeFor(user);
        if (!scope || !classIds.length) return;
        const rows = await this.prisma.classes.findMany({
            where: { id: { in: classIds } },
            select: { id: true, description: true, segment_id: true },
        });
        const outside = classesOutsideScope(scope, rows);
        if (outside.length) {
            throw new ForbiddenException(`Outside your access: ${outside.map((c) => c.description).join(', ')}`);
        }
    }

    async listSchedules(query: ExamScheduleListQueryDto, user: Staff) {
        const q = query.q?.trim();
        const rows = await this.prisma.exam_schedules.findMany({
            where: {
                // TAFSD-691: cut to the caller's campuses, classes and segments in the query, before `take`.
                AND: [
                    whereForSchedules(this.scopeFor(user)),
                    ...(query.class_ids?.length ? [{ exam_schedule_classes: { some: { class_id: { in: query.class_ids } } } }] : []),
                ],
                ...(query.campus_ids?.length && { exam_schedule_campuses: { some: { campus_id: { in: query.campus_ids } } } }),
                ...(query.academic_year && { academic_year: query.academic_year }),
                ...(q && {
                    OR: [
                        { title: { contains: q, mode: 'insensitive' } },
                        { segment_line: { contains: q, mode: 'insensitive' } },
                        { reference_no: { contains: q, mode: 'insensitive' } },
                    ],
                }),
            },
            include: SCHEDULE_INCLUDE,
            orderBy: [{ academic_year: 'desc' }, { created_at: 'desc' }],
            take: 500,
        });
        return rows
            .filter((r) => this.reach(user, r).visible)
            .map((r) => {
                const s = this.serializeSchedule(r, user);
                return { ...s, papers: undefined, paper_count: s.papers.length };
            });
    }

    async getSchedule(id: number, user: Staff) {
        const row = await this.loadSchedule(id, user);
        // TAFSD-657: a campus with documents issued can't be taken off the schedule; the editor locks it.
        const held = row._count.exam_documents
            ? await this.prisma.exam_documents.groupBy({ by: ['campus_id'], where: { schedule_id: id } })
            : [];
        return { ...this.serializeSchedule(row, user), campus_ids_with_documents: held.map((h) => h.campus_id).sort((a, b) => a - b) };
    }

    /** TAFSD-524: the schedule as an Excel sheet copying the school's own (layout per TAFSD-525). */
    async exportSchedule(id: number, user: Staff): Promise<{ buffer: Buffer; filename: string }> {
        const schedule = await this.loadSchedule(id, user);
        const classes = schedule.exam_schedule_classes.map((c) => ({ id: c.class_id, description: c.classes.description }));
        const layout = isScheduleLayout(schedule.layout) ? schedule.layout : inferScheduleLayout(classes.map((c) => c.id));
        // TAFSD-657: a sheet per campus, of the campuses the caller can see.
        const campuses = campusesOf(schedule).filter((c) => this.inScope(user, c.id));
        const buffer = await buildScheduleWorkbook({
            layout,
            title: schedule.title,
            heading: schedule.schedule_heading,
            segmentLine: schedule.segment_line,
            academicYear: schedule.academic_year,
            campuses: campuses.map((c) => campusOnSheet(c)),
            referenceNo: schedule.reference_no,
            letterDate: karachiToday(),
            classes,
            papers: schedule.exam_schedule_papers.map((p) => ({
                class_id: p.class_id,
                date: iso(p.paper_date)!,
                time: p.time_text,
                subject: p.subject,
            })),
            notes: schedule.notes,
        });
        const safe = (s: string) => s.replace(/[^A-Za-z0-9 &()-]+/g, ' ').replace(/\s+/g, ' ').trim();
        return {
            buffer,
            filename: `Exam schedule - ${safe(schedule.title)} - ${safe(campuses.length === 1 ? campuses[0].campus_name : `${campuses.length} campuses`)} ${schedule.academic_year}.xlsx`,
        };
    }

    // ─── Presets (TAFSD-525) ───────────────────────────────────────────────

    /** Every preset, in the order the school uses them. TAFSD-691: only those with a class in the caller's scope. */
    async listPresets(user: Staff) {
        const all = await this.prisma.exam_schedule_presets.findMany({ orderBy: [{ sort_order: 'asc' }, { name: 'asc' }] });
        const classIds = [...new Set(all.flatMap((r) => r.class_ids))];
        const classRows = await this.prisma.classes.findMany({ where: { id: { in: classIds } }, select: { id: true, description: true, segment_id: true } });
        const names = new Map(classRows.map((c) => [c.id, c.description]));
        const segmentOf = new Map(classRows.map((c) => [c.id, c.segment_id]));
        const scope = this.scopeFor(user);
        const rows = all.filter((r) => presetReach(scope, r.class_ids.map((id) => ({ id, segment_id: segmentOf.get(id) ?? null }))).visible);
        return rows.map((r) => ({
            id: r.id,
            name: r.name,
            layout: isScheduleLayout(r.layout) ? r.layout : inferScheduleLayout(r.class_ids),
            title: r.title,
            schedule_heading: r.schedule_heading,
            segment_line: r.segment_line,
            classes: r.class_ids.map((id) => ({ id, description: names.get(id) ?? `Class ${id}` })),
            rows: presetRows(r.rows),
            notes: r.notes,
            document_notes: r.document_notes ?? [],
            back_notice_items: r.back_notice_items ?? [],
            back_notice_subtitle: r.back_notice_subtitle,
            reporting_time: r.reporting_time,
            created_by: r.created_by,
            updated_at: r.updated_at,
        }));
    }

    async createPreset(dto: ExamPresetCreateDto, user: Staff) {
        const classIds = [...new Set(dto.class_ids)];
        const known = await this.prisma.classes.count({ where: { id: { in: classIds } } });
        if (known !== classIds.length) throw new BadRequestException('Unknown class in the preset');
        await this.assertClassesInScope(classIds, user);
        const rows = presetRows(dto.rows).map((r) => ({
            ...r,
            cells: Object.fromEntries(Object.entries(r.cells).filter(([id]) => classIds.includes(Number(id)))),
            // TAFSD-658: a code only where its class has a subject in the row.
            ...(r.codes && {
                codes: Object.fromEntries(Object.entries(r.codes).filter(([id]) => classIds.includes(Number(id)) && r.cells[id])),
            }),
        }));
        const last = await this.prisma.exam_schedule_presets.aggregate({ _max: { sort_order: true } });
        const created = await this.prisma.exam_schedule_presets.create({
            data: {
                name: dto.name.trim(),
                layout: dto.layout,
                title: dto.title.trim(),
                schedule_heading: dto.schedule_heading?.trim() || null,
                segment_line: dto.segment_line?.trim() || null,
                class_ids: classIds.sort((a, b) => a - b),
                rows: rows as unknown as Prisma.InputJsonValue,
                notes: dto.notes.map((n) => n.trim()).filter(Boolean),
                document_notes: cleanNotes(dto.document_notes),
                back_notice_items: cleanBackNoticeItems(dto.back_notice_items),
                back_notice_subtitle: dto.back_notice_subtitle?.trim() || null,
                reporting_time: cleanReportingTime(dto.reporting_time),
                sort_order: (last._max.sort_order ?? 0) + 10,
                created_by: this.by(user),
            },
            select: { id: true },
        });
        await this.auditLogs.log({
            entity_type: 'EXAM_SCHEDULE_PRESET',
            entity_id: String(created.id),
            action: 'CREATED',
            new_value: dto.name.trim(),
            changed_by: this.by(user),
        });
        return (await this.listPresets(user)).find((p) => p.id === created.id);
    }

    async deletePreset(id: number, user: Staff) {
        const preset = await this.prisma.exam_schedule_presets.findUnique({ where: { id }, select: { id: true, name: true, class_ids: true } });
        if (!preset) throw new NotFoundException('Preset not found');
        // TAFSD-691: presets are shared, so removing one needs every class of it in scope.
        const classes = await this.prisma.classes.findMany({ where: { id: { in: preset.class_ids } }, select: { id: true, segment_id: true } });
        const reach = presetReach(this.scopeFor(user), preset.class_ids.map((cid) => ({ id: cid, segment_id: classes.find((c) => c.id === cid)?.segment_id ?? null })));
        if (!reach.visible) throw new NotFoundException('Preset not found');
        if (!reach.full) throw new ForbiddenException('This preset also covers classes outside your access, so only someone who can reach all of them can remove it.');
        await this.prisma.exam_schedule_presets.delete({ where: { id } });
        await this.auditLogs.log({
            entity_type: 'EXAM_SCHEDULE_PRESET',
            entity_id: String(id),
            action: 'DELETED',
            old_value: preset.name,
            changed_by: this.by(user),
        });
        return { id };
    }

    /** TAFSD-657: the campuses a draft names, each in the caller's scope. */
    private async draftCampuses(ids: number[], user: Staff) {
        const campusIds = [...new Set(ids)].sort((a, b) => a - b);
        if (!campusIds.length) throw new BadRequestException('Choose at least one campus');
        for (const c of campusIds) this.scope.assertCampus(user, c);
        const campuses = await this.prisma.campuses.findMany({
            where: { id: { in: campusIds } },
            select: { id: true, campus_name: true, address: true, uan_number: true, document_footer: true },
            orderBy: { id: 'asc' },
        });
        if (campuses.length !== campusIds.length) throw new BadRequestException('Unknown campus');
        return { campusIds, campuses };
    }

    private async validateUpsert(dto: ExamScheduleUpsertDto, user: Staff) {
        // TAFSD-676: every parent-app text is required and may use only its own placeholders.
        const textError = appTextsError(dto);
        if (textError) throw new BadRequestException(textError);
        const appTexts = pickAppTexts(dto);
        const { campusIds, campuses } = await this.draftCampuses(dto.campus_ids, user);
        // Front and back pages are checked on the campus with the longest footer: what fits there fits everywhere.
        const campus = tightestCampus(campuses);

        // TAFSD-522: a real session, consecutive years.
        if (!isSessionLabel(dto.academic_year)) {
            throw new BadRequestException('Choose the academic session, like 2026-2027');
        }

        const classIds = [...new Set(dto.class_ids)];
        const classes = await this.prisma.classes.findMany({
            where: { id: { in: classIds } },
            select: { id: true, description: true, academic_system: true },
        });
        if (classes.length !== classIds.length) throw new BadRequestException('Unknown class in the schedule');
        // TAFSD-691: only classes in the caller's class and segment scope.
        await this.assertClassesInScope(classIds, user);
        // TAFSD-673: an A Level paper reaches a student's document by its syllabus code.
        const subjectPapers = subjectPaperError(
            dto.papers,
            new Map(classes.filter((c) => isSubjectClass(c.academic_system)).map((c) => [c.id, c.description])),
        );
        if (subjectPapers) throw new BadRequestException(subjectPapers);

        // TAFSD-523: only classes the campus offers. TAFSD-657: every one of the schedule's campuses.
        const offered = await this.prisma.campus_classes.findMany({
            where: { campus_id: { in: campusIds }, class_id: { in: classIds }, NOT: { is_active: false } },
            select: { campus_id: true, class_id: true },
        });
        const gaps = campuses
            .map((c) => ({
                campus: c,
                missing: notOfferedClasses(classIds, offered.filter((o) => o.campus_id === c.id).map((o) => o.class_id)),
            }))
            .filter((g) => g.missing.length);
        if (gaps.length) {
            const named = (ids: number[]) => classes.filter((c) => ids.includes(c.id)).map((c) => c.description).join(', ');
            throw new BadRequestException(
                campuses.length === 1
                    ? `This campus does not offer ${named(gaps[0].missing)}`
                    : gaps.map((g) => `${g.campus.campus_name} does not offer ${named(g.missing)}`).join('. '),
            );
        }

        const stray = dto.papers.find((p) => !classIds.includes(p.class_id));
        if (stray) throw new BadRequestException(`A paper is set for class ${stray.class_id}, which the schedule does not cover`);

        const feeDate = dto.fee_date.slice(0, 10);
        const notes = dto.notes.map((n) => n.trim()).filter(Boolean);
        const documentNotes = cleanNotes(dto.document_notes);

        // TAFSD-555: a front note that spills onto a second sheet, even at the smallest sizes, is refused.
        if (documentNotes.length) {
            const spills = (await this.settleFronts(dto, documentNotes, campus, classes)).filter((r) => !r.settled.fits);
            if (spills.length) {
                throw new BadRequestException(
                    `The front note does not fit on the front of the ${spills.map((r) => r.className).join(', ')} documents. Shorten it.`,
                );
            }
        }
        // TAFSD-631: an edited back page that cannot fit on one sheet, even at the smallest size, is refused.
        const backNoticeItems = cleanBackNoticeItems(dto.back_notice_items);
        const backNoticeSubtitle = dto.back_notice_subtitle?.trim() || null;
        if (backNoticeItems.length) {
            const spills = (
                await this.settleBacks(dto.title ?? '', notes, { subtitle: backNoticeSubtitle, items: backNoticeItems }, campus, classes)
            ).filter((b) => !b.fits);
            if (spills.length) {
                throw new BadRequestException(
                    `The back page does not fit on one sheet for ${spills.flatMap((b) => b.classNames).join(', ')}. Shorten the rules.`,
                );
            }
        }
        return { campusIds, classIds, feeDate, notes, documentNotes, backNoticeItems, backNoticeSubtitle, appTexts };
    }

    /**
     * TAFSD-631: the back page of each kind of statement of entry the schedule's classes
     * print (Junior, Senior, or the Cambridge box), rendered as it would issue. Admit-card
     * classes have no back page and are left out.
     */
    private async settleBacks(
        title: string,
        notes: string[],
        backNotice: { subtitle: string | null; items: string[] },
        campus: SampleCampus,
        classes: { id: number; description: string }[],
    ) {
        const groups = new Map<string, { classId: number; classNames: string[] }>();
        for (const c of [...classes].sort((a, b) => a.id - b.id)) {
            if (isSecondaryClass(c.id)) continue;
            const key = noticeKind(c.id);
            const g = groups.get(key) ?? { classId: c.id, classNames: [] };
            g.classNames.push(c.description);
            groups.set(key, g);
        }
        const out: { kind: string; classId: number; classNames: string[]; fits: boolean; pdf: Buffer; page: ExamDocPage }[] = [];
        for (const [kind, g] of groups) {
            const page = buildExamDocPage({
                ...sampleInput(title, notes, campus, g.classId, g.classNames[0]),
                schedule: { ...sampleInput(title, notes, campus, g.classId, g.classNames[0]).schedule, backNotice },
            });
            const pdf = Buffer.from(await renderToBuffer(React.createElement(BackPageDocument, { d: page }) as any));
            out.push({ kind, classId: g.classId, classNames: g.classNames, fits: pdfPageCount(pdf) <= 1, pdf, page });
        }
        return out;
    }

    /**
     * TAFSD-631: the schedule editor's back-page panel. For each kind of statement of entry the
     * draft's classes print, the standard notice as editable text (what prints when the schedule
     * has no rules of its own), whether the draft's rules fit on one sheet, and the rendered page.
     */
    async previewBackNotice(dto: ExamFrontNotePreviewDto, user: Staff) {
        const campus = tightestCampus((await this.draftCampuses(dto.campus_ids, user)).campuses);
        const classIds = [...new Set(dto.class_ids)];
        await this.assertClassesInScope(classIds, user);
        const classes = await this.prisma.classes.findMany({ where: { id: { in: classIds } }, select: { id: true, description: true } });
        const title = dto.title?.trim() ?? '';
        const notes = (dto.notes ?? []).map((n) => n.trim()).filter(Boolean);
        const items = cleanBackNoticeItems(dto.back_notice_items);
        const subtitle = dto.back_notice_subtitle?.trim() || null;
        const backs = await this.settleBacks(title, notes, { subtitle, items }, campus, classes);
        return {
            custom: items.length > 0,
            kinds: backs.map((b) => ({
                kind: b.kind,
                class_names: b.classNames,
                fits: b.fits,
                standard: standardBackNoticeText(b.classId, notes),
                pdf_base64: b.pdf.toString('base64'),
            })),
        };
    }

    /** TAFSD-555: lay out and render the front page of every class's documents, as they would print. */
    private async settleFronts(
        draft: { title?: string; segment_line?: string | null; academic_year?: string; reporting_time?: string | null; papers: FrontPaper[] },
        documentNotes: string[],
        campus: SampleCampus,
        classes: { id: number; description: string; academic_system?: string | null }[],
    ): Promise<{ classId: number; className: string; page: ExamDocPage; settled: SettledFront }[]> {
        const out: { classId: number; className: string; page: ExamDocPage; settled: SettledFront }[] = [];
        for (const c of [...classes].sort((a, b) => a.id - b.id)) {
            const page = sampleFrontPage(
                {
                    title: draft.title?.trim() ?? '',
                    segmentLine: draft.segment_line?.trim() || null,
                    academicYear: draft.academic_year ?? '',
                    documentNotes,
                    reportingTime: cleanReportingTime(draft.reporting_time),
                    // TAFSD-673: an A Level document carries one student's subjects, not the whole schedule.
                    papers: samplePapers(draft.papers, c.id, isSubjectClass(c.academic_system)),
                },
                campus,
                c.id,
                c.description,
            );
            out.push({ classId: c.id, className: c.description, page, settled: await settleFrontFit(page) });
        }
        return out;
    }

    /**
     * TAFSD-555: the schedule editor's live preview of the front note. Renders the front page of
     * each class's documents from the unsaved draft, through the same layout and the same render
     * check the issued documents go through, and says per class whether the note fits, at what
     * size, and whether it had to shrink. Returns the PDF of one class: the one asked for, or the
     * tightest.
     */
    async previewFrontNote(dto: ExamFrontNotePreviewDto, user: Staff) {
        const campus = tightestCampus((await this.draftCampuses(dto.campus_ids, user)).campuses);
        const classIds = [...new Set(dto.class_ids)];
        await this.assertClassesInScope(classIds, user);
        const classes = await this.prisma.classes.findMany({
            where: { id: { in: classIds } },
            select: { id: true, description: true, academic_system: true },
        });
        if (!classes.length) throw new BadRequestException('Tick at least one class');

        const documentNotes = cleanNotes(dto.document_notes);
        const results = await this.settleFronts(dto, documentNotes, campus, classes);
        const rows = results.map(({ classId, className, page, settled }) => ({
            class_id: classId,
            class_name: className,
            doc_type: page.docType,
            papers: page.papers.length,
            /** The front note this class prints: the schedule's own, or the two standard lines. */
            // TAFSD-631: an empty front note prints no box at all.
            no_note_box: !documentNotes.length,
            fits: settled.fits,
            note_size: settled.fit.noteSize,
            full_note_size: settled.fullNoteSize,
            /** True when the note (and the paper rows with it) print smaller than usual to fit. */
            shrunk: settled.fit.noteSize < settled.fullNoteSize,
            table_size: settled.fit.size,
        }));
        // The tightest class: one that spills, then the smallest note, then the smallest paper rows.
        const tightest = [...results].sort(
            (a, b) =>
                Number(a.settled.fits) - Number(b.settled.fits) ||
                a.settled.fit.noteSize / a.settled.fullNoteSize - b.settled.fit.noteSize / b.settled.fullNoteSize ||
                a.settled.fit.size - b.settled.fit.size,
        )[0];
        const shown = results.find((r) => r.classId === dto.class_id) ?? tightest;
        return {
            lines: documentNotes.length,
            max_lines: FRONT_NOTE_MAX_LINES,
            classes: rows,
            shown_class_id: shown.classId,
            tightest_class_id: tightest.classId,
            pdf_base64: shown.settled.pdf.toString('base64'),
        };
    }

    private paperRows(dto: ExamScheduleUpsertDto) {
        // Keep the order the editor sent within each date, so "P1 / P2" rows stay put.
        return dto.papers.map((p, i) => ({
            class_id: p.class_id,
            paper_date: new Date(`${p.paper_date.slice(0, 10)}T00:00:00Z`),
            time_text: p.time_text.trim(),
            subject: p.subject.trim(),
            code: p.code?.trim() || null,
            sort_order: i,
        }));
    }

    async createSchedule(dto: ExamScheduleUpsertDto, user: Staff) {
        const { campusIds, classIds, feeDate, notes, documentNotes, backNoticeItems, backNoticeSubtitle, appTexts } = await this.validateUpsert(dto, user);
        const created = await this.prisma.exam_schedules.create({
            data: {
                exam_schedule_campuses: { create: campusIds.map((campus_id) => ({ campus_id })) },
                academic_year: dto.academic_year.trim(),
                title: dto.title.trim(),
                schedule_heading: dto.schedule_heading?.trim() || null,
                segment_line: dto.segment_line?.trim() || null,
                reference_no: dto.reference_no?.trim() || null,
                layout: dto.layout ?? null,
                fee_date: new Date(`${feeDate}T00:00:00Z`),
                issue_from: dto.issue_from ? new Date(`${dto.issue_from.slice(0, 10)}T00:00:00Z`) : null,
                notes,
                document_notes: documentNotes,
                back_notice_items: backNoticeItems,
                back_notice_subtitle: backNoticeSubtitle,
                reporting_time: cleanReportingTime(dto.reporting_time),
                ...appTexts,
                status: 'DRAFT',
                created_by: this.by(user),
                updated_by: this.by(user),
                exam_schedule_classes: { create: classIds.map((class_id) => ({ class_id })) },
                exam_schedule_papers: { create: this.paperRows(dto) },
            },
            select: { id: true },
        });
        await this.auditLogs.log({
            entity_type: 'EXAM_SCHEDULE',
            entity_id: String(created.id),
            action: 'CREATED',
            new_value: `${dto.title.trim()} (${dto.academic_year}), fee date ${feeDate}`,
            changed_by: this.by(user),
        });
        return this.getSchedule(created.id, user);
    }

    async updateSchedule(id: number, dto: ExamScheduleUpsertDto, user: Staff) {
        const existing = await this.loadSchedule(id, user, 'write');
        const { campusIds, classIds, feeDate, notes, documentNotes, backNoticeItems, backNoticeSubtitle, appTexts } = await this.validateUpsert(dto, user);
        // TAFSD-691: the fee date is its own grant, so saving the schedule cannot move it without one.
        if (feeDate !== iso(existing.fee_date) && !this.holds(user, 'change_fee_dates')) {
            throw new ForbiddenException("You can't change the fee date. Ask for \"Change fee dates\" in People & Access.");
        }

        if (existing._count.exam_documents > 0) {
            // TAFSD-657: a campus whose students hold documents from this schedule stays on it.
            const heldCampuses = await this.prisma.exam_documents.groupBy({ by: ['campus_id'], where: { schedule_id: id } });
            const droppedCampuses = heldCampuses.map((h) => h.campus_id).filter((c) => !campusIds.includes(c));
            if (droppedCampuses.length) {
                const names = campusesOf(existing)
                    .filter((c) => droppedCampuses.includes(c.id))
                    .map((c) => c.campus_name);
                throw new ConflictException(
                    `Documents have been issued to students of ${names.join(', ')}. Keep ${names.length === 1 ? 'that campus' : 'those campuses'} on the schedule.`,
                );
            }
            const held = await this.prisma.exam_documents.groupBy({
                by: ['class_id'],
                where: { schedule_id: id },
            });
            const dropped = held.map((h) => h.class_id).filter((c) => !classIds.includes(c));
            if (dropped.length) {
                throw new ConflictException('Documents have been issued for a class you removed. Keep the class on the schedule.');
            }
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.exam_schedule_papers.deleteMany({ where: { schedule_id: id } });
            await tx.exam_schedule_classes.deleteMany({ where: { schedule_id: id } });
            await tx.exam_schedule_campuses.deleteMany({ where: { schedule_id: id } });
            await tx.exam_schedules.update({
                where: { id },
                data: {
                    exam_schedule_campuses: { create: campusIds.map((campus_id) => ({ campus_id })) },
                    academic_year: dto.academic_year.trim(),
                    title: dto.title.trim(),
                    schedule_heading: dto.schedule_heading?.trim() || null,
                    segment_line: dto.segment_line?.trim() || null,
                    reference_no: dto.reference_no?.trim() || null,
                    layout: dto.layout ?? null,
                    fee_date: new Date(`${feeDate}T00:00:00Z`),
                    issue_from: dto.issue_from ? new Date(`${dto.issue_from.slice(0, 10)}T00:00:00Z`) : null,
                    notes,
                    document_notes: documentNotes,
                    back_notice_items: backNoticeItems,
                    back_notice_subtitle: backNoticeSubtitle,
                    reporting_time: cleanReportingTime(dto.reporting_time),
                    ...appTexts,
                    updated_by: this.by(user),
                    exam_schedule_classes: { create: classIds.map((class_id) => ({ class_id })) },
                    exam_schedule_papers: { create: this.paperRows(dto) },
                },
            });
        });

        await this.auditLogs.log({
            entity_type: 'EXAM_SCHEDULE',
            entity_id: String(id),
            action: 'UPDATED',
            old_value: `fee date ${iso(existing.fee_date)}, ${existing.exam_schedule_papers.length} papers`,
            new_value: `fee date ${feeDate}, ${dto.papers.length} papers`,
            changed_by: this.by(user),
            note: existing._count.exam_documents > 0 ? `${existing._count.exam_documents} documents already issued` : undefined,
        });
        // TAFSD-676: each parent-app text the school changed, word for word.
        const before = appTextsOf(existing);
        for (const f of APP_TEXT_FIELDS) {
            if (before[f] === appTexts[f]) continue;
            await this.auditLogs.log({
                entity_type: 'EXAM_SCHEDULE',
                entity_id: String(id),
                action: 'UPDATED',
                field: f,
                old_value: before[f],
                new_value: appTexts[f],
                changed_by: this.by(user),
                note: APP_TEXT_LABEL[f],
            });
        }
        return this.getSchedule(id, user);
    }

    async setStatus(id: number, status: ExamScheduleStatus, user: Staff) {
        const existing = await this.loadSchedule(id, user, 'write');
        if (status === 'PUBLISHED') {
            const withPapers = new Set(existing.exam_schedule_papers.map((p) => p.class_id));
            const empty = existing.exam_schedule_classes.filter((c) => !withPapers.has(c.class_id));
            if (empty.length) {
                throw new BadRequestException(`No papers yet for ${empty.map((c) => c.classes.description).join(', ')}`);
            }
        }
        if (existing.status === status) return this.serializeSchedule(existing, user);
        await this.prisma.exam_schedules.update({ where: { id }, data: { status, updated_by: this.by(user) } });
        await this.auditLogs.log({
            entity_type: 'EXAM_SCHEDULE',
            entity_id: String(id),
            action: 'UPDATED',
            field: 'status',
            old_value: existing.status,
            new_value: status,
            changed_by: this.by(user),
        });
        return this.getSchedule(id, user);
    }

    /**
     * TAFSD-630: switch automatic release on or off and set its message. Turning it on
     * after staff have already released documents starts the catch-up straight away.
     */
    async setAutoRelease(id: number, dto: { enabled: boolean }, user: Staff) {
        // TAFSD-676: automatic releases send the schedule's own push and card message.
        const existing = await this.loadSchedule(id, user, 'write');
        await this.prisma.exam_schedules.update({
            where: { id },
            data: { auto_release: dto.enabled, updated_by: this.by(user) },
        });
        if (existing.auto_release !== dto.enabled) {
            await this.auditLogs.log({
                entity_type: 'EXAM_SCHEDULE',
                entity_id: String(id),
                action: 'UPDATED',
                field: 'auto_release',
                old_value: existing.auto_release ? 'On' : 'Off',
                new_value: dto.enabled ? 'On' : 'Off',
                changed_by: this.by(user),
            });
        }
        if (dto.enabled && !existing.auto_release && (await this.hasManualRelease(id))) this.startCatchUp(id);
        return this.getSchedule(id, user);
    }

    async deleteSchedule(id: number, user: Staff) {
        const existing = await this.loadSchedule(id, user, 'write');
        if (existing._count.exam_documents > 0) {
            throw new ConflictException('Documents have been issued from this schedule, so it cannot be deleted');
        }
        await this.prisma.exam_schedules.delete({ where: { id } });
        await this.auditLogs.log({
            entity_type: 'EXAM_SCHEDULE',
            entity_id: String(id),
            action: 'DELETED',
            old_value: `${existing.title} (${existing.academic_year})`,
            changed_by: this.by(user),
        });
        return { id };
    }

    // ─── Fee dates ─────────────────────────────────────────────────────────

    /** Change the schedule's fee date. Students with their own date keep it. */
    async setScheduleFeeDate(id: number, feeDate: string, user: Staff) {
        const existing = await this.loadSchedule(id, user, 'write');
        const next = feeDate.slice(0, 10);
        const prev = iso(existing.fee_date)!;
        if (prev === next) return this.serializeSchedule(existing, user);
        await this.prisma.exam_schedules.update({
            where: { id },
            data: { fee_date: new Date(`${next}T00:00:00Z`), updated_by: this.by(user) },
        });
        await this.auditLogs.log({
            entity_type: 'EXAM_SCHEDULE',
            entity_id: String(id),
            action: 'UPDATED',
            field: 'fee_date',
            old_value: prev,
            new_value: next,
            changed_by: this.by(user),
            note: existing._count.exam_documents > 0 ? `${existing._count.exam_documents} documents already issued keep the date they were checked against` : undefined,
        });
        return this.getSchedule(id, user);
    }

    /**
     * The fee dates this schedule's students are billed on, with how much of each
     * is on a voucher, so the picker shows which months the school hasn't billed.
     */
    async feeDateOptions(id: number, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        const classIds = schedule.exam_schedule_classes.map((c) => c.class_id);
        const scopeWhere = this.scope.whereForStudents(user) as Prisma.studentsWhereInput;
        const ccs = (
            await this.prisma.students.findMany({
                where: { AND: [scopeWhere, { status: 'ENROLLED', campus_id: { in: campusIdsOf(schedule) }, class_id: { in: classIds } }] },
                select: { cc: true },
            })
        ).map((s) => s.cc);
        if (!ccs.length) return { schedule_fee_date: iso(schedule.fee_date), students: 0, options: [] };

        const rows = await this.prisma.$queryRaw<
            { fee_date: Date; heads: number; not_billed: number; students: number; unpaid_students: number }[]
        >(Prisma.sql`
            SELECT sf.fee_date,
                   COUNT(*)::int AS heads,
                   COUNT(*) FILTER (WHERE sf.status::text = 'NOT_ISSUED')::int AS not_billed,
                   COUNT(DISTINCT sf.student_id)::int AS students,
                   COUNT(DISTINCT sf.student_id) FILTER (
                       WHERE COALESCE(sf.status::text, '') NOT IN ('PAID', 'DISCOUNT', 'WAIVED')
                         AND COALESCE(sf.amount, sf.amount_before_discount, 0) - COALESCE(sf.amount_paid, 0) > 0
                   )::int AS unpaid_students
            FROM public.student_fees sf
            WHERE sf.student_id IN (${Prisma.join(ccs)})
              AND sf.fee_date IS NOT NULL
              AND sf.is_discount = false
              AND sf.is_arrear_surcharge = false
            GROUP BY sf.fee_date
            ORDER BY sf.fee_date DESC
            LIMIT 36
        `);
        return {
            schedule_fee_date: iso(schedule.fee_date),
            students: ccs.length,
            options: rows.map((r) => ({
                fee_date: iso(r.fee_date)!,
                label: feeDateLabel(iso(r.fee_date)!),
                heads: Number(r.heads),
                not_billed: Number(r.not_billed),
                students: Number(r.students),
                unpaid_students: Number(r.unpaid_students),
            })),
        };
    }

    /** Each student's own fee date on this schedule, if any. */
    private async ownFeeDates(scheduleId: number, ccs?: number[]) {
        const rows = await this.prisma.exam_schedule_fee_dates.findMany({
            where: { schedule_id: scheduleId, ...(ccs && { student_id: { in: ccs } }) },
        });
        return new Map(rows.map((r) => [r.student_id, r]));
    }

    /**
     * Give the selected students their own fee date, or (fee_date null) put them
     * back on the schedule's. Students who already hold a document are skipped:
     * theirs was checked when it was issued.
     */
    async setStudentFeeDates(id: number, dto: ExamStudentFeeDatesDto, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        const ccs = [...new Set(dto.student_ids)];
        const students = await this.loadStudents(ccs, user);
        const problems = ccs
            .map((cc) => ({ cc, why: this.ineligibility(schedule, students.get(cc)) }))
            .filter((p) => p.why);
        if (problems.length) {
            throw new BadRequestException(
                `Cannot change: ${problems.slice(0, 5).map((p) => `C.C. ${p.cc} ${p.why}`).join('; ')}${problems.length > 5 ? ` and ${problems.length - 5} more` : ''}`,
            );
        }
        const held = new Set(
            (await this.prisma.exam_documents.findMany({ where: { schedule_id: id, student_id: { in: ccs } }, select: { student_id: true } })).map(
                (d) => d.student_id,
            ),
        );
        const targets = ccs.filter((cc) => !held.has(cc));
        const before = await this.ownFeeDates(id, targets);
        const scheduleDate = iso(schedule.fee_date)!;
        const next = dto.fee_date ? dto.fee_date.slice(0, 10) : null;
        const reason = dto.reason?.trim() || null;

        await this.prisma.$transaction(async (tx) => {
            if (!next || next === scheduleDate) {
                // Their own date equal to the schedule's is no date of their own.
                await tx.exam_schedule_fee_dates.deleteMany({ where: { schedule_id: id, student_id: { in: targets } } });
                return;
            }
            for (const cc of targets) {
                await tx.exam_schedule_fee_dates.upsert({
                    where: { schedule_id_student_id: { schedule_id: id, student_id: cc } },
                    create: { schedule_id: id, student_id: cc, fee_date: new Date(`${next}T00:00:00Z`), reason, set_by: this.by(user) },
                    update: { fee_date: new Date(`${next}T00:00:00Z`), reason, set_by: this.by(user), set_at: new Date() },
                });
            }
        });

        for (const cc of targets) {
            const prev = before.get(cc);
            const old = prev ? iso(prev.fee_date)! : scheduleDate;
            const now = next ?? scheduleDate;
            if (old === now) continue;
            await this.auditLogs.log({
                entity_type: 'EXAM_SCHEDULE',
                entity_id: String(id),
                action: 'UPDATED',
                field: 'student_fee_date',
                old_value: prev ? old : `${old} (schedule)`,
                new_value: next && next !== scheduleDate ? next : `${scheduleDate} (schedule)`,
                changed_by: this.by(user),
                student_id: cc,
                note: [schedule.title, reason].filter(Boolean).join(': '),
            });
        }
        return { updated: targets.length, skipped_issued: ccs.length - targets.length, fee_date: next };
    }

    /** What the selected students would look like against a fee date, before saving it. */
    async previewFeeDate(id: number, dto: ExamFeeDatePreviewDto, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        const ccs = [...new Set(dto.student_ids)];
        const students = await this.loadStudents(ccs, user);
        const inScope = ccs.filter((cc) => students.has(cc));
        const held = new Set(
            (await this.prisma.exam_documents.findMany({ where: { schedule_id: id, student_id: { in: inScope } }, select: { student_id: true } })).map(
                (d) => d.student_id,
            ),
        );
        const targets = inScope.filter((cc) => !held.has(cc));
        const feeDate = dto.fee_date.slice(0, 10);
        const dues = await this.duesThrough(targets, feeDate);
        const counts = { CLEARED: 0, NOT_BILLED: 0, BLOCKED: 0 } as Record<Exclude<RosterState, 'ISSUED'>, number>;
        let owed = 0;
        for (const cc of targets) {
            const d = dues.get(cc) ?? NO_DUES;
            counts[rosterState(false, d) as Exclude<RosterState, 'ISSUED'>] += 1;
            owed += totalOwed(d);
        }
        return {
            fee_date: feeDate,
            fee_date_label: feeDateLabel(feeDate),
            is_schedule_date: feeDate === iso(schedule.fee_date),
            students: targets.length,
            skipped_issued: held.size,
            counts,
            owed_total: Math.round(owed * 100) / 100,
        };
    }

    // ─── Dues ──────────────────────────────────────────────────────────────

    /**
     * What each student owes through `cutoff` ('YYYY-MM-DD', inclusive).
     *
     * Heads: the defaulters report's filters (non-discount, not PAID / DISCOUNT /
     * WAIVED, `amount ?? amount_before_discount` minus `amount_paid` above zero),
     * with `fee_date <= cutoff`, whether or not a voucher was ever issued. Heads
     * still NOT_ISSUED are reported apart: the school has to bill them first.
     * Surcharges: unpaid, unwaived rows on live vouchers dated on or before the cutoff.
     */
    async duesThrough(studentIds: number[], cutoff: string): Promise<Map<number, DuesThrough>> {
        const out = new Map<number, DuesThrough>();
        if (!studentIds.length) return out;
        const ids = Prisma.join(studentIds);

        const heads = await this.prisma.$queryRaw<
            { student_id: number; fee_date: Date; outstanding: number; not_billed: number; head_count: number }[]
        >(Prisma.sql`
            SELECT sf.student_id,
                   sf.fee_date,
                   SUM(COALESCE(sf.amount, sf.amount_before_discount, 0) - COALESCE(sf.amount_paid, 0))::float8 AS outstanding,
                   COALESCE(SUM(COALESCE(sf.amount, sf.amount_before_discount, 0) - COALESCE(sf.amount_paid, 0))
                       FILTER (WHERE sf.status::text = 'NOT_ISSUED'), 0)::float8 AS not_billed,
                   COUNT(*)::int AS head_count
            FROM public.student_fees sf
            WHERE sf.student_id IN (${ids})
              AND sf.fee_date IS NOT NULL
              AND sf.fee_date <= ${cutoff}::date
              AND sf.is_arrear_surcharge = false
              AND sf.is_discount = false
              AND COALESCE(sf.status::text, '') NOT IN ('PAID', 'DISCOUNT', 'WAIVED')
              AND COALESCE(sf.amount, sf.amount_before_discount, 0) - COALESCE(sf.amount_paid, 0) > 0
            GROUP BY sf.student_id, sf.fee_date
            ORDER BY sf.student_id, sf.fee_date
        `);

        const surcharges = await this.prisma.$queryRaw<{ student_id: number; outstanding: number }[]>(Prisma.sql`
            SELECT v.student_id,
                   SUM(vas.amount - vas.amount_paid)::float8 AS outstanding
            FROM public.voucher_arrear_surcharges vas
            JOIN public.vouchers v ON v.id = vas.voucher_id
            WHERE v.student_id IN (${ids})
              AND vas.waived = false
              AND vas.amount - vas.amount_paid > 0
              AND v.status IN ('UNPAID', 'OVERDUE', 'PARTIALLY_PAID', 'EXPIRED')
              AND v.fee_date <= ${cutoff}::date
            GROUP BY v.student_id
        `);

        const r2 = (n: number) => Math.round(n * 100) / 100;
        for (const h of heads) {
            const cc = Number(h.student_id);
            const prev = out.get(cc) ?? { ...NO_DUES, months: [] as MonthOwed[] };
            const outstanding = Number(h.outstanding);
            const notBilled = Number(h.not_billed);
            const feeDate = iso(h.fee_date)!;
            prev.months.push({ fee_date: feeDate, billed: r2(outstanding - notBilled), not_billed: r2(notBilled) });
            out.set(cc, {
                ...prev,
                heads_outstanding: r2(prev.heads_outstanding + outstanding),
                not_billed_outstanding: r2(prev.not_billed_outstanding + notBilled),
                head_count: prev.head_count + Number(h.head_count),
                oldest_fee_date: prev.oldest_fee_date && prev.oldest_fee_date < feeDate ? prev.oldest_fee_date : feeDate,
            });
        }
        for (const s of surcharges) {
            const prev = out.get(Number(s.student_id)) ?? { ...NO_DUES, months: [] };
            out.set(Number(s.student_id), { ...prev, surcharge_outstanding: r2(Number(s.outstanding)) });
        }
        return out;
    }

    /** Dues for students who may each have their own fee date: one query per distinct date. */
    private async duesForEach(feeDateOf: Map<number, string>): Promise<Map<number, DuesThrough>> {
        const byDate = new Map<string, number[]>();
        for (const [cc, d] of feeDateOf) byDate.set(d, [...(byDate.get(d) ?? []), cc]);
        const out = new Map<number, DuesThrough>();
        for (const [d, ccs] of byDate) for (const [cc, v] of await this.duesThrough(ccs, d)) out.set(cc, v);
        return out;
    }

    // ─── Roster ────────────────────────────────────────────────────────────

    async roster(id: number, query: ExamRosterQueryDto, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        const scheduleClassIds = schedule.exam_schedule_classes.map((c) => c.class_id);
        const classIds = query.class_ids?.length ? query.class_ids.filter((c) => scheduleClassIds.includes(c)) : scheduleClassIds;
        const scheduleDate = iso(schedule.fee_date)!;

        const docs = await this.prisma.exam_documents.findMany({ where: { schedule_id: id } });
        const docByStudent = new Map(docs.map((d) => [d.student_id, d]));
        // TAFSD-544: when the parent first opened a released document.
        const openedAt = new Map(
            (
                await this.prisma.exam_document_notifications.findMany({
                    where: { exam_document_id: { in: docs.filter((d) => d.released_at).map((d) => d.id) } },
                    select: { exam_document_id: true, opened_at: true },
                })
            ).map((n) => [n.exam_document_id, n.opened_at]),
        );

        let searchCcs: number[] | null = null;
        if (query.q?.trim()) {
            searchCcs = (await findStudentSearchHits(this.prisma, query.q, 500)).map((h) => h.cc);
            if (!searchCcs.length) return this.rosterResponse(schedule, [], user);
        }

        const students = await this.prisma.students.findMany({
            where: {
                AND: [
                    this.scope.whereForStudents(user) as Prisma.studentsWhereInput,
                    {
                        OR: [
                            { status: 'ENROLLED', campus_id: { in: campusIdsOf(schedule) }, class_id: { in: classIds } },
                            // A holder who has since moved still shows, under the class they were issued in.
                            { cc: { in: docs.filter((d) => classIds.includes(d.class_id)).map((d) => d.student_id) } },
                        ],
                    },
                    ...(query.campus_ids?.length ? [{ campus_id: { in: query.campus_ids } }] : []),
                    ...(query.section_ids?.length ? [{ section_id: { in: query.section_ids } }] : []),
                    ...(searchCcs ? [{ cc: { in: searchCcs } }] : []),
                ],
            },
            select: STUDENT_SELECT,
            take: ROSTER_CAP + 1,
        });
        if (students.length > ROSTER_CAP) {
            throw new BadRequestException('Too many students to list at once. Filter by class or section.');
        }

        const own = await this.ownFeeDates(id, students.map((s) => s.cc));
        const feeDateOf = new Map(
            students.map((s) => {
                const doc = docByStudent.get(s.cc);
                // A holder is shown against the date they were checked against when issued.
                const d = doc?.fee_date ? iso(doc.fee_date) : effectiveFeeDate(scheduleDate, own.has(s.cc) ? iso(own.get(s.cc)!.fee_date) : null);
                return [s.cc, d!];
            }),
        );
        const dues = await this.duesForEach(feeDateOf);
        // TAFSD-673: an A Level student's subjects, and why they'd get no document for them.
        const subjectClasses = subjectClassIdsOf(schedule);
        const subjectsOf = await this.subjectNamesOf(
            schedule.academic_year,
            students.filter((s) => s.class_id != null && subjectClasses.has(s.class_id)).map((s) => s.cc),
        );

        const wantDisciplines = query.disciplines?.map((d) => d.toLowerCase());
        const missing = query.missing ?? [];
        let rows = students
            .map((s) => {
                const d = dues.get(s.cc) ?? NO_DUES;
                const doc = docByStudent.get(s.cc) ?? null;
                const mine = own.get(s.cc) ?? null;
                const father = s.student_guardians.find((g) => g.relationship?.toLowerCase() === 'father')?.guardians?.full_name?.trim();
                const subjectClass = s.class_id != null && subjectClasses.has(s.class_id);
                const subjects = subjectsOf.get(s.cc);
                return {
                    cc: s.cc,
                    gr_number: s.gr_number,
                    full_name: s.full_name,
                    class_id: s.class_id,
                    class_name: s.classes?.description ?? null,
                    section_id: s.section_id,
                    section_name: s.sections?.description ?? null,
                    student_status: s.status,
                    discipline: s.student_admissions[0]?.discipline?.trim() || null,
                    has_photo: Boolean(s.photo_blue_bg_url || s.photograph_url),
                    has_father: Boolean(father),
                    has_dob: Boolean(s.dob),
                    /** TAFSD-673: an A Level student's subjects that year, by syllabus code; null for every other class. */
                    subjects: subjectClass
                        ? [...(subjects ?? new Map<string, string>()).entries()]
                              .map(([code, name]) => ({ code, name }))
                              .sort((a, b) => a.code.localeCompare(b.code))
                        : null,
                    /** TAFSD-673: why an A Level student would get no document from this schedule, or null. */
                    subject_issue: subjectClass
                        ? subjectSkip(
                              new Set(subjects?.keys() ?? []),
                              schedule.exam_schedule_papers.filter((p) => p.class_id === s.class_id),
                          )
                        : null,
                    fee_date: feeDateOf.get(s.cc)!,
                    own_fee_date: mine
                        ? { fee_date: iso(mine.fee_date)!, reason: mine.reason, set_by: mine.set_by, set_at: mine.set_at }
                        : null,
                    state: rosterState(Boolean(doc), d),
                    owed: totalOwed(d),
                    billed_owed: billedOwed(d),
                    not_billed_owed: d.not_billed_outstanding,
                    surcharge_outstanding: d.surcharge_outstanding,
                    oldest_unpaid_fee_date: d.oldest_fee_date,
                    months: d.months,
                    document: doc
                        ? {
                              serial: formatSerial(doc.serial_no),
                              doc_type: doc.doc_type,
                              issued_at: doc.issued_at,
                              issued_by: doc.issued_by,
                              print_count: doc.print_count,
                              last_printed_at: doc.last_printed_at,
                              overridden: Boolean(doc.override_reason),
                              override_reason: doc.override_reason,
                              dues_outstanding_at_issue: Number(doc.dues_outstanding),
                              fee_date: iso(doc.fee_date),
                              released_at: doc.released_at,
                              released_by: doc.released_by,
                              release_message: doc.release_message,
                              /** TAFSD-630: issued by a payment, and the deposit behind it (null for the catch-up). */
                              auto_issued: doc.issued_by.startsWith(`${SYSTEM_PREFIX} (`),
                              auto_deposit_id: doc.auto_deposit_id,
                              parent_opened_at: openedAt.get(doc.id) ?? null,
                          }
                        : null,
                };
            })
            .filter((r) => {
                if (wantDisciplines?.length) {
                    const mineD = r.discipline?.toLowerCase() ?? null;
                    const ok = wantDisciplines.some((w) => (w === 'none' ? !mineD : mineD === w));
                    if (!ok) return false;
                }
                if (query.has_photo === 'true' && !r.has_photo) return false;
                if (query.has_photo === 'false' && r.has_photo) return false;
                if (missing.length) {
                    const gaps = { photo: !r.has_photo, father: !r.has_father, dob: !r.has_dob };
                    if (!missing.some((m) => gaps[m])) return false;
                }
                if (query.fee_date_kinds?.length) {
                    const kind = r.own_fee_date ? 'OWN' : 'SCHEDULE';
                    if (!query.fee_date_kinds.includes(kind)) return false;
                }
                return true;
            });
        rows.sort(
            (a, b) =>
                (a.class_id ?? 0) - (b.class_id ?? 0) ||
                (a.section_name ?? '').localeCompare(b.section_name ?? '') ||
                a.full_name.localeCompare(b.full_name),
        );
        const response = this.rosterResponse(schedule, rows, user);
        if (query.states?.length) {
            rows = rows.filter((r) => query.states!.includes(r.state));
            response.rows = rows;
        }
        return response;
    }

    private rosterResponse<T extends { state: RosterState; owed: number; billed_owed: number; not_billed_owed: number; own_fee_date: unknown }>(
        schedule: ScheduleRow,
        rows: T[],
        user: Staff,
    ) {
        const counts = Object.fromEntries(ROSTER_STATES.map((s) => [s, 0])) as Record<RosterState, number>;
        let blockedOwed = 0;
        let notBilledOwed = 0;
        let ownDates = 0;
        for (const r of rows) {
            counts[r.state] += 1;
            if (r.state === 'BLOCKED') blockedOwed += r.owed;
            if (r.state === 'NOT_BILLED') notBilledOwed += r.not_billed_owed;
            if (r.own_fee_date) ownDates += 1;
        }
        const r2 = (n: number) => Math.round(n * 100) / 100;
        return {
            schedule: { ...this.serializeSchedule(schedule, user), papers: undefined },
            fee_date: iso(schedule.fee_date)!,
            issue_window_open: issueWindowOpen(iso(schedule.issue_from), karachiToday()),
            counts,
            own_fee_dates: ownDates,
            blocked_owed_total: r2(blockedOwed),
            not_billed_owed_total: r2(notBilledOwed),
            rows,
        };
    }

    // ─── Issue ─────────────────────────────────────────────────────────────

    private assertIssuable(schedule: ScheduleRow) {
        if (schedule.status !== 'PUBLISHED') {
            throw new BadRequestException('Publish the schedule before issuing documents from it');
        }
        const from = iso(schedule.issue_from);
        if (!issueWindowOpen(from, karachiToday())) {
            throw new BadRequestException(`Documents for this schedule can be issued from ${dmy(from!, '.')}`);
        }
    }

    private async loadStudents(ccs: number[], user: Staff): Promise<Map<number, StudentRow>> {
        const rows = await this.prisma.students.findMany({
            where: { AND: [this.scope.whereForStudents(user) as Prisma.studentsWhereInput, { cc: { in: ccs } }] },
            select: STUDENT_SELECT,
        });
        return new Map(rows.map((r) => [r.cc, r]));
    }

    /** Why a student without a document can't get one from this schedule, or null. */
    private ineligibility(schedule: ScheduleRow, s: StudentRow | undefined): string | null {
        if (!s) return 'not found or outside your access';
        if (s.status !== 'ENROLLED') return `not enrolled (${s.status})`;
        if (s.campus_id == null || !campusIdsOf(schedule).includes(s.campus_id)) return 'on another campus';
        if (!schedule.exam_schedule_classes.some((c) => c.class_id === s.class_id)) return 'their class is not on this schedule';
        return null;
    }

    /**
     * TAFSD-673: each student's subjects that year, as Cambridge syllabus codes ("9708"),
     * from the timetable's teaching groups.
     */
    private async subjectsOf(academicYear: string, ccs: number[]): Promise<Map<number, Set<string>>> {
        const out = new Map<number, Set<string>>();
        for (const [cc, named] of await this.subjectNamesOf(academicYear, ccs)) out.set(cc, new Set(named.keys()));
        return out;
    }

    /** The same, with each subject's name: syllabus code → "ECONOMICS". */
    private async subjectNamesOf(academicYear: string, ccs: number[]): Promise<Map<number, Map<string, string>>> {
        const out = new Map<number, Map<string, string>>();
        if (!ccs.length) return out;
        const rows = await this.prisma.student_subject_enrollments.findMany({
            where: { student_id: { in: ccs }, academic_year: academicYear },
            select: { student_id: true, teaching_groups: { select: { subjects: { select: { code: true, name: true } } } } },
        });
        for (const r of rows) {
            const code = syllabusOf(r.teaching_groups.subjects.code);
            if (!code) continue;
            if (!out.has(r.student_id)) out.set(r.student_id, new Map());
            out.get(r.student_id)!.set(code, r.teaching_groups.subjects.name);
        }
        return out;
    }

    /**
     * TAFSD-673: the A Level students among these who can't get a document from this
     * schedule (no subjects recorded, or none with a paper on it), and why. Everyone
     * else, and every other class, is absent from the map.
     */
    private async subjectSkips(schedule: ScheduleRow, students: { cc: number; class_id: number | null }[]): Promise<Map<number, SubjectSkip>> {
        const subjectClasses = subjectClassIdsOf(schedule);
        const who = students.filter((s) => s.class_id != null && subjectClasses.has(s.class_id));
        const out = new Map<number, SubjectSkip>();
        if (!who.length) return out;
        const subjects = await this.subjectsOf(schedule.academic_year, who.map((s) => s.cc));
        for (const s of who) {
            const why = subjectSkip(
                subjects.get(s.cc),
                schedule.exam_schedule_papers.filter((p) => p.class_id === s.class_id),
            );
            if (why) out.set(s.cc, why);
        }
        return out;
    }

    private async nextSerial(tx: Prisma.TransactionClient, scheduleId: number): Promise<number> {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SERIAL_LOCK_NS}::int, ${scheduleId}::int)`;
        const max = await tx.exam_documents.aggregate({ where: { schedule_id: scheduleId }, _max: { serial_no: true } });
        return (max._max.serial_no ?? 0) + 1;
    }

    /** Each student's fee date for a fresh issue: their own, else the schedule's. */
    private async feeDatesFor(schedule: ScheduleRow, ccs: number[]): Promise<Map<number, string>> {
        const own = await this.ownFeeDates(schedule.id, ccs);
        const scheduleDate = iso(schedule.fee_date)!;
        return new Map(ccs.map((cc) => [cc, effectiveFeeDate(scheduleDate, own.has(cc) ? iso(own.get(cc)!.fee_date) : null)]));
    }

    /**
     * TAFSD-543: one Issue run. Cleared students get a new document, holders a
     * reprint (or, with `skip_holders`, are left alone), and everyone else is
     * skipped with the reason: nothing stops the run. The run is saved as a report
     * (exam_document_runs) whose id goes back with the PDF. When nothing could be
     * printed there is no PDF, only the report.
     */
    async issue(id: number, dto: ExamIssueDto, user: Staff): Promise<IssueOutcome> {
        const schedule = await this.loadSchedule(id, user);
        this.assertIssuable(schedule);
        const ccs = [...new Set(dto.student_ids)];
        const students = await this.loadStudents(ccs, user);
        const existing = await this.prisma.exam_documents.findMany({ where: { schedule_id: id, student_id: { in: ccs } } });
        const held = new Map(existing.map((d) => [d.student_id, d]));
        const classNames = new Map(schedule.exam_schedule_classes.map((c) => [c.class_id, c.classes.description]));
        const scheduleClassIds = schedule.exam_schedule_classes.map((c) => c.class_id);

        const report = new Map<number, RunStudent>();
        const entry = (cc: number, over: Partial<RunStudent>): RunStudent => {
            const s = students.get(cc);
            const doc = held.get(cc);
            const row: RunStudent = {
                cc,
                gr: s?.gr_number ?? null,
                name: s?.full_name ?? `C.C. ${cc}`,
                class: (doc ? classNames.get(doc.class_id) : null) ?? s?.classes?.description ?? null,
                section: s?.sections?.description ?? null,
                outcome: 'SKIPPED',
                reason_code: null,
                reason: null,
                owed: null,
                fee_date: null,
                serial: null,
                gaps: [],
                ...over,
            };
            report.set(cc, row);
            return row;
        };
        const skip = (cc: number, code: SkipCode, reason: string, more: Partial<RunStudent> = {}) =>
            entry(cc, { outcome: 'SKIPPED', reason_code: code, reason, ...more });

        // Holders: a reprint, unless the run was asked to leave them alone.
        const reprint = existing.filter((d) => {
            if (!students.has(d.student_id)) {
                skip(d.student_id, 'NOT_FOUND', SKIP_REASONS.NOT_FOUND);
                return false;
            }
            if (dto.skip_holders) {
                skip(
                    d.student_id,
                    'ALREADY_ISSUED',
                    `Already has #${formatSerial(d.serial_no)}, issued ${dmy(iso(d.issued_at)!, '-')} by ${d.issued_by}. Reprint it from the student's row if needed.`,
                    { serial: formatSerial(d.serial_no) },
                );
                return false;
            }
            return true;
        });

        // Everyone else: their record, then their dues through their fee date.
        const eligible: number[] = [];
        for (const cc of ccs.filter((c) => !held.has(c))) {
            const why = eligibilitySkip(students.get(cc), { campus_ids: campusIdsOf(schedule), class_ids: scheduleClassIds });
            if (why) skip(cc, why.code, why.reason);
            else eligible.push(cc);
        }
        // TAFSD-673: an A Level student without subjects on this schedule never gets the whole schedule.
        const noSubjects = await this.subjectSkips(schedule, eligible.map((cc) => students.get(cc)!));
        const candidates = eligible.filter((cc) => {
            const why = noSubjects.get(cc);
            if (why) skip(cc, why.code, why.reason);
            return !why;
        });
        const feeDateOf = await this.feeDatesFor(schedule, candidates);
        const dues = await this.duesForEach(feeDateOf);
        const fresh = candidates.filter((cc) => {
            const feeDate = feeDateOf.get(cc)!;
            const why = duesSkip(dues.get(cc) ?? NO_DUES, feeDate);
            if (why) skip(cc, why.code, why.reason, { owed: why.owed, fee_date: feeDate });
            return !why;
        });

        const now = new Date();
        const docs = await this.prisma.$transaction(async (tx) => {
            const created: Awaited<ReturnType<typeof tx.exam_documents.create>>[] = [];
            if (fresh.length) {
                let serial = await this.nextSerial(tx, id);
                for (const cc of fresh) {
                    const s = students.get(cc)!;
                    created.push(
                        await tx.exam_documents.create({
                            data: {
                                schedule_id: id,
                                student_id: cc,
                                doc_type: docTypeForClass(s.class_id!),
                                serial_no: serial++,
                                class_id: s.class_id!,
                                section_id: s.section_id,
                                campus_id: s.campus_id!,
                                issued_at: now,
                                issued_by: this.by(user),
                                last_printed_at: now,
                                fee_date: new Date(`${feeDateOf.get(cc)!}T00:00:00Z`),
                            },
                        }),
                    );
                }
            }
            const reprinted = await Promise.all(
                reprint.map((d) =>
                    tx.exam_documents.update({
                        where: { id: d.id },
                        data: { print_count: { increment: 1 }, last_printed_at: now },
                    }),
                ),
            );
            return { created, reprinted };
        });

        for (const d of docs.created) {
            await this.auditLogs.log({
                entity_type: 'EXAM_DOCUMENT',
                entity_id: String(d.id),
                action: 'CREATED',
                field: d.doc_type,
                new_value: `${DOC_TYPE_LABEL[d.doc_type as keyof typeof DOC_TYPE_LABEL]} #${formatSerial(d.serial_no)}, ${schedule.title}, cleared through ${feeDateLabel(iso(d.fee_date)!)}`,
                changed_by: this.by(user),
                student_id: d.student_id,
            });
            entry(d.student_id, { outcome: 'ISSUED', serial: formatSerial(d.serial_no), fee_date: iso(d.fee_date) });
        }
        for (const d of docs.reprinted) {
            entry(d.student_id, { outcome: 'REPRINTED', serial: formatSerial(d.serial_no), fee_date: iso(d.fee_date) });
        }

        const all = [...docs.created, ...docs.reprinted];
        let buffer: Buffer | null = null;
        let error: string | null = null;
        if (all.length) {
            try {
                const out = await this.render(schedule, all, students, await this.issuerName(this.by(user)));
                buffer = out.buffer;
                for (const d of all) {
                    const s = students.get(d.student_id)!;
                    report.get(d.student_id)!.gaps = gapsOf({
                        has_photo_on_file: Boolean(s.photo_blue_bg_url || s.photograph_url),
                        photo_embedded: Boolean(out.photos.get(s.cc)),
                        has_father: Boolean(fatherOf(s).trim()),
                        has_dob: Boolean(s.dob),
                    });
                }
            } catch (e) {
                // The documents are issued and stay issued; reprinting them makes the PDF again.
                this.logger.error(`Exam documents PDF failed for schedule ${id}: ${(e as Error).stack ?? e}`);
                error = 'The documents were issued but the PDF could not be made. Reprint them from the list.';
            }
        }

        const rows = sortRunStudents(ccs.map((cc) => report.get(cc)!).filter(Boolean));
        const runId = await this.saveRun(schedule, rows, error, user);
        const counts = runCounts(rows);
        return {
            buffer,
            filename: this.filename(schedule, all.length === 1 ? students.get(all[0].student_id) : undefined),
            issued: counts.issued,
            reprinted: counts.reprinted,
            skipped: counts.skipped,
            run_id: runId,
            error,
        };
    }

    /**
     * Keep the run's report. Never fails the run: the documents are already
     * issued, so a report that can't be saved (say, before the TAFSD-543
     * migration is applied) only costs the "open it again later".
     */
    private async saveRun(schedule: ScheduleRow, rows: RunStudent[], error: string | null, user: Staff): Promise<number | null> {
        try {
            const run = await this.prisma.exam_document_runs.create({
                data: {
                    schedule_id: schedule.id,
                    label: runLabel(rows),
                    ...runCounts(rows),
                    students: rows as unknown as Prisma.InputJsonValue,
                    error,
                    created_by: this.by(user),
                },
                select: { id: true },
            });
            return run.id;
        } catch (e) {
            this.logger.error(`Could not save the issue run report for schedule ${schedule.id}: ${(e as Error).message}`);
            return null;
        }
    }

    // ─── Run reports (TAFSD-543) ───────────────────────────────────────────

    async listRuns(id: number, user: Staff) {
        await this.loadSchedule(id, user);
        const runs = await this.prisma.exam_document_runs.findMany({
            where: { schedule_id: id },
            orderBy: { created_at: 'desc' },
            take: 100,
            select: {
                id: true,
                label: true,
                requested: true,
                issued: true,
                reprinted: true,
                skipped: true,
                with_gaps: true,
                error: true,
                created_by: true,
                created_at: true,
            },
        });
        return runs;
    }

    private async loadRun(id: number, runId: number, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        const run = await this.prisma.exam_document_runs.findFirst({ where: { id: runId, schedule_id: id } });
        if (!run) throw new NotFoundException('Issue run not found');
        // The report was written for whoever ran it; a viewer with a narrower scope
        // sees only the students they can see today.
        const rows = (run.students as unknown as RunStudent[]) ?? [];
        const visible = new Set(
            (
                await this.prisma.students.findMany({
                    where: {
                        AND: [this.scope.whereForStudents(user) as Prisma.studentsWhereInput, { cc: { in: rows.map((r) => r.cc) } }],
                    },
                    select: { cc: true },
                })
            ).map((s) => s.cc),
        );
        // A NOT_FOUND row carries only the C.C. that was typed, so everyone sees it.
        const students = rows.filter((r) => visible.has(r.cc) || r.reason_code === 'NOT_FOUND');
        return { schedule, run, students };
    }

    async getRun(id: number, runId: number, user: Staff) {
        const { run, students } = await this.loadRun(id, runId, user);
        return {
            id: run.id,
            schedule_id: run.schedule_id,
            label: run.label,
            created_by: run.created_by,
            created_at: run.created_at,
            error: run.error,
            counts: runCounts(students),
            hidden: (run.students as unknown as RunStudent[]).length - students.length,
            students: sortRunStudents(students),
        };
    }

    async exportRun(id: number, runId: number, user: Staff): Promise<{ buffer: Buffer; filename: string }> {
        const { schedule, run, students } = await this.loadRun(id, runId, user);
        const createdAt = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Karachi',
            day: 'numeric',
            month: 'short',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
        }).format(run.created_at);
        const buffer = await buildRunWorkbook({
            scheduleTitle: schedule.title,
            academicYear: schedule.academic_year,
            campus: campusesOf(schedule)
                .map((c) => c.campus_name)
                .join(', '),
            label: run.label,
            createdBy: run.created_by,
            createdAt,
            students,
        });
        const base = `${schedule.title}-${schedule.academic_year}-issue-report-${run.id}`.replace(/[^A-Za-z0-9-]+/g, '-').replace(/-+/g, '-');
        return { buffer, filename: `${base}.xlsx` };
    }

    /** Issue to one student who still owes dues, with a recorded reason. */
    async override(id: number, dto: ExamOverrideDto, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        this.assertIssuable(schedule);
        const reason = dto.reason.trim();
        if (reason.length < 5) throw new BadRequestException('Give a reason for the override');

        const students = await this.loadStudents([dto.student_id], user);
        const s = students.get(dto.student_id);
        const why = this.ineligibility(schedule, s);
        if (why) throw new BadRequestException(`Cannot issue: C.C. ${dto.student_id} ${why}`);
        const noSubjects = (await this.subjectSkips(schedule, [s!])).get(dto.student_id);
        if (noSubjects) throw new BadRequestException(`Cannot issue: C.C. ${dto.student_id}: ${noSubjects.reason}`);
        const already = await this.prisma.exam_documents.findUnique({
            where: { schedule_id_student_id: { schedule_id: id, student_id: dto.student_id } },
        });
        if (already) throw new ConflictException('This student already has a document from this schedule. Reprint it instead.');

        const cutoff = (await this.feeDatesFor(schedule, [dto.student_id])).get(dto.student_id)!;
        const dues = (await this.duesThrough([dto.student_id], cutoff)).get(dto.student_id) ?? NO_DUES;
        const owed = totalOwed(dues);
        if (owed <= 0) throw new BadRequestException('This student has no dues outstanding. Issue normally.');

        const now = new Date();
        const doc = await this.prisma.$transaction(async (tx) =>
            tx.exam_documents.create({
                data: {
                    schedule_id: id,
                    student_id: dto.student_id,
                    doc_type: docTypeForClass(s!.class_id!),
                    serial_no: await this.nextSerial(tx, id),
                    class_id: s!.class_id!,
                    section_id: s!.section_id,
                    campus_id: s!.campus_id!,
                    issued_at: now,
                    issued_by: this.by(user),
                    last_printed_at: now,
                    dues_outstanding: new Prisma.Decimal(owed),
                    fee_date: new Date(`${cutoff}T00:00:00Z`),
                    override_reason: reason,
                    overridden_by: this.by(user),
                },
            }),
        );

        await this.auditLogs.log({
            entity_type: 'EXAM_DOCUMENT',
            entity_id: String(doc.id),
            action: 'CREATED',
            field: 'DUES_OVERRIDE',
            new_value: `${DOC_TYPE_LABEL[doc.doc_type as keyof typeof DOC_TYPE_LABEL]} #${formatSerial(doc.serial_no)} issued with Rs ${owed.toLocaleString('en-US')} owed through ${feeDateLabel(cutoff)}${dues.not_billed_outstanding > 0 ? ` (Rs ${dues.not_billed_outstanding.toLocaleString('en-US')} never billed)` : ''}`,
            changed_by: this.by(user),
            student_id: dto.student_id,
            note: reason,
        });

        const { buffer } = await this.render(schedule, [doc], students, await this.issuerName(this.by(user)));
        return { buffer, filename: this.filename(schedule, s), issued: 1, reprinted: 0 };
    }

    // ─── Release to the parent app (TAFSD-544) ─────────────────────────────

    /**
     * Release issued documents to the parent app: each family gets a push and a
     * document card on its Notice Board. Students without a document, already
     * released, or with no parent account are reported, not refused.
     */
    async release(id: number, dto: ExamReleaseDto, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        const message = cleanReleaseMessage(dto.message);
        const messageError = message ? appTextError('app_card_message', message) : null;
        if (messageError) throw new BadRequestException(messageError.replace(APP_TEXT_LABEL.app_card_message, 'The message'));
        const ccs = [...new Set(dto.student_ids)];
        const students = await this.loadStudents(ccs, user);
        const docs = await this.prisma.exam_documents.findMany({ where: { schedule_id: id, student_id: { in: ccs } } });
        const docOf = new Map(docs.map((d) => [d.student_id, d]));
        const families = new Map(
            (
                await this.prisma.students.findMany({
                    where: { cc: { in: [...students.keys()] }, deleted_at: null },
                    select: { cc: true, family_id: true },
                })
            ).map((s) => [s.cc, s.family_id]),
        );
        // TAFSD-758: departed children are skipped and reported, never released.
        const departed = new Set(
            (
                await this.prisma.students.findMany({
                    where: { cc: { in: [...students.keys()] }, status: { in: DEPARTURE_STATUSES as student_status[] } },
                    select: { cc: true },
                })
            ).map((s) => s.cc),
        );

        const rows = ccs.map((cc) => {
            const s = students.get(cc);
            const d = docOf.get(cc);
            const outcome = releaseOutcome({
                found: Boolean(s),
                hasDocument: Boolean(d),
                releasedAt: d?.released_at ?? null,
                familyId: families.get(cc) ?? null,
                departed: departed.has(cc),
            });
            return { cc, name: s?.full_name ?? `C.C. ${cc}`, outcome, doc: d, familyId: families.get(cc) ?? null };
        });

        // TAFSD-630: the first release a person makes opens the schedule to automatic release.
        const gateWasOpen = schedule.auto_release ? await this.hasManualRelease(id) : true;
        const toRelease = rows.filter((r) => r.outcome === 'RELEASED');
        const done = await this.pushRelease(
            schedule,
            toRelease.map((r) => ({ cc: r.cc, name: r.name, familyId: r.familyId!, doc: r.doc!, by: this.by(user) })),
            message,
        );
        for (const r of toRelease) if (!done.has(r.cc)) r.outcome = 'ALREADY_RELEASED';
        if (!gateWasOpen && done.size) this.startCatchUp(id);

        const count = (o: ReleaseOutcome) => rows.filter((r) => r.outcome === o).length;
        return {
            released: count('RELEASED'),
            already_released: count('ALREADY_RELEASED'),
            not_issued: count('NOT_ISSUED'),
            departed: count('DEPARTED'),
            no_family: count('NO_FAMILY'),
            not_found: count('NOT_FOUND'),
            students: rows.map((r) => ({ cc: r.cc, name: r.name, outcome: r.outcome, reason: RELEASE_OUTCOME_LABEL[r.outcome] })),
        };
    }

    /**
     * Release documents and push each family. A document someone else released
     * between the read and here is left out of the returned set. Each item names
     * who released it: a person, or the system for an automatic release (TAFSD-630).
     */
    private async pushRelease(
        schedule: ScheduleRow,
        items: { cc: number; name: string; familyId: number; doc: { id: number; doc_type: string; class_id: number }; by: string }[],
        /** This release's own message; null sends the schedule's card message (TAFSD-676). */
        message: string | null,
    ): Promise<Set<number>> {
        const texts = appTextsOf(schedule);
        const classNames = new Map(schedule.exam_schedule_classes.map((c) => [c.class_id, c.classes.description]));
        const firstPapers = new Map<number, string>();
        for (const p of schedule.exam_schedule_papers) {
            const d = iso(p.paper_date)!;
            if (!firstPapers.has(p.class_id) || firstPapers.get(p.class_id)! > d) firstPapers.set(p.class_id, d);
        }
        const now = new Date();
        const created = await this.prisma.$transaction(async (tx) => {
            const out: { cc: number; by: string; familyId: number; notificationId: number; documentId: number; title: string; body: string; cardMessage: string }[] = [];
            for (const r of items) {
                // Another release may have landed between the read and here.
                const docType = r.doc.doc_type as ExamDocType;
                // TAFSD-676: the school's words, filled in for this student.
                const facts = {
                    studentName: r.name,
                    className: classNames.get(r.doc.class_id) ?? null,
                    docType,
                    assessment: schedule.title,
                    firstPaper: firstPapers.get(r.doc.class_id) ?? null,
                };
                const title = renderAppText(texts.app_push_title, facts).slice(0, 255);
                const body = renderAppText(texts.app_push_body, facts);
                const cardMessage = renderAppText(message ?? texts.app_card_message, facts).slice(0, 500);
                const claimed = await tx.exam_documents.updateMany({
                    where: { id: r.doc.id, released_at: null },
                    data: { released_at: now, released_by: r.by, release_message: cardMessage },
                });
                if (!claimed.count) continue;
                const n = await tx.exam_document_notifications.create({
                    data: { family_id: r.familyId, student_cc: r.cc, exam_document_id: r.doc.id, doc_type: docType, title, body, message: cardMessage },
                    select: { id: true },
                });
                out.push({ cc: r.cc, by: r.by, familyId: r.familyId, notificationId: n.id, documentId: r.doc.id, title, body, cardMessage });
            }
            return out;
        });

        for (const c of created) {
            await this.auditLogs.log({
                entity_type: 'EXAM_DOCUMENT',
                entity_id: String(c.documentId),
                action: 'UPDATED',
                field: 'RELEASED_TO_APP',
                new_value: `Released to the parent app. Push: ${c.title} / ${c.body}. Card: ${c.cardMessage}`,
                changed_by: c.by,
                student_id: c.cc,
            });
            // The card is already on the Notice Board; a failed push only costs the alert.
            try {
                await this.fcm.sendToFamily(c.familyId, c.title, c.body, {
                    type: 'exam_document',
                    notification_id: String(c.notificationId),
                    exam_document_id: String(c.documentId),
                    student_cc: String(c.cc),
                    title: c.title,
                    body: c.body,
                });
            } catch (e) {
                this.logger.warn(`Exam document push failed for family ${c.familyId}: ${(e as Error).message}`);
            }
        }
        return new Set(created.map((c) => c.cc));
    }

    /**
     * Undo a release: the card leaves the family's Notice Board and the document
     * goes back to "not released". No push. Releasing again later sends a new one.
     */
    async unrelease(id: number, dto: ExamUnreleaseDto, user: Staff) {
        await this.loadSchedule(id, user);
        const ccs = [...new Set(dto.student_ids)];
        const students = await this.loadStudents(ccs, user);
        const docs = await this.prisma.exam_documents.findMany({
            where: { schedule_id: id, student_id: { in: [...students.keys()] }, released_at: { not: null } },
        });
        const released = new Map(docs.map((d) => [d.student_id, d]));

        await this.prisma.$transaction(async (tx) => {
            for (const d of docs) {
                await tx.exam_document_notifications.deleteMany({ where: { exam_document_id: d.id } });
                await tx.exam_documents.update({
                    where: { id: d.id },
                    data: { released_at: null, released_by: null, release_message: null },
                });
            }
        });
        for (const d of docs) {
            await this.auditLogs.log({
                entity_type: 'EXAM_DOCUMENT',
                entity_id: String(d.id),
                action: 'UPDATED',
                field: 'RELEASED_TO_APP',
                old_value: `Released ${d.released_at!.toISOString()} by ${d.released_by ?? 'unknown'}`,
                new_value: 'Release undone: removed from the parent app',
                changed_by: this.by(user),
                student_id: d.student_id,
            });
        }

        const outcome = (cc: number) => (!students.has(cc) ? 'NOT_FOUND' : released.has(cc) ? 'UNRELEASED' : 'NOT_RELEASED');
        const rows = ccs.map((cc) => ({ cc, name: students.get(cc)?.full_name ?? `C.C. ${cc}`, outcome: outcome(cc) }));
        return {
            unreleased: rows.filter((r) => r.outcome === 'UNRELEASED').length,
            not_released: rows.filter((r) => r.outcome === 'NOT_RELEASED').length,
            not_found: rows.filter((r) => r.outcome === 'NOT_FOUND').length,
            students: rows,
        };
    }

    /**
     * TAFSD-656: take issued documents back, so those students show as not issued and a
     * schedule can be emptied and deleted. A released one leaves the parent app (its card
     * cascades) without a notification, as Undo release does. Holds the serial lock so an
     * issue on the schedule can't interleave. Serials aren't printed (TAFSD-528), so a
     * later issue may reuse a freed number.
     */
    async unissue(id: number, dto: ExamUnissueDto, user: Staff) {
        const schedule = await this.loadSchedule(id, user);
        const ccs = [...new Set(dto.student_ids)];
        const students = await this.loadStudents(ccs, user);
        const docs = await this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SERIAL_LOCK_NS}::int, ${id}::int)`;
            const rows = await tx.exam_documents.findMany({
                where: { schedule_id: id, student_id: { in: [...students.keys()] } },
                select: { id: true, student_id: true, doc_type: true, serial_no: true, released_at: true },
            });
            if (rows.length) await tx.exam_documents.deleteMany({ where: { id: { in: rows.map((d) => d.id) } } });
            return rows;
        });

        const by = this.by(user);
        await this.auditLogs.logMany(
            docs.map((d) => ({
                entity_type: 'EXAM_DOCUMENT',
                entity_id: String(d.id),
                action: 'DELETED',
                old_value: `${DOC_TYPE_LABEL[d.doc_type as keyof typeof DOC_TYPE_LABEL]} #${formatSerial(d.serial_no)}, ${schedule.title}`,
                new_value: d.released_at ? 'Un-issued, and removed from the parent app' : 'Un-issued',
                changed_by: by,
                student_id: d.student_id,
            })),
        );

        const removed = new Set(docs.map((d) => d.student_id));
        const outcome = (cc: number) => (!students.has(cc) ? 'NOT_FOUND' : removed.has(cc) ? 'UNISSUED' : 'NOT_ISSUED');
        const rows = ccs.map((cc) => ({ cc, name: students.get(cc)?.full_name ?? `C.C. ${cc}`, outcome: outcome(cc) }));
        return {
            unissued: docs.length,
            removed_from_app: docs.filter((d) => d.released_at).length,
            not_issued: rows.filter((r) => r.outcome === 'NOT_ISSUED').length,
            not_found: rows.filter((r) => r.outcome === 'NOT_FOUND').length,
            students: rows,
        };
    }

    // ─── Automatic issue and release on payment (TAFSD-630) ────────────────

    /** Whether a person (not this automation) has released a document from the schedule. */
    private async hasManualRelease(scheduleId: number): Promise<boolean> {
        const n = await this.prisma.exam_documents.count({
            where: { schedule_id: scheduleId, released_at: { not: null }, NOT: { released_by: { startsWith: `${SYSTEM_PREFIX} (` } } },
        });
        return n > 0;
    }

    /** Students by C.C. with no access scope: the automation acts for the school, not for a person. */
    private async loadStudentsForSystem(where: Prisma.studentsWhereInput): Promise<StudentRow[]> {
        return this.prisma.students.findMany({ where: { AND: [where, { deleted_at: null }] }, select: STUDENT_SELECT });
    }

    /**
     * After a counter, family-credit or bank deposit commits: issue (and, unless held, release) every
     * document that payment cleared the student for. Never throws: the deposit is
     * already booked, and anything missed here the 15-minute sweep picks up.
     */
    async autoReleaseAfterDeposit(depositId: number, opts: { hold?: boolean } = {}): Promise<AutoResult[]> {
        try {
            const dep = await this.prisma.deposits.findUnique({
                where: { id: depositId },
                select: { id: true, student_id: true },
            });
            // Cash, bank and family credit all count: whatever clears the dues issues the document.
            if (!dep) return [];
            const hold = opts.hold === true;
            // TAFSD-633: write the hold down first, so the sweep keeps it even if this attempt fails.
            if (hold) {
                await this.prisma.exam_auto_holds.upsert({ where: { deposit_id: dep.id }, create: { deposit_id: dep.id }, update: {} });
            }
            return await this.autoReleaseStudent(dep.student_id, dep.id, hold);
        } catch (e) {
            this.logger.error(`Auto-release after deposit #${depositId} failed: ${(e as Error).stack ?? e}`);
            return [];
        }
    }

    /** The schedules a student can be auto-issued from today, without a document from them yet. */
    private async openAutoSchedules(where: Prisma.exam_schedulesWhereInput): Promise<ScheduleRow[]> {
        const today = karachiToday();
        const rows = await this.prisma.exam_schedules.findMany({
            where: { AND: [where, { auto_release: true, status: 'PUBLISHED' }] },
            include: SCHEDULE_INCLUDE,
        });
        if (!rows.length) return [];
        const manual = new Set(
            (
                await this.prisma.exam_documents.findMany({
                    where: {
                        schedule_id: { in: rows.map((r) => r.id) },
                        released_at: { not: null },
                        NOT: { released_by: { startsWith: `${SYSTEM_PREFIX} (` } },
                    },
                    distinct: ['schedule_id'],
                    select: { schedule_id: true },
                })
            ).map((d) => d.schedule_id),
        );
        return rows.filter((r) =>
            scheduleAutoReleaseOpen({
                autoRelease: r.auto_release,
                status: r.status,
                issueFrom: iso(r.issue_from),
                hasManualRelease: manual.has(r.id),
                today,
            }),
        );
    }

    private async autoReleaseStudent(cc: number, depositId: number, hold: boolean): Promise<AutoResult[]> {
        const [s] = await this.loadStudentsForSystem({ cc });
        if (!s || s.status !== 'ENROLLED' || s.class_id == null || s.campus_id == null) return [];
        const schedules = await this.openAutoSchedules({
            exam_schedule_campuses: { some: { campus_id: s.campus_id } },
            exam_schedule_classes: { some: { class_id: s.class_id } },
            exam_documents: { none: { student_id: cc } },
        });
        const out: AutoResult[] = [];
        for (const schedule of schedules) {
            out.push(...(await this.autoIssue(schedule, [s], new Map([[cc, depositId]]), hold)));
        }
        return out;
    }

    /**
     * Issue each cleared student's document and release it with the schedule's
     * auto-release message. `depositOf` names the deposit behind each student; a
     * student without one is from the catch-up. Every student a deposit brought
     * here goes into the day's "Auto-release" report, issued or not.
     */
    private async autoIssue(schedule: ScheduleRow, students: StudentRow[], depositOf: Map<number, number>, hold: boolean): Promise<AutoResult[]> {
        const today = karachiToday();
        const classIds = schedule.exam_schedule_classes.map((c) => c.class_id);
        const lastPaper = lastPaperByClass(schedule.exam_schedule_papers);
        const open = students.filter(
            (s) =>
                !eligibilitySkip(s, { campus_ids: campusIdsOf(schedule), class_ids: classIds }) &&
                classStillOpen(lastPaper.get(s.class_id!) ?? null, today),
        );
        const noSubjects = await this.subjectSkips(schedule, open);
        const eligible = open.filter((s) => !noSubjects.has(s.cc));
        if (!eligible.length) return [];
        const held = new Set(
            (
                await this.prisma.exam_documents.findMany({
                    where: { schedule_id: schedule.id, student_id: { in: eligible.map((s) => s.cc) } },
                    select: { student_id: true },
                })
            ).map((d) => d.student_id),
        );
        const fresh = eligible.filter((s) => !held.has(s.cc));
        if (!fresh.length) return [];

        const feeDateOf = await this.feeDatesFor(schedule, fresh.map((s) => s.cc));
        const dues = await this.duesForEach(feeDateOf);
        const result = (s: StudentRow, outcome: AutoOutcome, more: Partial<AutoResult> = {}): AutoResult => ({
            schedule_id: schedule.id,
            schedule_title: schedule.title,
            doc_type: docTypeForClass(s.class_id!),
            outcome,
            serial: null,
            document_id: null,
            reason: null,
            ...more,
        });
        const reportRow = (s: StudentRow, over: Partial<RunStudent>): RunStudent => ({
            cc: s.cc,
            gr: s.gr_number,
            name: s.full_name,
            class: s.classes?.description ?? null,
            section: s.sections?.description ?? null,
            outcome: 'SKIPPED',
            reason_code: null,
            reason: null,
            owed: null,
            fee_date: feeDateOf.get(s.cc) ?? null,
            serial: null,
            gaps: [],
            ...over,
        });

        const results: AutoResult[] = [];
        const report: RunStudent[] = [];
        const issued: { s: StudentRow; doc: Prisma.exam_documentsGetPayload<object>; by: string; depositId: number | null }[] = [];
        for (const s of fresh) {
            const feeDate = feeDateOf.get(s.cc)!;
            const why = duesSkip(dues.get(s.cc) ?? NO_DUES, feeDate);
            const depositId = depositOf.get(s.cc) ?? null;
            if (why) {
                results.push(result(s, 'NOT_CLEARED', { reason: why.reason }));
                // The catch-up looks at everyone; only a student a payment brought here is reported.
                if (depositId != null) {
                    report.push(reportRow(s, { reason_code: why.code, reason: `${why.reason} (after deposit #${depositId})`, owed: why.owed }));
                }
                continue;
            }
            const by = depositId != null ? systemActor(depositId) : `${SYSTEM_PREFIX} (catch-up)`;
            const now = new Date();
            try {
                const doc = await this.prisma.$transaction(async (tx) =>
                    tx.exam_documents.create({
                        data: {
                            schedule_id: schedule.id,
                            student_id: s.cc,
                            doc_type: docTypeForClass(s.class_id!),
                            serial_no: await this.nextSerial(tx, schedule.id),
                            class_id: s.class_id!,
                            section_id: s.section_id,
                            campus_id: s.campus_id!,
                            issued_at: now,
                            issued_by: by,
                            // Not printed yet: a hold prints it at the counter, a release puts it in the app.
                            print_count: 0,
                            last_printed_at: now,
                            fee_date: new Date(`${feeDate}T00:00:00Z`),
                            auto_deposit_id: depositId,
                        },
                    }),
                );
                issued.push({ s, doc, by, depositId });
                await this.auditLogs.log({
                    entity_type: 'EXAM_DOCUMENT',
                    entity_id: String(doc.id),
                    action: 'CREATED',
                    field: doc.doc_type,
                    new_value: `${DOC_TYPE_LABEL[doc.doc_type as keyof typeof DOC_TYPE_LABEL]} #${formatSerial(doc.serial_no)}, ${schedule.title}, cleared through ${feeDateLabel(feeDate)}, issued automatically`,
                    changed_by: by,
                    student_id: s.cc,
                });
            } catch (e) {
                if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
                    results.push(result(s, 'ALREADY_ISSUED'));
                    continue;
                }
                this.logger.error(`Auto-issue failed for C.C. ${s.cc} on schedule ${schedule.id}: ${(e as Error).stack ?? e}`);
                results.push(result(s, 'FAILED', { reason: 'Could not be issued; it will be tried again' }));
                report.push(reportRow(s, { reason: 'Could not be issued; it will be tried again within 15 minutes' }));
            }
        }

        let released = new Set<number>();
        const families = new Map<number, number | null>();
        if (issued.length && !hold) {
            for (const f of await this.prisma.students.findMany({
                where: { cc: { in: issued.map((i) => i.s.cc) } },
                select: { cc: true, family_id: true },
            })) {
                families.set(f.cc, f.family_id);
            }
            try {
                released = await this.pushRelease(
                    schedule,
                    issued
                        .filter((i) => families.get(i.s.cc))
                        .map((i) => ({ cc: i.s.cc, name: i.s.full_name, familyId: families.get(i.s.cc)!, doc: i.doc, by: i.by })),
                    null,
                );
            } catch (e) {
                // Issued, not released: the roster shows it, and staff release it from there.
                this.logger.error(`Auto-release failed on schedule ${schedule.id}: ${(e as Error).stack ?? e}`);
            }
        }
        for (const i of issued) {
            const outcome: AutoOutcome = hold ? 'HELD' : released.has(i.s.cc) ? 'RELEASED' : families.get(i.s.cc) ? 'FAILED' : 'NO_FAMILY';
            const serial = formatSerial(i.doc.serial_no);
            const reason =
                outcome === 'FAILED'
                    ? `Issued (${i.by}), but the release failed. Release it from the list.`
                    : i.depositId != null
                      ? autoIssuedReason(outcome, i.depositId)
                      : outcome === 'NO_FAMILY'
                        ? 'Issued when release started, not released: no parent account linked'
                        : 'Issued and released when release started (already cleared)';
            results.push(result(i.s, outcome, { serial, document_id: i.doc.id, reason }));
            report.push(reportRow(i.s, { outcome: 'ISSUED', serial, reason }));
        }
        await this.saveAutoRun(schedule.id, report);
        return results;
    }

    /** Add to the schedule's "Auto-release" report for today; one report per day. Never throws. */
    private async saveAutoRun(scheduleId: number, rows: RunStudent[]) {
        if (!rows.length) return;
        const today = karachiToday();
        const autoDate = new Date(`${today}T00:00:00Z`);
        try {
            await this.prisma.$transaction(async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${AUTO_RUN_LOCK_NS}::int, ${scheduleId}::int)`;
                const existing = await tx.exam_document_runs.findUnique({
                    where: { schedule_id_auto_date: { schedule_id: scheduleId, auto_date: autoDate } },
                    select: { id: true, students: true },
                });
                const merged = sortRunStudents(mergeAutoRows((existing?.students as unknown as RunStudent[]) ?? [], rows));
                const data = {
                    label: autoRunLabel(today),
                    ...runCounts(merged),
                    students: merged as unknown as Prisma.InputJsonValue,
                };
                if (existing) await tx.exam_document_runs.update({ where: { id: existing.id }, data });
                else await tx.exam_document_runs.create({ data: { schedule_id: scheduleId, auto_date: autoDate, created_by: SYSTEM_PREFIX, ...data } });
            });
        } catch (e) {
            this.logger.error(`Could not save the auto-release report for schedule ${scheduleId}: ${(e as Error).message}`);
        }
    }

    /**
     * When a schedule opens to automatic release (the first manual release, or the
     * switch turned on after one): everyone on it already cleared and without a
     * document is issued one and released, in the background.
     */
    private startCatchUp(scheduleId: number) {
        setImmediate(() => {
            this.autoCatchUp(scheduleId).catch((e) =>
                this.logger.error(`Auto-release catch-up failed for schedule ${scheduleId}: ${(e as Error).stack ?? e}`),
            );
        });
    }

    async autoCatchUp(scheduleId: number): Promise<AutoResult[]> {
        const [schedule] = await this.openAutoSchedules({ id: scheduleId });
        if (!schedule) return [];
        const students = await this.loadStudentsForSystem({
            status: 'ENROLLED',
            campus_id: { in: campusIdsOf(schedule) },
            class_id: { in: schedule.exam_schedule_classes.map((c) => c.class_id) },
            NOT: { exam_documents: { some: { schedule_id: scheduleId } } },
        });
        return this.autoIssue(schedule, students, new Map(), false);
    }

    /**
     * The 15-minute sweep: every student with a counter, family-credit or bank deposit in the last
     * two hours, checked again. Catches a restart, a PDF or push error, or a race.
     * Returns how many documents it issued.
     */
    async autoReleaseSweep(): Promise<number> {
        const any = await this.prisma.exam_schedules.count({ where: { auto_release: true, status: 'PUBLISHED' } });
        if (!any) return 0;
        const since = new Date(Date.now() - SWEEP_LOOKBACK_MINUTES * 60_000);
        const deposits = await this.prisma.deposits.findMany({
            where: {
                created_at: { gte: since },
            },
            select: { id: true, student_id: true },
            orderBy: { id: 'asc' },
        });
        const latest = new Map(deposits.map((d) => [d.student_id, d.id]));
        // TAFSD-633: a deposit taken with "Don't release yet" is issued, never released.
        const held = new Set(
            (
                await this.prisma.exam_auto_holds.findMany({
                    where: { deposit_id: { in: [...latest.values()] } },
                    select: { deposit_id: true },
                })
            ).map((h) => h.deposit_id),
        );
        let issued = 0;
        for (const [cc, depositId] of latest) {
            try {
                const out = await this.autoReleaseStudent(cc, depositId, held.has(depositId));
                issued += out.filter((r) => r.serial).length;
            } catch (e) {
                this.logger.error(`Auto-release sweep failed for C.C. ${cc}: ${(e as Error).message}`);
            }
        }
        return issued;
    }

    /**
     * The counter's line before Save: for each schedule this student could be
     * auto-issued from, what they owe through its fee date now and after the
     * planned payment.
     */
    async autoReleasePreview(dto: {
        student_id: number;
        voucher_id?: number;
        distributions?: Record<string, number>;
        surcharge_amount?: number;
    }): Promise<AutoPreview[]> {
        const [s] = await this.loadStudentsForSystem({ cc: dto.student_id });
        if (!s || s.status !== 'ENROLLED' || s.class_id == null || s.campus_id == null) return [];
        const schedules = await this.openAutoSchedules({
            exam_schedule_campuses: { some: { campus_id: s.campus_id } },
            exam_schedule_classes: { some: { class_id: s.class_id } },
            exam_documents: { none: { student_id: s.cc } },
        });
        const today = karachiToday();
        // The counter pays voucher heads; dues are counted on the fee rows behind them.
        const byHead = Object.entries(dto.distributions ?? {})
            .map(([k, v]) => [Number(k), Number(v) || 0] as const)
            .filter(([k, v]) => Number.isInteger(k) && v > 0);
        const paying = new Map<number, number>();
        if (dto.voucher_id && byHead.length) {
            const amountOf = new Map(byHead);
            for (const h of await this.prisma.voucher_heads.findMany({
                where: { voucher_id: dto.voucher_id, id: { in: [...amountOf.keys()] }, vouchers: { student_id: s.cc } },
                select: { id: true, student_fee_id: true },
            })) {
                paying.set(h.student_fee_id, (paying.get(h.student_fee_id) ?? 0) + amountOf.get(h.id)!);
            }
        }
        const heads = paying.size
            ? await this.prisma.student_fees.findMany({
                  where: { id: { in: [...paying.keys()] }, student_id: s.cc, is_discount: false, is_arrear_surcharge: false },
                  select: { id: true, fee_date: true, amount: true, amount_before_discount: true, amount_paid: true, status: true },
              })
            : [];
        const out: AutoPreview[] = [];
        for (const schedule of schedules) {
            if (!classStillOpen(lastPaperByClass(schedule.exam_schedule_papers).get(s.class_id) ?? null, today)) continue;
            if ((await this.subjectSkips(schedule, [s])).has(s.cc)) continue;
            const feeDate = (await this.feeDatesFor(schedule, [s.cc])).get(s.cc)!;
            const d = (await this.duesThrough([s.cc], feeDate)).get(s.cc) ?? NO_DUES;
            const owedNow = totalOwed(d);
            const owedAfter = owedAfterPayment(
                owedNow,
                heads
                    .filter((h) => !['PAID', 'WAIVED', 'DISCOUNT'].includes(String(h.status)))
                    .map((h) => ({
                        fee_date: iso(h.fee_date),
                        outstanding: Number(h.amount ?? h.amount_before_discount ?? 0) - Number(h.amount_paid ?? 0),
                        paying: paying.get(h.id) ?? 0,
                    })),
                Number(dto.surcharge_amount ?? 0),
                d.surcharge_outstanding,
                feeDate,
            );
            out.push({
                schedule_id: schedule.id,
                schedule_title: schedule.title,
                doc_type: docTypeForClass(s.class_id),
                fee_date: feeDate,
                owed_now: owedNow,
                owed_after: owedAfter,
                not_billed: d.not_billed_outstanding,
                clears: owedAfter <= 0,
            });
        }
        return out;
    }

    /**
     * TAFSD-677: print documents exactly as they were issued: the same papers and
     * serial, and the ISSUED BY name and time of their first issue, not of this
     * print (a reprint stamps now and whoever reprints). Only students holding a
     * document from this schedule are printed; it counts as a print.
     */
    async printAsIssued(id: number, dto: ExamUnissueDto, user: Staff): Promise<{ buffer: Buffer; filename: string; printed: number }> {
        const schedule = await this.loadSchedule(id, user);
        const ccs = [...new Set(dto.student_ids)];
        const students = await this.loadStudents(ccs, user);
        const docs = await this.prisma.exam_documents.findMany({
            where: { schedule_id: id, student_id: { in: [...students.keys()] } },
        });
        if (!docs.length) throw new NotFoundException('None of these students holds a document from this schedule');
        const names = new Map<string, string>();
        for (const by of new Set(docs.map((d) => d.issued_by))) names.set(by, await this.issuerName(by));
        const stamps = new Map(docs.map((d) => [d.student_id, { at: d.issued_at, by: names.get(d.issued_by)! }]));
        const { buffer } = await this.render(schedule, docs, students, this.by(user), stamps);
        const now = new Date();
        await this.prisma.exam_documents.updateMany({
            where: { id: { in: docs.map((d) => d.id) } },
            data: { print_count: { increment: 1 }, last_printed_at: now },
        });
        for (const d of docs) {
            await this.auditLogs.log({
                entity_type: 'EXAM_DOCUMENT',
                entity_id: String(d.id),
                action: 'UPDATED',
                field: 'PRINTED_AS_ISSUED',
                new_value: `Printed as issued (${d.issued_by}, ${d.issued_at.toISOString()})`,
                changed_by: this.by(user),
                student_id: d.student_id,
            });
        }
        const single = docs.length === 1 ? students.get(docs[0].student_id) : undefined;
        return { buffer, filename: this.filename(schedule, single), printed: docs.length };
    }

    /**
     * TAFSD-630: print a document a deposit just issued with "Don't release yet", at
     * the counter. Only a held one (issued by a payment, not released): anything else
     * is printed from Exam Documents, under its own grant.
     */
    async heldDocumentPdf(documentId: number): Promise<{ buffer: Buffer; filename: string }> {
        const doc = await this.prisma.exam_documents.findUnique({ where: { id: documentId } });
        if (!doc || doc.auto_deposit_id == null || doc.released_at) {
            throw new NotFoundException('No document held at the counter with this id');
        }
        const schedule = await this.prisma.exam_schedules.findUnique({ where: { id: doc.schedule_id }, include: SCHEDULE_INCLUDE });
        const students = new Map((await this.loadStudentsForSystem({ cc: doc.student_id })).map((s) => [s.cc, s]));
        if (!schedule || !students.size) throw new NotFoundException('Student or schedule not found');
        // TAFSD-632: names the staff member who recorded the deposit that issued it.
        const { buffer } = await this.render(schedule, [doc], students, await this.issuerName(doc.issued_by));
        await this.prisma.exam_documents.update({
            where: { id: doc.id },
            data: { print_count: { increment: 1 }, last_printed_at: new Date() },
        });
        return { buffer, filename: this.filename(schedule, students.get(doc.student_id)) };
    }

    /**
     * TAFSD-661: draw documents by id for a print job: one buffer per schedule (each renders
     * with its own papers), schedules in the order the ids first appear. The caller resolved
     * the ids within the person's scope, and counts them printed once its merged PDF is saved.
     * A document whose student record or schedule is gone is left out of `rendered`.
     */
    async renderForPrint(documentIds: number[], generatedBy: string): Promise<{ buffers: Buffer[]; rendered: number[] }> {
        const docs = await this.prisma.exam_documents.findMany({ where: { id: { in: documentIds } } });
        if (!docs.length) return { buffers: [], rendered: [] };
        const schedules = new Map(
            (
                await this.prisma.exam_schedules.findMany({
                    where: { id: { in: [...new Set(docs.map((d) => d.schedule_id))] } },
                    include: SCHEDULE_INCLUDE,
                })
            ).map((sc) => [sc.id, sc]),
        );
        const students = new Map(
            (await this.loadStudentsForSystem({ cc: { in: [...new Set(docs.map((d) => d.student_id))] } })).map((st) => [st.cc, st]),
        );
        const order = new Map(documentIds.map((id, i) => [id, i]));
        const groups = new Map<number, typeof docs>();
        for (const d of [...docs].sort((x, y) => order.get(x.id)! - order.get(y.id)!)) {
            if (!schedules.has(d.schedule_id) || !students.has(d.student_id)) continue;
            groups.set(d.schedule_id, [...(groups.get(d.schedule_id) ?? []), d]);
        }
        // TAFSD-632: the PDF names who generated it: the person printing.
        const issuedBy = await this.issuerName(generatedBy);
        const buffers: Buffer[] = [];
        const rendered: number[] = [];
        for (const [scheduleId, group] of groups) {
            const { buffer } = await this.render(schedules.get(scheduleId)!, group, students, issuedBy);
            buffers.push(buffer);
            rendered.push(...group.map((d) => d.id));
        }
        return { buffers, rendered };
    }

    /** TAFSD-630: documents a deposit issued automatically, for the reversal's message. */
    async autoIssuedByDeposit(depositId: number) {
        const docs = await this.prisma.exam_documents.findMany({
            where: { auto_deposit_id: depositId },
            select: { serial_no: true, doc_type: true, released_at: true, exam_schedules: { select: { title: true } } },
        });
        return docs.map((d) => ({
            serial: formatSerial(d.serial_no),
            doc_type: d.doc_type,
            schedule_title: d.exam_schedules.title,
            released: Boolean(d.released_at),
        }));
    }

    // ─── The parent app's side (TAFSD-544) ─────────────────────────────────

    /** The family's exam document cards, newest first, 20 at a time. */
    async familyNotifications(
        familyId: number,
        cursor?: number,
        studentCc?: number,
        locked?: Map<number, number>,
    ) {
        // TAFSD-776: a graduate who owes fees has their documents locked. Asked
        // for by name, the list is empty; in the family list their cards are left
        // out. Never a 403, so builds from before this change just see no cards.
        // The controller adds the lock flags beside `data`.
        locked ??= await this.lockedGraduates(familyId);
        if (studentCc != null && locked.has(studentCc)) return [];
        const rows = await this.prisma.exam_document_notifications.findMany({
            where: {
                family_id: familyId,
                ...(cursor ? { id: { lt: cursor } } : {}),
                ...(studentCc != null
                    ? { student_cc: studentCc }
                    : locked.size
                      ? { student_cc: { notIn: [...locked.keys()] } }
                      : {}),
            },
            orderBy: { id: 'desc' },
            take: 20,
            include: {
                students: { select: { cc: true, full_name: true } },
                exam_documents: {
                    select: {
                        id: true,
                        serial_no: true,
                        class_id: true,
                        section_id: true,
                        classes: { select: { description: true } },
                        campuses: { select: { campus_name: true } },
                        exam_schedules: { select: { id: true, title: true, academic_year: true } },
                    },
                },
            },
        });
        if (!rows.length) return [];

        const sectionIds = [...new Set(rows.map((r) => r.exam_documents.section_id).filter((x): x is number => x != null))];
        const sections = new Map(
            (await this.prisma.sections.findMany({ where: { id: { in: sectionIds } }, select: { id: true, description: true } })).map((s) => [
                s.id,
                s.description,
            ]),
        );
        const firstPapers = await this.prisma.exam_schedule_papers.groupBy({
            by: ['schedule_id', 'class_id'],
            where: { OR: rows.map((r) => ({ schedule_id: r.exam_documents.exam_schedules.id, class_id: r.exam_documents.class_id })) },
            _min: { paper_date: true },
        });
        const firstPaper = new Map(firstPapers.map((p) => [`${p.schedule_id}:${p.class_id}`, iso(p._min.paper_date)]));

        return rows.map((r) => {
            const d = r.exam_documents;
            const soe = r.doc_type === 'STATEMENT_OF_ENTRY';
            return {
                id: r.id,
                family_id: r.family_id,
                student_cc: r.student_cc,
                exam_document_id: r.exam_document_id,
                doc_type: r.doc_type,
                title: r.title,
                body: r.body,
                message: r.message,
                read_at: r.read_at,
                opened_at: r.opened_at,
                created_at: r.created_at,
                student: {
                    cc: r.students.cc,
                    full_name: r.students.full_name,
                    class_name: d.classes?.description ?? null,
                    section_name: d.section_id != null ? sections.get(d.section_id) ?? null : null,
                },
                document: {
                    serial: formatSerial(d.serial_no),
                    assessment: d.exam_schedules.title,
                    academic_year: d.exam_schedules.academic_year,
                    first_paper_date: firstPaper.get(`${d.exam_schedules.id}:${d.class_id}`) ?? null,
                    centre: soe ? CAMBRIDGE_CENTRE : null,
                    // A statement of entry has the notice to candidates on its back.
                    pages: soe ? 2 : 1,
                    campus_name: d.campuses.campus_name,
                },
            };
        });
    }

    /**
     * TAFSD-664: the family's documents held back by dues, one card per student
     * and schedule. Only from schedules releasing automatically today (published,
     * open for issue, auto-release on and started by a manual release), for a class
     * whose last paper hasn't passed: there, paying is all it takes, and the
     * document replaces the card on its own. A student who already has a document
     * from the schedule, or owes nothing through its fee date, gets no card.
     */
    async familyHeldDocuments(familyId: number): Promise<FamilyHeldDocument[]> {
        const students = (await this.loadStudentsForSystem({ family_id: familyId, status: 'ENROLLED' })).filter(
            (s) => s.class_id != null && s.campus_id != null,
        );
        if (!students.length) return [];
        const schedules = await this.openAutoSchedules({
            exam_schedule_campuses: { some: { campus_id: { in: [...new Set(students.map((s) => s.campus_id!))] } } },
            exam_schedule_classes: { some: { class_id: { in: [...new Set(students.map((s) => s.class_id!))] } } },
        });
        const today = karachiToday();
        const out: FamilyHeldDocument[] = [];
        for (const schedule of schedules) {
            const classIds = schedule.exam_schedule_classes.map((c) => c.class_id);
            const lastPaper = lastPaperByClass(schedule.exam_schedule_papers);
            const open = students.filter(
                (s) =>
                    !eligibilitySkip(s, { campus_ids: campusIdsOf(schedule), class_ids: classIds }) &&
                    classStillOpen(lastPaper.get(s.class_id!) ?? null, today),
            );
            const noSubjects = await this.subjectSkips(schedule, open);
            const eligible = open.filter((s) => !noSubjects.has(s.cc));
            if (!eligible.length) continue;
            const has = new Set(
                (
                    await this.prisma.exam_documents.findMany({
                        where: { schedule_id: schedule.id, student_id: { in: eligible.map((s) => s.cc) } },
                        select: { student_id: true },
                    })
                ).map((d) => d.student_id),
            );
            const fresh = eligible.filter((s) => !has.has(s.cc));
            if (!fresh.length) continue;
            const feeDateOf = await this.feeDatesFor(schedule, fresh.map((s) => s.cc));
            const dues = await this.duesForEach(feeDateOf);
            for (const s of fresh) {
                const held = heldDues(dues.get(s.cc) ?? NO_DUES);
                if (!held) continue;
                const firstPaper = schedule.exam_schedule_papers.find((p) => p.class_id === s.class_id);
                const texts = renderHeldTexts(appTextsOf(schedule), {
                    studentName: s.full_name,
                    className: s.classes?.description ?? null,
                    docType: docTypeForClass(s.class_id!),
                    assessment: schedule.title,
                    firstPaper: firstPaper ? iso(firstPaper.paper_date) : null,
                    reason: held.reason,
                    amountDue: held.amount_due,
                    notBilled: held.not_billed,
                    totalDue: held.total_owed,
                });
                out.push({
                    schedule_id: schedule.id,
                    assessment: schedule.title,
                    academic_year: schedule.academic_year,
                    doc_type: docTypeForClass(s.class_id!),
                    student: { cc: s.cc, full_name: s.full_name, class_name: s.classes?.description ?? null },
                    fee_date: feeDateOf.get(s.cc)!,
                    first_paper_date: firstPaper ? iso(firstPaper.paper_date) : null,
                    ...held,
                    texts,
                });
            }
        }
        return out;
    }

    async markFamilyNotificationRead(id: number, familyId: number) {
        const n = await this.prisma.exam_document_notifications.findFirst({ where: { id, family_id: familyId } });
        if (!n) throw new NotFoundException('Notification not found');
        return this.prisma.exam_document_notifications.update({ where: { id }, data: { read_at: n.read_at ?? new Date() } });
    }

    /** TAFSD-776: the family's graduates whose records are locked, with what they owe. */
    async lockedGraduates(familyId: number): Promise<Map<number, number>> {
        const grads = await this.prisma.students.findMany({
            where: { family_id: familyId, status: 'GRADUATED', deleted_at: null },
            select: { cc: true },
        });
        const deps = await departureFor(this.prisma, grads.map((g) => g.cc));
        return new Map([...deps.entries()].filter(([, d]) => d?.alumni_locked).map(([cc, d]) => [cc, d!.alumni_dues]));
    }

    /** The document's current PDF for the family that holds the card. Records the first open. */
    async familyNotificationPdf(id: number, familyId: number, recordOpen = true): Promise<{ buffer: Buffer; filename: string }> {
        const n = await this.prisma.exam_document_notifications.findFirst({
            where: { id, family_id: familyId },
            include: { exam_documents: true },
        });
        if (!n) throw new NotFoundException('Document not found');
        // TAFSD-776: a graduate who owes fees can't open old documents until the dues are cleared.
        await assertNotAlumniLocked(this.prisma, n.student_cc);
        const doc = n.exam_documents;
        const schedule = await this.prisma.exam_schedules.findUnique({ where: { id: doc.schedule_id }, include: SCHEDULE_INCLUDE });
        const student = await this.prisma.students.findUnique({ where: { cc: doc.student_id }, select: STUDENT_SELECT });
        if (!schedule || !student) throw new NotFoundException('Document not found');

        // TAFSD-632: the parent's copy is made when it is opened; it names the staff member who issued it.
        const { buffer } = await this.render(schedule, [doc], new Map([[student.cc, student]]), await this.issuerName(doc.issued_by));
        // TAFSD-732: a super admin viewing the app as the family does not count as the parent opening it.
        if (recordOpen) {
            const at = new Date();
            await this.prisma.exam_document_notifications.update({
                where: { id },
                data: { opened_at: n.opened_at ?? at, read_at: n.read_at ?? at },
            });
        }
        return { buffer, filename: this.filename(schedule, student) };
    }

    // ─── PDF ───────────────────────────────────────────────────────────────

    private filename(schedule: ScheduleRow, single?: StudentRow) {
        const base = `${schedule.title}-${schedule.academic_year}`.replace(/[^A-Za-z0-9-]+/g, '-').replace(/-+/g, '-');
        return single ? `${base}-CC${single.cc}.pdf` : `${base}.pdf`;
    }

    private async photoDataUri(s: StudentRow): Promise<string | null> {
        const url = s.photo_blue_bg_url || s.photograph_url;
        if (!url) return null;
        try {
            const { buffer, mime } = await this.storage.getFile(this.storage.extractKeyFromUrl(url));
            if (!/^image\/(png|jpe?g)$/.test(mime)) return null;
            return `data:${mime};base64,${buffer.toString('base64')}`;
        } catch (e) {
            this.logger.warn(`Could not embed photo for C.C. ${s.cc}: ${(e as Error).message}`);
            return null;
        }
    }

    private async photos(students: StudentRow[]): Promise<Map<number, string | null>> {
        const out = new Map<number, string | null>();
        for (let i = 0; i < students.length; i += PHOTO_CONCURRENCY) {
            const batch = students.slice(i, i + PHOTO_CONCURRENCY);
            const got = await Promise.all(batch.map((s) => this.photoDataUri(s)));
            batch.forEach((s, j) => out.set(s.cc, got[j]));
        }
        return out;
    }

    /** TAFSD-632: the name the footer prints under ISSUED BY: the user's full name, else the username as stored. */
    private async issuerName(username: string | null | undefined): Promise<string> {
        const u = username?.trim();
        if (!u || u === 'system') return '';
        const row = await this.prisma.users.findUnique({ where: { username: u }, select: { full_name: true } });
        return row?.full_name?.trim() || u;
    }

    /**
     * TAFSD-632: every PDF carries the moment it is generated and who generated it (`issuedBy`),
     * not the date the document was first issued.
     */
    private async render(
        schedule: ScheduleRow,
        docs: { student_id: number; class_id: number; section_id: number | null; campus_id: number; serial_no: number; issued_at: Date; doc_type: string }[],
        students: Map<number, StudentRow>,
        issuedBy: string,
        /** TAFSD-677: per student, the time and name to print instead of now and issuedBy. */
        stamps?: Map<number, { at: Date; by: string }>,
    ): Promise<{ buffer: Buffer; photos: Map<number, string | null> }> {
        const generatedAt = new Date();
        // TAFSD-657: each document prints the campus it was issued for. Those are the schedule's own
        // (a campus with documents can't be taken off it); any other is looked up, never guessed.
        const campuses = new Map<number, SampleCampus>(campusesOf(schedule).map((c) => [c.id, c]));
        const missing = [...new Set(docs.map((d) => d.campus_id))].filter((c) => !campuses.has(c));
        if (missing.length) {
            for (const c of await this.prisma.campuses.findMany({ where: { id: { in: missing } }, select: CAMPUS_SELECT })) campuses.set(c.id, c);
        }
        const sectionIds = [...new Set(docs.map((d) => d.section_id).filter((x): x is number => x != null))];
        const sections = new Map(
            (await this.prisma.sections.findMany({ where: { id: { in: sectionIds } }, select: { id: true, description: true } })).map(
                (x) => [x.id, x.description],
            ),
        );
        const classNames = new Map(schedule.exam_schedule_classes.map((c) => [c.class_id, c.classes.description]));
        const ordered = [...docs].sort(
            (a, b) =>
                a.class_id - b.class_id ||
                (sections.get(a.section_id ?? -1) ?? '').localeCompare(sections.get(b.section_id ?? -1) ?? '') ||
                (students.get(a.student_id)?.full_name ?? '').localeCompare(students.get(b.student_id)?.full_name ?? ''),
        );
        const photos = await this.photos(ordered.map((d) => students.get(d.student_id)!).filter(Boolean));
        // TAFSD-673: an A Level document lists only the student's own subjects' papers.
        const subjectClasses = subjectClassIdsOf(schedule);
        const subjects = await this.subjectsOf(
            schedule.academic_year,
            ordered.filter((d) => subjectClasses.has(d.class_id)).map((d) => d.student_id),
        );
        const pages = ordered.map((d) =>
            this.page(
                schedule,
                d,
                campuses.get(d.campus_id)!,
                students.get(d.student_id)!,
                classNames,
                sections,
                photos,
                stamps?.get(d.student_id) ?? { at: generatedAt, by: issuedBy },
                papersForStudent(
                    schedule.exam_schedule_papers,
                    d.class_id,
                    subjectClasses.has(d.class_id) ? (subjects.get(d.student_id) ?? new Set<string>()) : null,
                ),
            ),
        );
        // TAFSD-555: render one front page per class and give its documents the room that held on one sheet.
        // TAFSD-657: per campus too, since each campus's footer takes its own room.
        const slack = new Map<string, number>();
        const slackKey = (d: { class_id: number; campus_id: number }) => `${d.class_id}:${d.campus_id}`;
        for (const [i, d] of ordered.entries()) {
            if (slack.has(slackKey(d)) || !pages[i].frontNotes.length) continue;
            slack.set(slackKey(d), (await settleFrontFit(pages[i])).slack);
        }
        for (const [i, d] of ordered.entries()) pages[i].frontSlack = slack.get(slackKey(d)) ?? 0;
        const element = React.createElement(ExamDocumentsPDF, { pages, title: schedule.title }) as any;
        return { buffer: Buffer.from(await renderToBuffer(element)), photos };
    }

    private page(
        schedule: ScheduleRow,
        doc: { class_id: number; section_id: number | null; serial_no: number; issued_at: Date },
        campus: SampleCampus,
        s: StudentRow,
        classNames: Map<number, string>,
        sections: Map<number, string>,
        photos: Map<number, string | null>,
        generated: { at: Date; by: string },
        papers: ScheduleRow['exam_schedule_papers'],
    ): ExamDocPage {
        const father = fatherOf(s);
        return buildExamDocPage({
            schedule: {
                title: schedule.title,
                segmentLine: schedule.segment_line,
                academicYear: schedule.academic_year,
                notes: schedule.notes,
                documentNotes: schedule.document_notes ?? [],
                backNotice: { subtitle: schedule.back_notice_subtitle, items: schedule.back_notice_items ?? [] },
                reportingTime: schedule.reporting_time,
                campusName: campus.campus_name,
                campusAddress: campus.address,
                campusUan: campus.uan_number,
                campusFooter: campus.document_footer,
                papers,
            },
            classId: doc.class_id,
            className: classNames.get(doc.class_id) ?? s.classes?.description ?? '',
            sectionName: doc.section_id != null ? sections.get(doc.section_id) ?? null : null,
            serialNo: doc.serial_no,
            issuedAt: generated.at,
            issuedBy: generated.by,
            student: {
                cc: s.cc,
                gr: s.gr_number,
                fullName: s.full_name,
                father,
                dob: s.dob,
                gender: s.gender,
                discipline: s.student_admissions[0]?.discipline ?? null,
            },
            photo: photos.get(s.cc) ?? null,
        });
    }
}
