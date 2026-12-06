import { BadRequestException } from '@nestjs/common';
import { calendarYearOf } from '../../common/utils/academic-labels';
import { termStartMonthForClass } from '../../common/utils/class-terms.util';

/**
 * TAFSD-605: dates for extracurricular fees. Every EC date is a Pakistan
 * calendar date stored as a DATE (midnight UTC of that day).
 */

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
const MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** Today's date in Pakistan, YYYY-MM-DD. */
export function todayPktKey(now = new Date()): string {
    return new Date(now.getTime() + PKT_OFFSET_MS).toISOString().slice(0, 10);
}

/** Today in Pakistan as a DATE value (midnight UTC of the PKT date). */
export function todayPktDate(now = new Date()): Date {
    return new Date(`${todayPktKey(now)}T00:00:00.000Z`);
}

/** A DATE column (or an ISO string) as YYYY-MM-DD. */
export function dateKey(d: Date | string): string {
    return (typeof d === 'string' ? new Date(d) : d).toISOString().slice(0, 10);
}

/** YYYY-MM-DD from a request, as a DATE value. */
export function parseDateKey(value: string, label: string): Date {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) throw new BadRequestException(`${label} must be a date (YYYY-MM-DD)`);
    const d = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime()) || dateKey(d) !== value) throw new BadRequestException(`${label} is not a real date`);
    return d;
}

/** A DATE value `days` later. */
export function addDays(d: Date, days: number): Date {
    return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * The 1st of the calendar month a charge for `month` of `academicYear` falls
 * in, for a student of `classId`: an Aug-Jul class and an Apr-Mar class put
 * "March of 2026-2027" in different calendar years.
 */
export function ecPeriodOf(
    month: number,
    academicYear: string,
    classId: number | null | undefined,
    classTerms: ReadonlyMap<number, number>,
): Date {
    const year = calendarYearOf(month, academicYear, { termStartMonth: termStartMonthForClass(classId, classTerms) });
    if (year == null) throw new BadRequestException(`Can't place month ${month} in ${academicYear}`);
    return new Date(Date.UTC(year, month - 1, 1));
}

/** "SEP 26" for a charge period. */
export function ecPeriodLabel(period: Date | string): string {
    const d = typeof period === 'string' ? new Date(period) : period;
    return `${MONTH_ABBR[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(-2)}`;
}

/** "12 SEP 26" for a fee date. */
export function ecFeeDateLabel(feeDate: Date | string): string {
    const d = typeof feeDate === 'string' ? new Date(feeDate) : feeDate;
    return `${String(d.getUTCDate()).padStart(2, '0')} ${ecPeriodLabel(d)}`;
}

/**
 * TAFSD-687: a head's collection days, as stored ({"8": 10}), checked and
 * cleaned: only months the head is charged in, days 1-31. Anything else is a
 * 400 so a typo never silently moves fee dates.
 */
export function normalizeCollectionDays(value: unknown, months: number[]): Record<string, number> {
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Collection days must be a month → day map');
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const month = Number(k);
        if (!Number.isInteger(month) || month < 1 || month > 12) throw new BadRequestException(`Collection day month ${k} is not a month (1-12)`);
        if (v == null || v === '') continue;
        const day = Number(v);
        if (!Number.isInteger(day) || day < 1 || day > 31) throw new BadRequestException(`Collection day for month ${month} must be 1-31`);
        if (!months.includes(month)) continue;
        out[String(month)] = day;
    }
    return out;
}

/**
 * TAFSD-687: the default fee date of a new charge: the head's collection day
 * in the charge's period, clamped to the month's last day (31 → 30 Sep, 28/29
 * Feb). No collection day set for the month: the 1st.
 */
export function ecDefaultFeeDate(period: Date, collectionDays: unknown, month: number): Date {
    const raw = collectionDays && typeof collectionDays === 'object' ? (collectionDays as Record<string, unknown>)[String(month)] : undefined;
    const day = Number(raw);
    if (!Number.isInteger(day) || day < 1) return period;
    const lastDay = new Date(Date.UTC(period.getUTCFullYear(), period.getUTCMonth() + 1, 0)).getUTCDate();
    return new Date(Date.UTC(period.getUTCFullYear(), period.getUTCMonth(), Math.min(day, lastDay)));
}

/**
 * TAFSD-687: voucher line text for each charge, "SCOUTS (SEP 26)". When the
 * same head falls twice in one month on the voucher, those lines carry the
 * fee date instead, "SCOUTS (05 SEP 26)", so the two can be told apart.
 */
export function ecLineDescriptions(
    charges: { id: number; fee_head_id: number; period: Date; fee_date: Date; ec_fee_heads: { name: string } }[],
): Map<number, string> {
    const perMonth = new Map<string, number>();
    for (const c of charges) {
        const k = `${c.fee_head_id}|${dateKey(c.period)}`;
        perMonth.set(k, (perMonth.get(k) ?? 0) + 1);
    }
    return new Map(
        charges.map((c) => {
            const twice = (perMonth.get(`${c.fee_head_id}|${dateKey(c.period)}`) ?? 0) > 1;
            return [c.id, `${c.ec_fee_heads.name} (${twice ? ecFeeDateLabel(c.fee_date) : ecPeriodLabel(c.period)})`];
        }),
    );
}

/** Line order on a voucher: head order, then fee date, then id. */
export function ecLineOrder(
    a: { id: number; fee_date: Date; ec_fee_heads: { sort_order: number } },
    b: { id: number; fee_date: Date; ec_fee_heads: { sort_order: number } },
): number {
    return a.ec_fee_heads.sort_order - b.ec_fee_heads.sort_order || a.fee_date.getTime() - b.fee_date.getTime() || a.id - b.id;
}
