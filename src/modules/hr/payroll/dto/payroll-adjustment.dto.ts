import { PayrollAdjustmentKind, PayrollAdjustmentPaidVia } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  NotEquals,
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export const ADJUSTMENT_APPLY_IN = ['THIS_RUN', 'NEXT_RUN'] as const;
export type AdjustmentApplyIn = (typeof ADJUSTMENT_APPLY_IN)[number];

/**
 * TAFSD-742: money that already reached the employee outside payroll (a bank
 * transfer, cash or a cheque), recorded so payroll shows it paid and never
 * pays it again.
 */
export class PaidOutsideDto {
  /** The day it was sent, YYYY-MM-DD (Pakistan date). Not in the future. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Give the date it was sent as YYYY-MM-DD.' })
  paid_on!: string;

  @IsEnum(PayrollAdjustmentPaidVia, { message: 'Choose how it was paid: IBFT, cash or cheque.' })
  paid_via!: PayrollAdjustmentPaidVia;

  /** Bank transaction id or cheque number. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  reference?: string;
}

/** TAFSD-726: + pays the employee more, - recovers from them. */
export class CreatePayrollAdjustmentDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @NotEquals(0, { message: 'An adjustment cannot be 0.' })
  @Min(-10_000_000)
  @Max(10_000_000)
  amount!: number;

  @IsEnum(PayrollAdjustmentKind)
  kind!: PayrollAdjustmentKind;

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Give a reason for the adjustment.' })
  @MaxLength(500)
  reason!: string;

  @IsIn(ADJUSTMENT_APPLY_IN as unknown as string[])
  apply_in!: AdjustmentApplyIn;

  /** TAFSD-742: already paid outside payroll; saved as paid. This payroll only. */
  @IsOptional()
  @ValidateNested()
  @Type(() => PaidOutsideDto)
  paid_outside?: PaidOutsideDto;
}

/** Mark paid. With paid_outside: the real date and how it was sent; without: paid now. */
export class MarkAdjustmentPaidDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => PaidOutsideDto)
  paid_outside?: PaidOutsideDto;
}

export class UpdatePayrollAdjustmentDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @NotEquals(0, { message: 'An adjustment cannot be 0.' })
  @Min(-10_000_000)
  @Max(10_000_000)
  amount?: number;

  @IsOptional()
  @IsEnum(PayrollAdjustmentKind)
  kind?: PayrollAdjustmentKind;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason?: string;

  /** Why it's being changed; kept in the audit log. */
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Give a reason for the change.' })
  @MaxLength(500)
  edit_reason!: string;
}

/** Cancelling an adjustment, or undoing one that was marked paid. */
export class PayrollAdjustmentReasonDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Give a reason.' })
  @MaxLength(500)
  reason!: string;
}

export const NPD_EXCESS_CHOICES = ['KEEP', 'RETURN_THIS_RUN', 'RETURN_NEXT_RUN'] as const;
export type NpdExcessChoice = (typeof NPD_EXCESS_CHOICES)[number];

/** TAFSD-727: preview a new NPD (security deposit) monthly amount. */
export class NpdChangePreviewQueryDto {
  /** The payroll run it's changed from; omitted = the employee's latest payroll. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  run_id?: number;

  /** Omitted: the plan as it stands (target, current monthly amount, what's been collected). */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(10_000_000)
  new_monthly?: number;
}

/** Standalone, not extending the preview DTO, so its @IsOptional can't make new_monthly optional here. */
export class ChangeNpdDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  run_id?: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(10_000_000)
  new_monthly!: number;

  /** What happens to deposit already collected above the new rate. */
  @IsIn(NPD_EXCESS_CHOICES as unknown as string[])
  excess!: NpdExcessChoice;

  /**
   * TAFSD-742: give back less than the whole over-collection (what was
   * actually sent); the rest stays in the deposit. Omitted = all of it.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(10_000_000)
  return_amount?: number;

  /** TAFSD-742: the give-back was already sent outside payroll. With RETURN_THIS_RUN only. */
  @IsOptional()
  @ValidateNested()
  @Type(() => PaidOutsideDto)
  paid_outside?: PaidOutsideDto;

  /**
   * TAFSD-743: the remaining months set by hand, from the first cycle still to
   * collect (preview's first_cycle_start); 0 skips a cycle. Must add up to what
   * is left after the excess choice. Omitted = equal months of new_monthly.
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(120)
  @Transform(({ value }: { value: unknown }) => (Array.isArray(value) ? value.map((item: unknown) => Number(item)) : value))
  @IsNumber({ maxDecimalPlaces: 2 }, { each: true })
  @Min(0, { each: true })
  schedule?: number[];

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Give a reason for the change.' })
  @MaxLength(500)
  reason!: string;
}

/**
 * TAFSD-745: recalculate a finalized line's attendance deductions. `waivers`
 * are the let-offs to try (same shape as the line's deduction_waivers:
 * {types, days, reasons}); omitted = the ones already in effect.
 */
export class PreviewLineCorrectionDto {
  @IsOptional()
  @IsObject()
  waivers?: Record<string, unknown>;
}

export class RecordLineCorrectionDto extends PreviewLineCorrectionDto {
  /** The difference the admin was shown. Refused if attendance changed since, so nothing unseen is recorded. */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @NotEquals(0, { message: 'There is no difference to record.' })
  @Min(-10_000_000)
  @Max(10_000_000)
  expected_amount!: number;

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Give a reason for the correction.' })
  @MaxLength(300)
  reason!: string;

  @IsIn(ADJUSTMENT_APPLY_IN as unknown as string[])
  apply_in!: AdjustmentApplyIn;

  @IsOptional()
  @ValidateNested()
  @Type(() => PaidOutsideDto)
  paid_outside?: PaidOutsideDto;
}
