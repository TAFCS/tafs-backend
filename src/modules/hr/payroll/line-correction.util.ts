import { Prisma } from '@prisma/client';
import { DeductionWaivers, normalizeDeductionWaivers } from './deduction-waivers.util';

/**
 * TAFSD-745: correcting a finalized (or paid) line's attendance deductions
 * without touching the line. The line is worked out again from today's
 * attendance and the proposed let-offs; the difference in these components
 * is paid (or recovered) as an adjustment. Everything else on the line
 * (statutory, loans, NPD, sandwich, consecutive-late) stays as finalized.
 */
export const CORRECTION_COMPONENTS = [
  'absence_deduction',
  'half_day_deduction',
  'late_deduction',
  'early_leave_deduction',
  'break_deduction',
] as const;
export type CorrectionComponent = (typeof CORRECTION_COMPONENTS)[number];
export type CorrectionComponents = Record<CorrectionComponent, number>;

export const CORRECTION_COMPONENT_LABEL: Record<CorrectionComponent, string> = {
  absence_deduction: 'Absence',
  half_day_deduction: 'Half day',
  late_deduction: 'Late arrival',
  early_leave_deduction: 'Early leaving',
  break_deduction: 'Break',
};

/** What a correction was worked out from; stored on the adjustment (payroll_adjustments.correction). */
export interface LineCorrectionBasis {
  waivers: DeductionWaivers;
  components: CorrectionComponents;
}

type DecimalLike = Prisma.Decimal | number | string | null | undefined;

const money = (v: DecimalLike) => new Prisma.Decimal(v ?? 0).toDecimalPlaces(2);

export function componentsOf(line: Partial<Record<CorrectionComponent, DecimalLike>>): CorrectionComponents {
  return Object.fromEntries(CORRECTION_COMPONENTS.map((k) => [k, Number(money(line[k]))])) as CorrectionComponents;
}

export function componentsTotal(c: CorrectionComponents): Prisma.Decimal {
  return CORRECTION_COMPONENTS.reduce((sum, k) => sum.plus(money(c[k])), new Prisma.Decimal(0)).toDecimalPlaces(2);
}

/** Positive: the employee is owed more (deductions went down). Negative: recover. */
export function correctionDifference(current: CorrectionComponents, proposed: CorrectionComponents): Prisma.Decimal {
  return componentsTotal(current).minus(componentsTotal(proposed)).toDecimalPlaces(2);
}

/** Reads a stored correction back; null when the adjustment isn't one. */
export function parseCorrection(raw: unknown): LineCorrectionBasis | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.components || typeof obj.components !== 'object') return null;
  return {
    waivers: normalizeDeductionWaivers(obj.waivers),
    components: componentsOf(obj.components as Record<CorrectionComponent, DecimalLike>),
  };
}

/** "Break ₨65.65 → ₨0.00; Absence ₨6,451.61 → ₨5,161.29" — only what changed. */
export function describeCorrection(before: CorrectionComponents, after: CorrectionComponents): string {
  const parts = CORRECTION_COMPONENTS.filter((k) => !money(before[k]).equals(money(after[k]))).map(
    (k) => `${CORRECTION_COMPONENT_LABEL[k]} ${money(before[k]).toFixed(2)} → ${money(after[k]).toFixed(2)}`,
  );
  return parts.length ? parts.join('; ') : 'no change';
}
