import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { fee_status_enum, student_status } from '@prisma/client';
import {
  toNumberArray,
  toStringArray,
} from '../../../common/transforms/query-array.transform';
import { SEVERITY_BAND_IDS, SeverityBand } from '../defaulter-severity';
import { FEE_POSITION_LAYOUTS, type FeePositionLayout } from '../fee-position';
import {
  COLLECTION_BUCKETS,
  COLLECTION_GROUP_BY,
  COLLECTION_SUMMARY_BY,
  type CollectionBucket,
  type CollectionGroupBy,
  type CollectionSummaryBy,
} from '../collections-summary';

function toOptionalBoolean({ value }: { value: unknown }): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value as boolean;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export class FinancialReportQueryDto {
  @IsDateString()
  @Matches(DATE_ONLY, { message: 'from_date must be YYYY-MM-DD' })
  from_date: string;

  @IsDateString()
  @Matches(DATE_ONLY, { message: 'to_date must be YYYY-MM-DD' })
  to_date: string;

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  campus_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  class_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  section_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  segment_id?: number[];

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsEnum(student_status, { each: true })
  student_status?: student_status[];

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  is_fee_endowment?: boolean;

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  is_complementary?: boolean;

  /** Filter by the class the student graduated from (students.graduated_from_class_id). */
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  graduated_from_class_id?: number[];

  /** Graduation academic-year ranges, "YYYY-YYYY", comma-joined for several
   *  (TAFSD-674: every filter is multi-select) — see buildGraduationFilterWhere. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{4}(,\d{4}-\d{4})*$/, {
    message: 'graduated_year_range must be YYYY-YYYY, comma-joined for several years',
  })
  graduated_year_range?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number = 50;
}

export class ListFeeHeadsQueryDto extends FinancialReportQueryDto {
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsEnum(fee_status_enum, { each: true })
  status?: fee_status_enum[];

  @IsOptional()
  @IsIn(['heads', 'student', 'fee_type', 'period', 'class', 'fee_date'])
  view?: 'heads' | 'student' | 'fee_type' | 'period' | 'class' | 'fee_date';
}

export class ListDepositsQueryDto extends FinancialReportQueryDto {
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsString({ each: true })
  payment_method?: string[];

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsString({ each: true })
  bank_name?: string[];
}

const YEAR_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export class ListFeeMatrixQueryDto {
  @IsString()
  @Matches(YEAR_MONTH, { message: 'from_month must be YYYY-MM' })
  from_month: string;

  @IsString()
  @Matches(YEAR_MONTH, { message: 'to_month must be YYYY-MM' })
  to_month: string;

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  campus_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  class_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  section_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  segment_id?: number[];

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsEnum(student_status, { each: true })
  student_status?: student_status[];

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  is_fee_endowment?: boolean;

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  is_complementary?: boolean;

  /** Filter by the class the student graduated from (students.graduated_from_class_id). */
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  graduated_from_class_id?: number[];

  /** Graduation academic-year ranges, "YYYY-YYYY", comma-joined for several
   *  (TAFSD-674: every filter is multi-select) — see buildGraduationFilterWhere. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{4}(,\d{4}-\d{4})*$/, {
    message: 'graduated_year_range must be YYYY-YYYY, comma-joined for several years',
  })
  graduated_year_range?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cc?: number;

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsEnum(fee_status_enum, { each: true })
  status?: fee_status_enum[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number = 25;
}

export class ExportFeeMatrixQueryDto extends ListFeeMatrixQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv'])
  format?: 'xlsx' | 'csv';
}

/**
 * The campus/class/section/segment/status/graduation scope block shared by every
 * financial report, lifted out so the Defaulters report reuses one definition
 * instead of adding a third copy.
 *
 * FinancialReportQueryDto and ListFeeMatrixQueryDto still declare these fields
 * themselves and are NOT re-parented here — that would be a behaviour-neutral
 * refactor of three live reports for no gain in this change. They remain
 * structurally assignable to this type, which is all buildStudentWhere needs.
 */
export class StudentScopeFilterQueryDto {
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  campus_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  class_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  section_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  segment_id?: number[];

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsEnum(student_status, { each: true })
  student_status?: student_status[];

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  is_fee_endowment?: boolean;

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  is_complementary?: boolean;

  /** Filter by the class the student graduated from (students.graduated_from_class_id). */
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  graduated_from_class_id?: number[];

  /** Graduation academic-year ranges, "YYYY-YYYY", comma-joined for several
   *  (TAFSD-674: every filter is multi-select) — see buildGraduationFilterWhere. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{4}(,\d{4}-\d{4})*$/, {
    message: 'graduated_year_range must be YYYY-YYYY, comma-joined for several years',
  })
  graduated_year_range?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5000)
  limit?: number = 50;
}

export type DefaulterView = 'students' | 'by_class' | 'by_campus' | 'aging';
export type DefaulterSortField =
  | 'months_behind'
  | 'arrears_outstanding'
  | 'oldest_arrear'
  | 'arrear_head_count'
  | 'student_name'
  | 'months_unpaid_total'
  | 'last_billed';

/**
 * Deliberately not extending FinancialReportQueryDto: its from_date/to_date are
 * required and meaningless here. The Defaulters report is "as of a date", not a
 * date range.
 */
export class ListDefaultersQueryDto extends StudentScopeFilterQueryDto {
  /**
   * Cutoff, mirroring computeArrears' targetFeeDate: heads with fee_date
   * STRICTLY BEFORE this date count as arrears. A head dated exactly
   * as_of_date does not. Defaults to today.
   */
  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY, { message: 'as_of_date must be YYYY-MM-DD' })
  as_of_date?: string;

  /** Width of the payment-history strip, in calendar months ending at as_of_date's month. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(24)
  strip_months?: number = 12;

  @IsOptional()
  @IsIn(['students', 'by_class', 'by_campus', 'aging'])
  view?: DefaulterView;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  min_months_behind?: number = 1;

  /**
   * Upper bound on months_behind, inclusive. Omit for no cap (default). Paired
   * with min_months_behind to express the school's N-month filter variants
   * ("4 & 5 months defaulters" -> min=4, max=5; "6+ months" -> min=6, no max).
   * Like min_months_behind, this does not apply to EXPIRING rows — those are
   * months_behind=0 by construction.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  max_months_behind?: number;

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(SEVERITY_BAND_IDS, { each: true })
  severity?: SeverityBand[];

  /**
   * Excludes lps_outstanding and last_payment on purpose: sorting runs over the
   * whole filtered set before pagination, but those two are only computed for
   * the page slice. Offering them would mean LPS and deposit aggregates for
   * every scoped student on every request.
   */
  @IsOptional()
  @IsIn([
    'months_behind',
    'arrears_outstanding',
    'oldest_arrear',
    'arrear_head_count',
    'student_name',
    'months_unpaid_total',
    'last_billed',
  ])
  sort_by?: DefaulterSortField;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_dir?: 'asc' | 'desc';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cc?: number;

  /**
   * "YYYY-MM". Narrows the report to students who still owe a fee head whose
   * fee_date falls in that calendar month (and before as_of_date) — "who
   * defaulted on the August fee". By fee_date, i.e. the month the money was
   * expected, not the head's target month.
   */
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'arrear_month must be YYYY-MM' })
  arrear_month?: string;

  /**
   * TAFSD-764: "YYYY-MM", one or several. Only students whose latest voucher
   * (not VOID, fee_date on or before as_of) is for one of these fee months, e.g.
   * "2026-11" = billed up to November, December held back.
   */
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { each: true, message: 'last_billed_month must be YYYY-MM' })
  last_billed_month?: string[];
}

