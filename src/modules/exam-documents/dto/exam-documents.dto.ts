import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsDateString,
    IsIn,
    IsInt,
    IsNumber,
    IsObject,
    IsOptional,
    IsString,
    Matches,
    MaxLength,
    MinLength,
    ValidateNested,
} from 'class-validator';
import { BACK_NOTICE_MAX_ITEMS, BACK_NOTICE_MAX_ITEM_CHARS } from '../exam-notices';
import { EXAM_SCHEDULE_STATUSES, REPORTING_TIME_MAX_CHARS, ROSTER_STATES } from '../exam-document-rules';
import type { ExamScheduleStatus, RosterState } from '../exam-document-rules';
import { SCHEDULE_LAYOUTS } from '../exam-schedule-layouts';
import type { ScheduleLayout } from '../exam-schedule-layouts';

/** `campus_ids=1,2` or `campus_ids=1&campus_ids=2` both arrive as [1, 2]. */
const toIntArray = ({ value }: { value: unknown }) => {
    if (value == null || value === '') return undefined;
    const parts = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(','));
    return parts.map((p) => p.trim()).filter(Boolean).map(Number);
};
/** TAFSD-555: the most lines a front note may have; the front of a document stays one page. */
export const FRONT_NOTE_MAX_LINES = 12;

export const MISSING_DATA = ['photo', 'father', 'dob'] as const;
export type MissingData = (typeof MISSING_DATA)[number];
export const FEE_DATE_KINDS = ['SCHEDULE', 'OWN'] as const;
export type FeeDateKind = (typeof FEE_DATE_KINDS)[number];

