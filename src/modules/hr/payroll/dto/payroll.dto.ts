import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsDateString, IsIn, IsInt, IsOptional, IsPositive, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { toNumberArray, toStringArray } from '../../../../common/transforms/query-array.transform';

/**
 * The payroll period is always the fixed school cycle — 26th of the
 * previous month through the 25th of `month` — so callers pick the payroll
 * month/year rather than typing dates. e.g. month=7,year=2026 -> 26 Jun to
 * 25 Jul 2026. There is no override: this cycle is policy, not a default.
 */
export class GeneratePayrollRunDto {
  @Type(() => Number)
  @IsInt()
  campus_id: number;

  @Type(() => Number)
  @IsInt()
  @Min(2020)
  @Max(2100)
  year: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  month: number;

  @IsOptional()
  @IsString()
  notes?: string;

  /**
   * Presence of this field is what makes a run a TEST run — scoped to just
   * these employees (instead of every paid employee on the campus), free to
   * delete/regenerate even after finalizing, and stored in a separate
   * (campus_id, period_start, period_end, is_test) slot so it never collides
   * with the real campus run for the same period.
   */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Type(() => Number)
  employee_ids?: number[];

  /**
   * TAFSD-458: on a real (non-test) run, generate or recompute only these
   * employees on the campus run, e.g. one department picked from the
   * filters. Everyone else on the run is left as it is; generating again
   * without this fills them in. Ignored when employee_ids makes it a test run.
   */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Type(() => Number)
  only_employee_ids?: number[];

  /**
   * TAFSD-641: generate the employees in only_employee_ids as a separate run
   * with this name (e.g. "Pre Primary") instead of adding them to the campus
   * run. Generating the same name again recomputes that run. Without it,
   * generating works exactly as before.
   */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value))
  @IsString()
  @MaxLength(80)
  group_name?: string;
}

/**
 * TAFSD-719: rename a run after it's generated. A name makes it a separate
 * run; an empty name makes it the campus's unnamed run again.
 */
export class RenamePayrollRunDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value))
  @IsString()
  @MaxLength(80)
  group_name!: string;
}

/**
 * TAFSD-271: a custom run pays hand-picked employees over any date range
 * (e.g. 1st -> 30th for O/A part-time teachers). A range that is a whole
 * calendar month (or a 26th -> 25th cycle) earns the full monthly pay; any
 * other range earns, per day, monthly pay / days in that day's month
 * (TAFSD-434, TAFSD-438). Employees on several campuses get one run
 * per campus. Nobody may already be on another real run whose dates overlap.
 */
export class GenerateCustomPayrollRunDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Type(() => Number)
  employee_ids: number[];

  @IsDateString()
  period_start: string;

  @IsDateString()
  period_end: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

/** TAFSD-641: the run types the Payroll page filters by. */
export const PAYROLL_RUN_TYPES = ['CAMPUS', 'SEPARATE', 'CUSTOM', 'TEST'] as const;
export type PayrollRunType = (typeof PAYROLL_RUN_TYPES)[number];

/** TAFSD-641: employment subtype filter values, as on the Employee Directory. */
export const PAYROLL_SUBTYPE_FILTERS = ['PERMANENT', 'NON_PERMANENT', 'CONTRACTUAL', 'UNCLASSIFIED'] as const;
export type PayrollSubtypeFilter = (typeof PAYROLL_SUBTYPE_FILTERS)[number];

/**
 * TAFSD-641: filters on the staff a run pays. A run has no segment,
 * department, category or subtype of its own, so these match a run with at
 * least one employee who fits every one picked.
 */
export interface PayrollRunStaffFilters {
  segment_id?: number[];
  department_id?: number[];
  staff_category_id?: number[];
  subtype?: PayrollSubtypeFilter[];
}

/** Every filter is multi-select; an empty one means all (TAFSD-641). */
export class ListPayrollRunsQueryDto {
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  campus_id?: number[];

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(['DRAFT', 'FINALIZED'], { each: true })
  status?: string[];

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(PAYROLL_RUN_TYPES, { each: true })
  type?: PayrollRunType[];

  /** Payroll months as YYYY-MM, matched on the month a run ends in. */
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { each: true })
  cycle?: string[];

  /** Runs with at least one employee from these segments on them. */
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  segment_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  department_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  staff_category_id?: number[];

  /** Employment subtype; UNCLASSIFIED is an ACTIVE employee with none set. */
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(PAYROLL_SUBTYPE_FILTERS, { each: true })
  subtype?: PayrollSubtypeFilter[];
}

/** TAFSD-641: GET hr/payroll/runs/search-simple. */
/** TAFSD-738: GET /hr/payroll/runs/:id/search-simple. An empty q returns []. */
export class SearchPayrollRunLinesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class SearchPayrollRunsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  campus_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  segment_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  department_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  staff_category_id?: number[];

  /** Employment subtype; UNCLASSIFIED is an ACTIVE employee with none set. */
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(PAYROLL_SUBTYPE_FILTERS, { each: true })
  subtype?: PayrollSubtypeFilter[];
}

export class AttendanceMatrixQueryDto {
  // Omitted -> all employees across every campus the caller can see (see
  // PayrollService#resolveMatrixCampusIds).
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  campus_id?: number[];

  // Omitted -> every department on the resolved campuses. Narrowing here cuts
  // the work in computeEmployeeLinesForRange, not just the rendered row count.
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  department_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  segment_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  staff_category_id?: number[];

  // Keyword search, case-insensitive: split on whitespace, and every word must
  // match name, employee code, CNIC or job title (same fields as the
  // employee directory's search).
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  search?: string;

  @IsDateString()
  period_start: string;

  @IsDateString()
  period_end: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