/** The defaulters sheet's columns, in sheet order — what the export's column picker chooses from (TAFSD-301). */
export const DEFAULTER_COLUMN_KEYS = [
  'sno',
  'cc',
  'gr',
  'link_to_gr',
  'level',
  'name',
  'status',
  'contact',
  'last_billed',
  'not_billed',
  'months_unpaid',
  'months',
  'amount',
  'remarks',
] as const;
export type DefaulterColumnKey = (typeof DEFAULTER_COLUMN_KEYS)[number];

/**
 * The sheet when no columns are picked: the school's standard sheet. The
 * TAFSD-764 billing columns (last_billed, not_billed, months_unpaid) are
 * opt-in, so the printed sheet and the fee date report keep their layout.
 */
export const DEFAULTER_DEFAULT_COLUMN_KEYS: readonly DefaulterColumnKey[] = DEFAULTER_COLUMN_KEYS.filter(
  (k) => k !== 'last_billed' && k !== 'not_billed' && k !== 'months_unpaid',
);

export const DEFAULTER_GROUP_BY = ['class', 'section', 'family'] as const;
export type DefaulterGroupBy = (typeof DEFAULTER_GROUP_BY)[number];

/** TAFSD-764: the defaulters export also groups by last billed month; the other sheets don't carry it. */
export const DEFAULTERS_EXPORT_GROUP_BY = [...DEFAULTER_GROUP_BY, 'last_billed'] as const;
export type DefaultersExportGroupBy = (typeof DEFAULTERS_EXPORT_GROUP_BY)[number];

