import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { UAN_FORMAT } from './uan-format';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** TAFSD-672. address / uan_number / gr_prefix: '' or null = inherit the campus's value. */
export class CreateSubCampusDto {
  @Transform(trim)
  @IsString()
  @MaxLength(10)
  code: string;

  @Transform(trim)
  @IsString()
  @MaxLength(100)
  name: string;

  @IsOptional()
  @IsString()
  address?: string | null;

  @IsOptional()
  @Transform(trim)
  @ValidateIf((_, v) => v != null && v !== '')
  @IsString()
  @Matches(UAN_FORMAT, { message: 'UAN number must be written as 111-XXX-XXX' })
  uan_number?: string | null;

  /** Student G.R. series prefix, e.g. "K-2-". Format checked by the service. */
  @IsOptional()
  @ValidateIf((_, v) => v != null)
  @IsString()
  @MaxLength(20)
  gr_prefix?: string | null;

  /** Classes of the campus this sub-campus covers; they pick its G.R. series. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  class_ids?: number[];
}

export class UpdateSubCampusDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(10)
  code?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @ValidateIf((_, v) => v != null)
  @IsString()
  address?: string | null;

  @IsOptional()
  @Transform(trim)
  @ValidateIf((_, v) => v != null && v !== '')
  @IsString()
  @Matches(UAN_FORMAT, { message: 'UAN number must be written as 111-XXX-XXX' })
  uan_number?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v != null)
  @IsString()
  @MaxLength(20)
  gr_prefix?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  class_ids?: number[];
}

export class GrSeriesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  class_id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  academic_system?: string;
}
