import { Type } from 'class-transformer';
import {
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsInt,
    IsISO8601,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsString,
} from 'class-validator';

export class StartBulkJobDto {
    // ── Scope ──────────────────────────────────────────────────────────────
    @Type(() => Number)
    @IsInt({ each: true })
    @IsOptional()
    campus_ids?: number[];

    @Type(() => Number)
    @IsInt()
    @IsOptional()
    campus_id?: number;

    @Type(() => Number)
    @IsInt({ each: true })
    @IsOptional()
    class_ids?: number[];

    @Type(() => Number)
    @IsInt()
    @IsOptional()
    class_id?: number;

    @Type(() => Number)
    @IsInt({ each: true })
    @IsOptional()
    section_ids?: number[];

    @Type(() => Number)
    @IsInt()
    @IsOptional()
    section_id?: number;

    @IsString()
    @IsOptional()
    academic_year?: string;

    // ── Date range ─────────────────────────────────────────────────────────
    @IsISO8601()
    @IsNotEmpty()
    fee_date_from: string;

    @IsISO8601()
    @IsNotEmpty()
    fee_date_to: string;

    @IsISO8601()
    @IsNotEmpty()
    issue_date: string;

    @IsISO8601()
    @IsNotEmpty()
    due_date: string;

    @IsISO8601()
    @IsOptional()
    validity_date?: string;

    // PAY IMMEDIATELY vouchers normally get issue_date + 4 days (Sunday -> Monday)
    // forced as both due and validity date. true = keep the dates sent here
    // instead; the PAY IMMEDIATELY watermark still applies (TAFSD-174).
    @IsBoolean()
    @IsOptional()
    pay_immediately_custom_dates?: boolean;

    // TAFSD-419: stamp every voucher this job issues as REVISED.
    @IsBoolean()
    @IsOptional()
    is_revised?: boolean;

    // ── Bank ───────────────────────────────────────────────────────────────
    @Type(() => Number)
    @IsInt()
    @IsOptional()
    bank_account_id?: number;

    // ── Flags ──────────────────────────────────────────────────────────────
    @IsBoolean()
    @IsOptional()
    skip_already_issued?: boolean;

    @IsBoolean()
    @IsOptional()
    waive_surcharge?: boolean;

    @IsBoolean()
    @IsOptional()
    apply_late_fee?: boolean;

    /**
     * Whether each voucher produced by this job pushes an instant "voucher issued"
     * alert to the family. Defaults to true; an explicit `false` suppresses only the
     * instant push, not the scheduled due/overdue/expiry reminders.
     */
    @IsBoolean()
    @IsOptional()
    send_notification?: boolean;

    /**
     * When true, every voucher this job produces is held from parents until an
     * admin releases the batch. Default (omitted/false) matches today's behaviour.
     */
    @IsBoolean()
    @IsOptional()
    hold_for_release?: boolean;

    @Type(() => Number)
    @IsNumber()
    @IsOptional()
    late_fee_amount?: number;

    /**
     * TAFSD-547: when true, a student whose arrears (VouchersService.computeArrears,
     * as of the fee date of the first voucher this job would issue them) are above
     * zero gets nothing; the report lists them as HELD_BACK_ARREARS so they can be
     * issued later with POST /bulk-voucher-jobs/:id/held-back. Default false: the
     * job behaves exactly as before.
     */
    @IsBoolean()
    @IsOptional()
    hold_back_arrears?: boolean;

    /**
     * TAFSD-729: the open voucher Run for this fee date. Optional: a job for a
     * month with an open Run joins it anyway (and is refused if it doesn't fit).
     */
    @IsInt()
    @IsOptional()
    voucher_run_id?: number;

    // ── Confirmed student list (from Step 2 preview) ───────────────────────
    /**
     * Explicit CC list confirmed by the admin after preview.
     * The pipeline operates on exactly these students — not the scope
     * filters — to prevent race conditions.
     */
    @IsString()
    @IsOptional()
    job_type?: string;

    @IsArray()
    @IsInt({ each: true })
    @ArrayMinSize(1)
    student_ccs: number[];
}