const toStringArray = ({ value }: { value: unknown }) => {
    if (value == null || value === '') return undefined;
    return (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
};

export class ExamScheduleListQueryDto {
    @ApiPropertyOptional({ type: [Number] })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    campus_ids?: number[];

    /** TAFSD-691: schedules covering any of these classes. */
    @ApiPropertyOptional({ type: [Number] })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    class_ids?: number[];

    @ApiPropertyOptional({ example: '2026-2027' })
    @IsOptional()
    @IsString()
    @MaxLength(10)
    academic_year?: string;

    @ApiPropertyOptional({ description: 'Title, segment line or reference number' })
    @IsOptional()
    @IsString()
    @MaxLength(100)
    q?: string;
}

export class ExamPaperDto {
    @ApiProperty()
    @Type(() => Number)
    @IsInt()
    class_id!: number;

    @ApiProperty({ example: '2026-12-11' })
    @IsDateString()
    paper_date!: string;

    @ApiProperty({ example: '8:00 – 11:30' })
    @IsString()
    @MinLength(1)
    @MaxLength(60)
    time_text!: string;

    @ApiProperty({ example: 'BIOLOGY / COMPUTER PRACTICAL' })
    @IsString()
    @MinLength(1)
    @MaxLength(255)
    subject!: string;

    @ApiPropertyOptional({ example: '2059 / 01' })
    @IsOptional()
    @IsString()
    @MaxLength(40)
    code?: string;
}

/** TAFSD-657: the campuses a schedule serves, at least one. */
const CAMPUS_IDS_MAX = 20;

export class ExamScheduleUpsertDto {
    @ApiProperty({ type: [Number], description: 'TAFSD-657: every campus the schedule serves. Students of any of them can be issued a document.' })
    @Transform(toIntArray)
    @IsArray()
    @ArrayMinSize(1, { message: 'Choose at least one campus' })
    @ArrayMaxSize(CAMPUS_IDS_MAX)
    @IsInt({ each: true })
    campus_ids!: number[];

    /** TAFSD-522: a session, "YYYY-YYYY" with consecutive years (checked in the service). */
    @ApiProperty({ example: '2026-2027' })
    @IsString()
    @Matches(/^\d{4}-\d{4}$/, { message: 'academic_year must be a session like 2026-2027' })
    academic_year!: string;

    @ApiProperty({ example: 'FIRST SEMESTER ASSESSMENTS' })
    @IsString()
    @MinLength(2)
    @MaxLength(150)
    title!: string;

    /** TAFSD-591: the schedule sheet's heading. Empty: "SCHEDULE OF " + the title. */
    @ApiPropertyOptional({ example: 'SCHEDULE OF FIRST SEMESTER ASSESSMENTS' })
    @IsOptional()
    @IsString()
    @MaxLength(200)
    schedule_heading?: string;

    @ApiPropertyOptional({ example: 'SENIOR CAMBRIDGE' })
    @IsOptional()
    @IsString()
    @MaxLength(150)
    segment_line?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(100)
    reference_no?: string;

    /** TAFSD-525: which of the school's sheets the Excel export copies. Left out: taken from the classes. */
    @ApiPropertyOptional({ enum: SCHEDULE_LAYOUTS })
    @IsOptional()
    @IsIn(SCHEDULE_LAYOUTS)
    layout?: ScheduleLayout;

    @ApiProperty({ description: 'Every fee head dated on or before this must be settled', example: '2026-12-01' })
    @IsDateString()
    fee_date!: string;

    @ApiPropertyOptional({ example: '2026-12-09' })
    @IsOptional()
    @IsDateString()
    issue_from?: string;

    @ApiProperty({ type: [String] })
    @IsArray()
    @ArrayMaxSize(30)
    @IsString({ each: true })
    @MaxLength(600, { each: true })
    notes!: string[];

    @ApiPropertyOptional({
        type: [String],
        description:
            'TAFSD-555: the note on the front of every statement of entry and admit card. Empty: the two standard lines.',
    })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(FRONT_NOTE_MAX_LINES)
    @IsString({ each: true })
    @MaxLength(250, { each: true })
    document_notes?: string[];

    @ApiPropertyOptional({
        type: [String],
        description:
            'TAFSD-631: the rules on the back of every statement of entry. Empty: the standard notice for each class. **word** is bold, a line starting with "- " is a sub-point, {ASSESSMENT} is the schedule title.',
    })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(BACK_NOTICE_MAX_ITEMS)
    @IsString({ each: true })
    @MaxLength(BACK_NOTICE_MAX_ITEM_CHARS, { each: true })
    back_notice_items?: string[];

    @ApiPropertyOptional({ description: 'TAFSD-631: the line under NOTICE TO CANDIDATES. Empty: the standard one.' })
    @IsOptional()
    @IsString()
    @MaxLength(200)
    back_notice_subtitle?: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'Push title when a document is released', example: '{DOC} ready' })
    @IsString()
    @MinLength(1)
    @MaxLength(80)
    app_push_title!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'Push text when a document is released', example: "{STUDENT_FULL}'s {ASSESSMENT} {DOC} is in the app." })
    @IsString()
    @MinLength(1)
    @MaxLength(300)
    app_push_body!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'Message on the released document card and above the document', example: 'Please check the papers, dates and timings.' })
    @IsString()
    @MinLength(1)
    @MaxLength(500)
    app_card_message!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'On-hold card title', example: '{DOC} on hold' })
    @IsString()
    @MinLength(1)
    @MaxLength(80)
    app_held_title!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'On-hold card text when billed fees are due' })
    @IsString()
    @MinLength(1)
    @MaxLength(400)
    app_held_due!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'On-hold card text when billed fees are due and more are not billed yet' })
    @IsString()
    @MinLength(1)
    @MaxLength(400)
    app_held_due_unbilled!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'On-hold card text when only fees not billed yet are owed' })
    @IsString()
    @MinLength(1)
    @MaxLength(400)
    app_held_unbilled!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'On-hold card first-paper line', example: 'First paper: {FIRST_PAPER}' })
    @IsString()
    @MinLength(1)
    @MaxLength(80)
    app_held_first_paper!: string;

    /** TAFSD-676: required; {PLACEHOLDERS} are filled per student (exam-app-texts.ts). */
    @ApiProperty({ description: 'On-hold card pay button', example: 'Pay fees' })
    @IsString()
    @MinLength(1)
    @MaxLength(30)
    app_held_button!: string;

    @ApiPropertyOptional({ example: '7:45 AM', description: 'TAFSD-632: when students must report, printed as REPORT BY on every statement of entry. Empty: a dash.' })
    @IsOptional()
    @IsString()
    @MaxLength(REPORTING_TIME_MAX_CHARS)
    reporting_time?: string;

    @ApiProperty({ type: [Number] })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(25)
    @Type(() => Number)
    @IsInt({ each: true })
    class_ids!: number[];

    @ApiProperty({ type: [ExamPaperDto] })
    @IsArray()
    @ArrayMaxSize(400)
    @ValidateNested({ each: true })
    @Type(() => ExamPaperDto)
    papers!: ExamPaperDto[];
}

