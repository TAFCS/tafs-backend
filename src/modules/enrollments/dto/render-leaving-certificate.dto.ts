import { Allow, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * TAFSD-571: the body of POST /enrollments/:cc/leaving-certificate/pdf.
 *
 * The Leaving Certificate form lets the operator correct what prints, so every
 * field it edits is listed here and overrides the server's value. Anything not
 * listed is a 400 (the global ValidationPipe forbids unknown keys).
 *
 * The form posts back the whole GET payload, so the read-only keys in it are
 * accepted and then IGNORED (see READ_ONLY_SLC_KEYS): the blank, heading and
 * footer follow the student's campus and class, and the photo is always the one
 * on the student record. In particular a `photograph_url` in the body is never
 * fetched, and a `photograph_base64` is refused.
 */

const TEXT = 200;

class SlcNamePartsDto {
  @IsOptional() @IsString() @MaxLength(TEXT) last?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) first?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) middle?: string | null;
}

class SlcDatePartsDto {
  @IsOptional() @IsString() @MaxLength(20) month?: string | null;
  @IsOptional() @IsString() @MaxLength(20) day?: string | null;
  @IsOptional() @IsString() @MaxLength(20) year?: string | null;
}

class SlcYearPartsDto {
  @IsOptional() @IsString() @MaxLength(20) from?: string | null;
  @IsOptional() @IsString() @MaxLength(20) to?: string | null;
}

class SlcPlaceOfBirthDto {
  @IsOptional() @IsString() @MaxLength(TEXT) country?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) province?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) city?: string | null;
}

export class RenderLeavingCertificateDto {
  // ── Fields the operator may correct on the form ──
  @IsOptional() @IsString() @MaxLength(50) registration_number?: string | null;
  @IsOptional() @IsString() @MaxLength(50) gr_number?: string | null;
  @IsOptional() @IsString() @MaxLength(50) slc_number?: string | null;

  @IsOptional() @ValidateNested() @Type(() => SlcNamePartsDto) name?: SlcNamePartsDto;
  @IsOptional() @ValidateNested() @Type(() => SlcNamePartsDto) father_name?: SlcNamePartsDto;
  @IsOptional() @ValidateNested() @Type(() => SlcDatePartsDto) dob?: SlcDatePartsDto;
  @IsOptional() @ValidateNested() @Type(() => SlcPlaceOfBirthDto) place_of_birth?: SlcPlaceOfBirthDto;

  @IsOptional() @IsString() @MaxLength(TEXT) nationality?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) gender?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) religion?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) identification_marks?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) last_school_attended?: string | null;

  @IsOptional() @ValidateNested() @Type(() => SlcDatePartsDto) date_of_admission?: SlcDatePartsDto;
  @IsOptional() @ValidateNested() @Type(() => SlcYearPartsDto) scholastic_year_admitted?: SlcYearPartsDto;
  @IsOptional() @IsString() @MaxLength(TEXT) class_admitted?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) present_level?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) section?: string | null;
  @IsOptional() @ValidateNested() @Type(() => SlcYearPartsDto) scholastic_year_present?: SlcYearPartsDto;
  @IsOptional() @ValidateNested() @Type(() => SlcDatePartsDto) last_date_of_attendance?: SlcDatePartsDto;
  @IsOptional() @IsString() @MaxLength(TEXT) reason_for_leaving?: string | null;
  @IsOptional() @ValidateNested() @Type(() => SlcYearPartsDto) result_scholastic_year?: SlcYearPartsDto;
  @IsOptional() @IsString() @MaxLength(TEXT) passed_promoted_level?: string | null;
  @IsOptional() @ValidateNested() @Type(() => SlcYearPartsDto) passed_promoted_year?: SlcYearPartsDto;
  @IsOptional() @IsString() @MaxLength(TEXT) resit_subjects?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) detained_level?: string | null;
  @IsOptional() @ValidateNested() @Type(() => SlcYearPartsDto) detained_year?: SlcYearPartsDto;
  @IsOptional() @IsString() @MaxLength(TEXT) school_dues?: string | null;
  @IsOptional() @IsString() @MaxLength(500) remarks?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) prepared_by?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) rechecked_by?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) posted_by?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) class_teacher?: string | null;
  @IsOptional() @IsString() @MaxLength(TEXT) programme_directress?: string | null;
  @IsOptional() @IsString() @MaxLength(50) day?: string | null;
  @IsOptional() @IsString() @MaxLength(50) date?: string | null;

  // ── Read-only keys the form echoes back: accepted, then ignored ──
  @Allow() cc?: unknown;
  @Allow() header_title?: unknown;
  @Allow() header_prefix?: unknown;
  @Allow() slc_template?: unknown;
  @Allow() slc_template_prefix?: unknown;
  @Allow() campus_footer?: unknown;
  @Allow() campus_name?: unknown;
  @Allow() campus_address?: unknown;
  @Allow() photograph_url?: unknown;
  /** TAFSD-596: where the last date of attendance came from; the form shows it, the certificate never does. */
  @Allow() last_attendance?: unknown;
}

/** Keys of RenderLeavingCertificateDto that never reach the certificate. */
export const READ_ONLY_SLC_KEYS = [
  'cc',
  'header_title',
  'header_prefix',
  'slc_template',
  'slc_template_prefix',
  'campus_footer',
  'campus_name',
  'campus_address',
  'photograph_url',
  'last_attendance',
] as const;
