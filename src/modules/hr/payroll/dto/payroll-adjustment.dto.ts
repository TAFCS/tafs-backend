import { PayrollAdjustmentKind } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { IsEnum, IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min, NotEquals } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export const ADJUSTMENT_APPLY_IN = ['THIS_RUN', 'NEXT_RUN'] as const;
export type AdjustmentApplyIn = (typeof ADJUSTMENT_APPLY_IN)[number];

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

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Give a reason for the change.' })
  @MaxLength(500)
  reason!: string;
}