export class ExportDefaultersQueryDto extends ListDefaultersQueryDto {
  /** pdf (TAFSD-417): a landscape print of the Excel sheet. */
  @IsOptional()
  @IsIn(['xlsx', 'csv', 'pdf'])
  format?: 'xlsx' | 'csv' | 'pdf';

  /**
   * TAFSD-417: the PDF's paper. A sheet too wide for A4 prints on A3
   * regardless. Omitted = A4.
   */
  @IsOptional()
  @IsIn(['A4', 'A3'])
  paper?: 'A4' | 'A3';

  /**
   * TAFSD-337: list the students in groups — by class, section or family —
   * each with a heading, a subtotal and a blank row before the next.
   */
  @IsOptional()
  @IsIn(DEFAULTERS_EXPORT_GROUP_BY)
  group_by?: DefaultersExportGroupBy;

  /**
   * TAFSD-355: how many month columns the sheet carries, ending at the as-of
   * month. Older owed months fold into EARLIER. Omitted = strip_months, the
   * page's own window.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(24)
  months_back?: number;

  /** TAFSD-293: list each owed fee head and its amount inside the month cells. */
  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  breakdown_by_head?: boolean;

  /**
   * TAFSD-301: the columns to include, from DEFAULTER_COLUMN_KEYS. Always
   * written in the standard order whatever order they arrive in. Omitted =
   * every column (the full sheet).
   */
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @ArrayMinSize(1)
  @IsIn(DEFAULTER_COLUMN_KEYS, { each: true })
  columns?: DefaulterColumnKey[];
}

// Declared after DEFAULTER_COLUMN_KEYS / DEFAULTER_GROUP_BY: its decorators read them.
export class ExportFeeHeadsQueryDto extends ListFeeHeadsQueryDto {
  /** pdf: the school-format sheet as a PDF (TAFSD-306). */
  @IsOptional()
  @IsIn(['xlsx', 'csv', 'pdf'])
  format?: 'xlsx' | 'csv' | 'pdf';

  /** TAFSD-425: the PDF's paper; a sheet too wide for A4 prints on A3 regardless. Omitted = A4. */
  @IsOptional()
  @IsIn(['A4', 'A3'])
  paper?: 'A4' | 'A3';

  /**
   * TAFSD-341: the per-student sheet options, as on the defaulters export.
   * By student only; the other views ignore them.
   */
  @IsOptional()
  @IsIn(DEFAULTER_GROUP_BY)
  group_by?: DefaulterGroupBy;

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  breakdown_by_head?: boolean;

  /**
   * TAFSD-431: show each month's fee dates — a column per date when a month
   * has several (with the head breakdown, a REMARKS note instead). Off when
   * omitted: one column per month, as on the defaulters list.
   */
  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  split_by_fee_date?: boolean;

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @ArrayMinSize(1)
  @IsIn(DEFAULTER_COLUMN_KEYS, { each: true })
  columns?: DefaulterColumnKey[];
}

/**
 * TAFSD-620: Consolidated Fee Position Statement — receivables, recoveries and
 * balance for the fee heads the Fee Heads filters select (fee date range,
 * campus, class, section, segment, student and fee status).
 */
