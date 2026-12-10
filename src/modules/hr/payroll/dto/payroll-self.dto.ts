import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, MaxLength, Min, ValidateNested } from 'class-validator';
import { DEDUCTION_KINDS, type DeductionKind } from '../deduction-waivers.util';
import { Transform, Type } from 'class-transformer';
import { OvertimeRateType } from '@prisma/client';

export class DecidePayrollFlagDto {
  @IsEnum(['APPLIED', 'EXEMPTED'])
  status: 'APPLIED' | 'EXEMPTED';
}

export class ExcludePayrollLineDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

export class SetFullPayDto {
  @IsBoolean()
  enabled: boolean;
}

/** TAFSD-383: omitted fields keep their current value. true = not charged this cycle. */
export class SetStatutoryWaiversDto {
  @IsOptional()
  @IsBoolean()
  eobi?: boolean;

  @IsOptional()
  @IsBoolean()
  sessi?: boolean;

  @IsOptional()
  @IsBoolean()
  income_tax?: boolean;
}

/**
 * TAFSD-471/472: switch attendance deductions off on this run only.
 * `types` replaces the whole-cycle set; `date` + `day_kinds` replaces that
 * one day's set (an empty list switches the day back on).
 */
export class SetDeductionWaiversDto {
  @IsOptional()
  @IsArray()
  @IsIn(DEDUCTION_KINDS as unknown as string[], { each: true })
  types?: DeductionKind[];

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @IsOptional()
  @IsArray()
  @IsIn(DEDUCTION_KINDS as unknown as string[], { each: true })
  day_kinds?: DeductionKind[];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

/**
 * TAFSD-436: the same switches for many lines at once. Omit employee_ids to
 * apply to every open (not finalized) line on the run.
 */
export class BulkStatutoryWaiversDto extends SetStatutoryWaiversDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  @IsInt({ each: true })
  employee_ids?: number[];
}

export class DisbursePayrollLineDto {
  @IsOptional()
  @IsString()
  disbursed_at?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class OvertimeRewardDto {
  @IsEnum(OvertimeRateType)
  rate_type: OvertimeRateType;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  rate_amount: number;
}

/**
 * "Settling" one employee's pay is what used to be the plain "mark
 * disbursed" button — it still stamps disbursed_at/disbursed_by, but now
 * also optionally rewards overtime and records a cash bonus, and always
 * produces a payslip. See PayrollService#settleLine.
 */
export class SettlePayrollLineDto {
  @IsOptional()
  @IsString()
  disbursed_at?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => OvertimeRewardDto)
  overtime?: OvertimeRewardDto;

  /**
   * Paid by hand, off the books, specifically to stay untracked for tax
   * purposes — recorded only for the school's own internal bookkeeping.
   * MUST NEVER be surfaced on the payslip or to the employee.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  cash_bonus_amount?: number;

  /**
   * TAFSD-722: why a settlement that was already recorded is being changed.
   * Required when correcting one; kept in the audit log with the old and new
   * amounts.
   */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  edit_reason?: string;
}

/** TAFSD-722: a super admin takes back a payment that was recorded by mistake. */
export class UndoPayrollPaymentDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Give a reason for undoing this payment.' })
  @MaxLength(500)
  reason!: string;
}
