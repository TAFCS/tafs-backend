import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { Transform } from 'class-transformer';

export class GenerateVoucherPdfDto {
    @IsOptional()
    @IsBoolean()
    @Transform(({ value }) => value === 'true' || value === true)
    show_discount?: boolean;

    @IsOptional()
    @IsBoolean()
    @Transform(({ value }) => value === 'true' || value === true)
    paid_stamp?: boolean;

    @IsOptional()
    @IsBoolean()
    @Transform(({ value }) => value === 'true' || value === true)
    regenerate?: boolean;

    @IsOptional()
    @IsBoolean()
    @Transform(({ value }) => value === 'true' || value === true)
    send_notification?: boolean;

    @IsOptional()
    @IsBoolean()
    @Transform(({ value }) => value === 'true' || value === true)
    requires_release?: boolean;

    // TAFSD-419: turn the REVISED stamp on or off. Only honoured with regenerate.
    @IsOptional()
    @IsBoolean()
    @Transform(({ value }) => value === 'true' || value === true)
    is_revised?: boolean;

    // TAFSD-715: 'ubl' downloads the same voucher in UBL's layout. Leaves the
    // voucher and its normal challan untouched; the other options are ignored.
    @IsOptional()
    @IsIn(['standard', 'ubl'])
    format?: 'standard' | 'ubl';
}
