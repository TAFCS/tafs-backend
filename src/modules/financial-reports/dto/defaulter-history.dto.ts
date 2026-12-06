import { IsArray, IsDateString, IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { toStringArray } from '../../../common/transforms/query-array.transform';
import { SEVERITY_BAND_IDS, type SeverityBand } from '../defaulter-severity';
import { StudentScopeFilterQueryDto } from './financial-report-query.dto';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * TAFSD-675: filters for a day's Defaulters list read from defaulter_snapshots.
 * campus / class / section / segment / status / category / severity / months
 * are matched on the stored row (where the student stood that day); fee
 * endowment, complementary and graduation filters on the student as they are
 * now, since the snapshot doesn't hold them.
 */
export class DefaulterHistoryFilterDto extends StudentScopeFilterQueryDto {
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(['ARREARS', 'EXPIRING'], { each: true })
  category?: Array<'ARREARS' | 'EXPIRING'>;

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsIn(SEVERITY_BAND_IDS, { each: true })
  severity?: SeverityBand[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  min_months_behind?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  max_months_behind?: number;
}

export class DefaulterAsOfQueryDto extends DefaulterHistoryFilterDto {
  /** A saved list (defaulter_snapshot_runs.id). Wins over `date`. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  snapshot_id?: number;

  /** The day. Omitted or today (Pakistan time) = the live list; a past day = the latest list saved that day. */
  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  @IsOptional()
  @IsIn(['months_behind', 'arrears_outstanding', 'student_name'])
  sort_by?: 'months_behind' | 'arrears_outstanding' | 'student_name';

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_dir?: 'asc' | 'desc';
}

export class ExportDefaulterAsOfQueryDto extends DefaulterAsOfQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv'])
  format?: 'xlsx' | 'csv' = 'xlsx';
}

/** Each side is a saved list by id, or a day resolved like as-of (today = live, a past day = its latest list). */
export class DefaulterCompareQueryDto extends DefaulterHistoryFilterDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  from_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  to_id?: number;

  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}

export class ExportDefaulterCompareQueryDto extends DefaulterCompareQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv'])
  format?: 'xlsx' | 'csv' = 'xlsx';
}
