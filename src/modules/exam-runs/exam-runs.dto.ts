import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export class CreateRunDto {
  @IsInt()
  tree_id: number;

  @IsString()
  @MinLength(1)
  @MaxLength(150)
  name: string;
}

export class UpdateRunDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

/** A paper's date for one row. paper_date null removes it. campus_id null: every campus. */
export class RowSlotDto {
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  campus_id?: number | null;

  @ValidateIf((_, v) => v !== null)
  @Matches(DATE, { message: 'paper_date must be YYYY-MM-DD' })
  paper_date: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(TIME, { message: 'start_time must be HH:MM' })
  start_time?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(TIME, { message: 'end_time must be HH:MM' })
  end_time?: string | null;
}

export class RowDto {
  @IsInt()
  node_id: number;

  /** Omit to leave the tick as it is. */
  @IsOptional()
  @IsBoolean()
  ticked?: boolean;

  /** Omit to leave; null clears. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999)
  max_marks?: number | null;

  /** TAFSD-780: what this part adds to its parent's total. Omit to leave; null clears (counts as its max). */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999)
  counts_as?: number | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => RowSlotDto)
  slot?: RowSlotDto;
}

export class SaveRowsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => RowDto)
  rows: RowDto[];
}

export class CopyRunDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(60)
  @IsInt({ each: true })
  tree_ids: number[];
}

/** TAFSD-768: import Draft runs from these SOE schedules. */
export class SoeImportDto {
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{4}$/)
  academic_year?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  schedule_ids: number[];

  /** Also add the subjects and paper parts the SOE shows are missing (proposeFill). */
  @IsOptional()
  @IsBoolean()
  fill_subjects?: boolean;
}