/** TAFSD-525: one paper row of a preset, without a date. */
export class ExamPresetRowDto {
    @ApiProperty({ example: '8:00 – 11:30' })
    @IsString()
    @MaxLength(60)
    time!: string;

    @ApiProperty({ description: 'class id → subject', example: { '18': 'PHYSICS PRACTICAL' } })
    @IsObject()
    cells!: Record<string, string>;

    @ApiPropertyOptional({ description: "class id → that class's own time, when it differs from the row's (TAFSD-690: every layout)" })
    @IsOptional()
    @IsObject()
    times?: Record<string, string>;

    @ApiPropertyOptional({ description: 'TAFSD-658: class id → syllabus / component code', example: { '20': '9700 / 22' } })
    @IsOptional()
    @IsObject()
    codes?: Record<string, string>;
}

/** TAFSD-525: save a schedule's layout, classes, subjects and notes as a preset. */
export class ExamPresetCreateDto {
    @ApiProperty({ example: 'First Semester — Senior Cambridge' })
    @IsString()
    @MinLength(2)
    @MaxLength(150)
    name!: string;

    @ApiProperty({ enum: SCHEDULE_LAYOUTS })
    @IsIn(SCHEDULE_LAYOUTS)
    layout!: ScheduleLayout;

    @ApiProperty()
    @IsString()
    @MinLength(2)
    @MaxLength(150)
    title!: string;

    /** TAFSD-591: the schedule sheet's heading. Empty: "SCHEDULE OF " + the title. */
    @ApiPropertyOptional({ example: 'SCHEDULE OF FIRST SEMESTER ASSESSMENTS' })
    @IsOptional()
    @IsString()
    @MaxLength(200)
    schedule_heading?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(150)
    segment_line?: string;

    @ApiProperty({ type: [Number] })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(25)
    @Type(() => Number)
    @IsInt({ each: true })
    class_ids!: number[];

    @ApiProperty({ type: [ExamPresetRowDto] })
    @IsArray()
    @ArrayMaxSize(60)
    @ValidateNested({ each: true })
    @Type(() => ExamPresetRowDto)
    rows!: ExamPresetRowDto[];

    @ApiProperty({ type: [String] })
    @IsArray()
    @ArrayMaxSize(30)
    @IsString({ each: true })
    @MaxLength(600, { each: true })
    notes!: string[];

    @ApiPropertyOptional({
        type: [String],
        description:
            'TAFSD-555: the note on the front of every statement of entry and admit card. Empty: the two standard lines.',
    })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(FRONT_NOTE_MAX_LINES)
    @IsString({ each: true })
    @MaxLength(250, { each: true })
    document_notes?: string[];

    @ApiPropertyOptional({
        type: [String],
        description:
            'TAFSD-631: the rules on the back of every statement of entry. Empty: the standard notice for each class. **word** is bold, a line starting with "- " is a sub-point, {ASSESSMENT} is the schedule title.',
    })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(BACK_NOTICE_MAX_ITEMS)
    @IsString({ each: true })
    @MaxLength(BACK_NOTICE_MAX_ITEM_CHARS, { each: true })
    back_notice_items?: string[];

    @ApiPropertyOptional({ description: 'TAFSD-631: the line under NOTICE TO CANDIDATES. Empty: the standard one.' })
    @IsOptional()
    @IsString()
    @MaxLength(200)
    back_notice_subtitle?: string;

    @ApiPropertyOptional({ example: '7:45 AM', description: 'TAFSD-632: when students must report, printed as REPORT BY on every statement of entry. Empty: a dash.' })
    @IsOptional()
    @IsString()
    @MaxLength(REPORTING_TIME_MAX_CHARS)
    reporting_time?: string;
}

export class ExamScheduleStatusDto {
    @ApiProperty({ enum: EXAM_SCHEDULE_STATUSES })
    @IsIn(EXAM_SCHEDULE_STATUSES)
    status!: ExamScheduleStatus;
}

export class ExamRosterQueryDto {
    @ApiPropertyOptional({ type: [Number] })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    campus_ids?: number[];

    @ApiPropertyOptional({ type: [Number] })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    class_ids?: number[];

    @ApiPropertyOptional({ type: [Number] })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    section_ids?: number[];

    @ApiPropertyOptional({ type: [String], enum: ROSTER_STATES })
    @IsOptional()
    @Transform(toStringArray)
    @IsIn(ROSTER_STATES, { each: true })
    states?: RosterState[];

