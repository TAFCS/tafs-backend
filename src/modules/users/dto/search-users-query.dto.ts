import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { StaffRole } from '@prisma/client';
import {
  toNumberArray,
  toStringArray,
} from '../../../common/transforms/query-array.transform';

/** Postgres int4: a larger id makes Prisma throw (a 500) instead of matching nothing (TAFSD-326). */
const INT4_MAX = 2_147_483_647;

export const USER_STATUS_FILTERS = ['active', 'inactive'] as const;
export type UserStatusFilter = (typeof USER_STATUS_FILTERS)[number];

export const USER_PAYROLL_FILTERS = ['on', 'off'] as const;
export type UserPayrollFilter = (typeof USER_PAYROLL_FILTERS)[number];

/**
 * TAFSD-793: GET users/search-simple, the People & Access search box. `q` plus
 * the page's own filters, each multi-select (comma-joined or repeated) where
 * empty means all. An empty q returns [].
 */
export class SearchUsersQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @ArrayMaxSize(20)
  @IsEnum(StaffRole, { each: true })
  role?: StaffRole[];

  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @ArrayMaxSize(2)
  @IsIn(USER_STATUS_FILTERS, { each: true })
  status?: UserStatusFilter[];

  /** The linked employee's campus, else the account's own (as the list scopes it). */
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(INT4_MAX, { each: true })
  campus_id?: number[];

  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(INT4_MAX, { each: true })
  department_id?: number[];

  /** Applied only for a caller who may see pay (schedule_pay.view); ignored otherwise. */
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @ArrayMaxSize(2)
  @IsIn(USER_PAYROLL_FILTERS, { each: true })
  payroll?: UserPayrollFilter[];
}
