/**
 * TAFSD-757: sibling discount by child number, shown at admission.
 *
 * When a new student joins a family that already has children studying here,
 * staff see which child this is (2nd, 3rd, 4th or later) and the sibling
 * discount that applies to MTF. It is SHOWN only: nothing here writes a
 * discount row or changes a fee. Staff add the discount themselves on
 * Studentwise Fees if it is given.
 *
 * Child number is admission order: the family's ENROLLED children admitted
 * before this one (lower CC; cc is an autoincrement) plus one. Age plays no
 * part. A family's first child gets no sibling discount.
 *
 * The three percentages live in app_config and may be left blank while the
 * school decides them. Blank means "not set yet", which is different from 0%.
 */

export const SIBLING_DISCOUNT_KEYS = {
  second: 'sibling_discount_pct_2nd',
  third: 'sibling_discount_pct_3rd',
  fourthPlus: 'sibling_discount_pct_4th_plus',
} as const;

export type SiblingDiscountTier = keyof typeof SIBLING_DISCOUNT_KEYS;

/** Each tier's percentage, or null while it is not set. */
export type SiblingDiscountPercentages = Record<SiblingDiscountTier, number | null>;

/**
 * A stored percentage: blank or missing is null (not set). Anything that is
 * not a number from 0 to 100 is also treated as not set rather than shown,
 * so a bad value never reaches a parent's fee as a discount.
 */
export function parseSiblingDiscountPct(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return value;
}

export function readSiblingDiscountPercentages(
  configs: { key: string; value: string }[],
): SiblingDiscountPercentages {
  const byKey = new Map(configs.map((c) => [c.key, c.value]));
  return {
    second: parseSiblingDiscountPct(byKey.get(SIBLING_DISCOUNT_KEYS.second)),
    third: parseSiblingDiscountPct(byKey.get(SIBLING_DISCOUNT_KEYS.third)),
    fourthPlus: parseSiblingDiscountPct(byKey.get(SIBLING_DISCOUNT_KEYS.fourthPlus)),
  };
}

/** The tier for a child number, or null for a family's first child. */
export function siblingDiscountTier(childNumber: number): SiblingDiscountTier | null {
  if (childNumber <= 1) return null;
  if (childNumber === 2) return 'second';
  if (childNumber === 3) return 'third';
  return 'fourthPlus';
}

export interface SiblingDiscountResult {
  /** 1 for a family's first child, 2 for the second, and so on. */
  child_number: number;
  /** Enrolled siblings admitted before this child, eldest admission first. */
  siblings: SiblingSummary[];
  /** Which percentage applies; null for a first child. */
  tier: SiblingDiscountTier | null;
  /** True when a percentage applies but has not been set yet. */
  percentage_pending: boolean;
  /** The percentage of MTF to show; null for a first child or while not set. */
  discount_percentage: number | null;
}

export interface SiblingSummary {
  cc: number;
  full_name: string;
  class_name: string | null;
  campus_name: string | null;
}

export function buildSiblingDiscount(
  siblings: SiblingSummary[],
  percentages: SiblingDiscountPercentages,
): SiblingDiscountResult {
  const childNumber = siblings.length + 1;
  const tier = siblingDiscountTier(childNumber);
  const pct = tier ? percentages[tier] : null;
  return {
    child_number: childNumber,
    siblings,
    tier,
    percentage_pending: tier !== null && pct === null,
    discount_percentage: pct,
  };
}