    @ApiPropertyOptional({ description: 'C.C., G.R. or name' })
    @IsOptional()
    @IsString()
    @MaxLength(100)
    q?: string;

    @ApiPropertyOptional({ type: [String], description: "Discipline names as the Student Directory sends them; 'none' for no discipline" })
    @IsOptional()
    @Transform(toStringArray)
    @IsString({ each: true })
    @MaxLength(50, { each: true })
    disciplines?: string[];

    @ApiPropertyOptional({ enum: ['true', 'false'] })
    @IsOptional()
    @IsIn(['true', 'false'])
    has_photo?: 'true' | 'false';

    @ApiPropertyOptional({ type: [String], enum: MISSING_DATA, description: 'Students missing any of these' })
    @IsOptional()
    @Transform(toStringArray)
    @IsIn(MISSING_DATA, { each: true })
    missing?: MissingData[];

    @ApiPropertyOptional({ type: [String], enum: FEE_DATE_KINDS, description: "SCHEDULE: checked against the schedule's fee date; OWN: given their own" })
    @IsOptional()
    @Transform(toStringArray)
    @IsIn(FEE_DATE_KINDS, { each: true })
    fee_date_kinds?: FeeDateKind[];
}

export class ExamScheduleFeeDateDto {
    @ApiProperty({ example: '2026-12-01' })
    @IsDateString()
    fee_date!: string;
}

export class ExamStudentFeeDatesDto {
    @ApiProperty({ type: [Number] })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(800)
    @Type(() => Number)
    @IsInt({ each: true })
    student_ids!: number[];

    @ApiProperty({ nullable: true, example: '2026-11-01', description: "null puts them back on the schedule's fee date" })
    @IsOptional()
    @IsDateString()
    fee_date!: string | null;

    @ApiPropertyOptional({ description: 'Why these students get a different fee date' })
    @IsOptional()
    @IsString()
    @MaxLength(500)
    reason?: string;
}

export class ExamFeeDatePreviewDto {
    @ApiProperty({ type: [Number] })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(3000)
    @Type(() => Number)
    @IsInt({ each: true })
    student_ids!: number[];

    @ApiProperty({ example: '2026-11-01' })
    @IsDateString()
    fee_date!: string;
}

export class ExamIssueDto {
    @ApiProperty({ type: [Number], description: 'C.C. numbers. Cleared students get a new document, holders a reprint.' })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(800)
    @Type(() => Number)
    @IsInt({ each: true })
    student_ids!: number[];

    @ApiPropertyOptional({
        description:
            'TAFSD-543: leave students who already hold a document alone (they show in the report as already issued) instead of reprinting them. For "issue to the whole class" runs.',
    })
    @IsOptional()
    @IsBoolean()
    skip_holders?: boolean;
}

/** TAFSD-630: the schedule's "Auto-release when dues are cleared" switch and its message. */
export class ExamAutoReleaseDto {
    @ApiProperty({ description: 'On: a counter or bank deposit that clears a student issues and releases their document, once staff have released one by hand.' })
    @IsBoolean()
    enabled!: boolean;

    @ApiPropertyOptional({ description: 'Sent with every automatic release from this schedule. Empty: no message.' })
    @IsOptional()
    @IsString()
    @MaxLength(300)
    message?: string | null;
}

/** TAFSD-630: what the counter is about to pay, for the line under the amount. */
export class ExamAutoReleasePreviewDto {
    @ApiProperty()
    @Type(() => Number)
    @IsInt()
    student_id!: number;

    @ApiPropertyOptional({ description: 'The voucher being paid.' })
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    voucher_id?: number;

    @ApiPropertyOptional({ description: 'The planned payment per voucher head id, exactly as Receive Deposit sends it.' })
    @IsOptional()
    @IsObject()
    distributions?: Record<string, number>;

    @ApiPropertyOptional({ description: 'Total paid to arrear surcharges.' })
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    surcharge_amount?: number;
}

/** TAFSD-544: release issued documents to the parent app. */
export class ExamReleaseDto {
    @ApiProperty({ type: [Number], description: 'C.C. numbers. Only students holding a document from this schedule are released.' })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(800)
    @Type(() => Number)
    @IsInt({ each: true })
    student_ids!: number[];

