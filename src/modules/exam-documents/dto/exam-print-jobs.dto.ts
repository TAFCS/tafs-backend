import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
    ArrayMaxSize,
    IsArray,
    IsBoolean,
    IsIn,
    IsInt,
    IsOptional,
    IsString,
    Matches,
    Max,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator';
import type { ExamDocType } from '../exam-document-rules';

/** `campus_ids=1,2` or `campus_ids=1&campus_ids=2` both arrive as [1, 2]. */
const toIntArray = ({ value }: { value: unknown }) => {
    if (value == null || value === '') return undefined;
    const parts = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(','));
    return parts.map((p) => p.trim()).filter(Boolean).map(Number);
};

/** Same for string lists: `released=RELEASED,NOT_RELEASED`. */
const toStringArray = ({ value }: { value: unknown }) => {
    if (value == null || value === '') return undefined;
    const parts = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(','));
    return parts.map((p) => p.trim()).filter(Boolean);
};

/** A date, or a date and time ("2026-12-04T09:30"), read as Karachi time. */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;

export const DOC_SOURCES = ['AUTO', 'STAFF'] as const;
export const RELEASE_STATES = ['RELEASED', 'NOT_RELEASED'] as const;
export const PRINT_STATES = ['PRINTED', 'NOT_PRINTED'] as const;
export const PRINT_JOB_MODES = ['SELECTED', 'FILTERS'] as const;
/** TAFSD-650: PDF, everything merged into one; ZIP, one PDF per student. */
export const PRINT_JOB_OUTPUTS = ['PDF', 'ZIP'] as const;
export type PrintJobOutput = (typeof PRINT_JOB_OUTPUTS)[number];
const DOC_TYPES: ExamDocType[] = ['ADMIT_CARD', 'STATEMENT_OF_ENTRY'];

/**
 * TAFSD-661: the Issued documents page's filters. Every one is multi-select and an
 * empty one means all. The two-valued ones (source, released, printed) narrow only
 * when exactly one value is ticked.
 */
export class ExamDocumentFiltersDto {
    @ApiPropertyOptional({ type: [Number], description: 'The campus each document was issued for' })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    campus_ids?: number[];

    @ApiPropertyOptional({ type: [Number] })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    schedule_ids?: number[];

    @ApiPropertyOptional({ type: [Number], description: 'The class the student was in when it was issued' })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    class_ids?: number[];

    @ApiPropertyOptional({ type: [Number] })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    section_ids?: number[];

    @ApiPropertyOptional({ enum: DOC_TYPES, isArray: true })
    @IsOptional()
    @Transform(toStringArray)
    @IsIn(DOC_TYPES, { each: true })
    doc_types?: ExamDocType[];

    @ApiPropertyOptional({ enum: DOC_SOURCES, isArray: true, description: 'AUTO: issued by a payment. STAFF: issued by a person' })
    @IsOptional()
    @Transform(toStringArray)
    @IsIn(DOC_SOURCES, { each: true })
    sources?: (typeof DOC_SOURCES)[number][];

    @ApiPropertyOptional({ enum: RELEASE_STATES, isArray: true })
    @IsOptional()
    @Transform(toStringArray)
    @IsIn(RELEASE_STATES, { each: true })
    released?: (typeof RELEASE_STATES)[number][];

    @ApiPropertyOptional({ enum: PRINT_STATES, isArray: true })
    @IsOptional()
    @Transform(toStringArray)
    @IsIn(PRINT_STATES, { each: true })
    printed?: (typeof PRINT_STATES)[number][];

    @ApiPropertyOptional({ example: '2026-12-04T09:00', description: 'Issued at or after, Karachi time' })
    @IsOptional()
    @IsString()
    @Matches(DATE_TIME)
    issued_from?: string;

    @ApiPropertyOptional({ example: '2026-12-04T18:00', description: 'Issued at or before, Karachi time (the whole minute, or the whole day for a bare date)' })
    @IsOptional()
    @IsString()
    @Matches(DATE_TIME)
    issued_to?: string;

    @ApiPropertyOptional({ type: [Number], description: 'TAFSD-650: only the documents these past issue runs issued or reprinted (each run: its schedule, its students)' })
    @IsOptional()
    @Transform(toIntArray)
    @IsInt({ each: true })
    run_ids?: number[];

    @ApiPropertyOptional({ description: 'Student name, C.C., G.R. or phone, matched as the student search does' })
    @IsOptional()
    @IsString()
    @MaxLength(100)
    q?: string;
}

export class ExamDocumentListQueryDto extends ExamDocumentFiltersDto {
    @ApiPropertyOptional({ default: 1 })
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number;

    @ApiPropertyOptional({ default: 50, maximum: 200 })
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(200)
    page_size?: number;
}

/** TAFSD-661: print the ticked documents (SELECTED) or everything matching the filters (FILTERS). */
export class ExamPrintJobCreateDto {
    @ApiProperty({ enum: PRINT_JOB_MODES })
    @IsIn(PRINT_JOB_MODES)
    mode!: (typeof PRINT_JOB_MODES)[number];

    @ApiPropertyOptional({ type: [Number], description: 'SELECTED: the document ids ticked' })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(1000)
    @Type(() => Number)
    @IsInt({ each: true })
    document_ids?: number[];

    @ApiPropertyOptional({ type: ExamDocumentFiltersDto, description: 'FILTERS: the page filters' })
    @IsOptional()
    @ValidateNested()
    @Type(() => ExamDocumentFiltersDto)
    filters?: ExamDocumentFiltersDto;

    @ApiProperty({ description: 'Leave out documents printed before, as bulk vouchers leave out ones already issued' })
    @IsBoolean()
    skip_printed!: boolean;

    @ApiPropertyOptional({ enum: PRINT_JOB_OUTPUTS, default: 'PDF', description: 'PDF: one merged PDF. ZIP: one PDF per student, named by G.R.' })
    @IsOptional()
    @IsIn(PRINT_JOB_OUTPUTS)
    output?: PrintJobOutput;
}