export class ExportFeePositionQueryDto extends ListFeeHeadsQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv', 'pdf'])
  format?: 'xlsx' | 'csv' | 'pdf';

  /** The PDF's paper; a sheet too wide for A4 prints on A3 regardless. Omitted = A4. */
  @IsOptional()
  @IsIn(['A4', 'A3'])
  paper?: 'A4' | 'A3';

  /** detail (default): a row per student; monthly: spread over the fee months; summary: by campus and class. */
  @IsOptional()
  @IsIn(FEE_POSITION_LAYOUTS)
  layout?: FeePositionLayout;

  /** The student layouts' groups, each with a SUBTOTAL. Omitted = no groups. */
  @IsOptional()
  @IsIn(DEFAULTER_GROUP_BY)
  group_by?: DefaulterGroupBy;

  /**
   * Count heads never put on a voucher for students who have left, graduated
   * or were expelled. Off by default: they will never be billed.
   */
  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  include_unbilled_after_leaving?: boolean;
}

/** TAFSD-604: what the Deposits export produces. */
export const DEPOSITS_EXPORT_VIEWS = ['deposits', 'recoveries'] as const;
export type DepositsExportView = (typeof DEPOSITS_EXPORT_VIEWS)[number];

// Declared after DEFAULTER_COLUMN_KEYS / DEFAULTER_GROUP_BY: its decorators read them.
export class ExportDepositsQueryDto extends ListDepositsQueryDto {
  /** pdf: the school-format sheet as a PDF (TAFSD-306). */
  @IsOptional()
  @IsIn(['xlsx', 'csv', 'pdf'])
  format?: 'xlsx' | 'csv' | 'pdf';

  /** TAFSD-425: the PDF's paper; a sheet too wide for A4 prints on A3 regardless. Omitted = A4. */
  @IsOptional()
  @IsIn(['A4', 'A3'])
  paper?: 'A4' | 'A3';

  /**
   * TAFSD-604: "deposits" (default) is the list of deposits; "recoveries" is
   * Consolidated Recoveries, the per-student sheet in the defaulters /
   * receivables format, with what was recovered against each fee head.
   */
  @IsOptional()
  @IsIn(DEPOSITS_EXPORT_VIEWS)
  view?: DepositsExportView;

  /**
   * Consolidated Recoveries only: the month columns are the month each fee
   * head was billed for (`fee`, the default) or the month the money came in
   * (`deposit`).
   */
  @IsOptional()
  @IsIn(['fee', 'deposit'])
  month_by?: 'fee' | 'deposit';

  /** Consolidated Recoveries only, as on the defaulters and Fee Heads by student exports. */
  @IsOptional()
  @IsIn(DEFAULTER_GROUP_BY)
  group_by?: DefaulterGroupBy;

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  breakdown_by_head?: boolean;

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @ArrayMinSize(1)
  @IsIn(DEFAULTER_COLUMN_KEYS, { each: true })
  columns?: DefaulterColumnKey[];
}

/**
 * TAFSD-640: Collections Summary. The Deposits filters, plus which money to
 * show and how to group it. Every filter is a list; empty means all.
 */
export class ListCollectionsQueryDto extends ListDepositsQueryDto {
  /** Only payments listed under one of these groups (TAFSD-710: each payment is in one). */
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(COLLECTION_BUCKETS, { each: true })
  bucket?: CollectionBucket[];

  /** Only these students (cc), picked from the student search. */
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  student_id?: number[];

  /** Rows of the summary table. Default: day. */
  @IsOptional()
  @IsIn(COLLECTION_SUMMARY_BY)
  summary_by?: CollectionSummaryBy;

  /**
   * The payments list in groups, each a heading, its payments and a
   * subtotal, as on the other reports. Default: money (current month,
   * defaulters, advance, late fee).
   */
  @IsOptional()
  @IsIn(COLLECTION_GROUP_BY)
  group_by?: CollectionGroupBy;
}

export class ExportCollectionsQueryDto extends ListCollectionsQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv', 'pdf'])
  format?: 'xlsx' | 'csv' | 'pdf';

  /** The PDF's paper; a sheet too wide for A4 prints on A3 regardless. Omitted = A4. */
  @IsOptional()
  @IsIn(['A4', 'A3'])
  paper?: 'A4' | 'A3';

  /** payments (default): the payments list, in its group_by groups; summary: a row per summary_by group. */
  @IsOptional()
  @IsIn(['payments', 'summary'])
  view?: 'payments' | 'summary';
}