    @ApiPropertyOptional({ description: 'Shown on the card, above the document and in the push. Same text for every student in the release.' })
    @IsOptional()
    @IsString()
    @MaxLength(300)
    message?: string;
}

/** TAFSD-544: take released documents back out of the parent app. */
export class ExamUnreleaseDto {
    @ApiProperty({ type: [Number], description: 'C.C. numbers whose released document should leave the parent app.' })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(800)
    @Type(() => Number)
    @IsInt({ each: true })
    student_ids!: number[];
}

/** TAFSD-656: up to a full roster (ROSTER_CAP), so a schedule can be emptied in one go. */
export class ExamUnissueDto {
    @ApiProperty({ type: [Number], description: 'C.C. numbers whose document on this schedule should be taken back.' })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(3000)
    @Type(() => Number)
    @IsInt({ each: true })
    student_ids!: number[];
}

export class ExamOverrideDto {
    @ApiProperty()
    @Type(() => Number)
    @IsInt()
    student_id!: number;

    @ApiProperty({ description: 'Why the document is issued although dues are outstanding' })
    @IsString()
    @MinLength(5)
    @MaxLength(500)
    reason!: string;
}

/** TAFSD-555: a paper as the editor has it so far; anything not filled in yet is laid out with a stand-in. */
export class ExamFrontPreviewPaperDto {
    @ApiProperty()
    @Type(() => Number)
    @IsInt()
    class_id!: number;

    @ApiPropertyOptional({ example: '2026-12-11' })
    @IsOptional()
    @IsDateString()
    paper_date?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(60)
    time_text?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(255)
    subject?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(40)
    code?: string;
}

/**
 * TAFSD-555: the unsaved schedule the editor's live preview lays out. Looser than a save: lines
 * may run over the limits, so the preview can show how far over they are.
 */
export class ExamFrontNotePreviewDto {
    @ApiProperty({ type: [Number], description: "TAFSD-657: the draft's campuses. The preview lays out the one with the longest footer." })
    @Transform(toIntArray)
    @IsArray()
    @ArrayMinSize(1, { message: 'Choose at least one campus' })
    @ArrayMaxSize(CAMPUS_IDS_MAX)
    @IsInt({ each: true })
    campus_ids!: number[];

    @ApiPropertyOptional({ example: '2026-2027' })
    @IsOptional()
    @IsString()
    @MaxLength(20)
    academic_year?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(150)
    title?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(150)
    segment_line?: string;

    @ApiProperty({ type: [String] })
    @IsArray()
    @ArrayMaxSize(40)
    @IsString({ each: true })
    @MaxLength(1000, { each: true })
    document_notes!: string[];

    @ApiPropertyOptional({
        type: [String],
        description:
            'TAFSD-631: the rules on the back of every statement of entry. Empty: the standard notice for each class. **word** is bold, a line starting with "- " is a sub-point, {ASSESSMENT} is the schedule title.',
    })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(60)
    @IsString({ each: true })
    @MaxLength(2000, { each: true })
    back_notice_items?: string[];

    @ApiPropertyOptional({ description: 'TAFSD-631: the line under NOTICE TO CANDIDATES. Empty: the standard one.' })
    @IsOptional()
    @IsString()
    @MaxLength(200)
    back_notice_subtitle?: string;

    @ApiPropertyOptional({ example: '7:45 AM', description: 'TAFSD-632: when students must report, printed as REPORT BY on every statement of entry. Empty: a dash.' })
    @IsOptional()
    @IsString()
    @MaxLength(REPORTING_TIME_MAX_CHARS)
    reporting_time?: string;

    @ApiPropertyOptional({ type: [String], description: "TAFSD-631: the schedule sheet's notes, for the results / PTM line a standard back page ends with." })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(40)
    @IsString({ each: true })
    @MaxLength(1000, { each: true })
    notes?: string[];

    @ApiProperty({ type: [Number] })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(25)
    @Type(() => Number)
    @IsInt({ each: true })
    class_ids!: number[];

    @ApiProperty({ type: [ExamFrontPreviewPaperDto] })
    @IsArray()
    @ArrayMaxSize(400)
    @ValidateNested({ each: true })
    @Type(() => ExamFrontPreviewPaperDto)
    papers!: ExamFrontPreviewPaperDto[];

    @ApiPropertyOptional({ description: 'The class whose front page to return. Left out: the tightest.' })
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    class_id?: number;
}
