import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { AdmissionTestResultMode } from '@prisma/client';
import { TEST_TIME } from './admission-test-settings.logic';

export class SetupSubjectDto {
  @IsInt()
  @Min(1)
  subject_id: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(10000)
  max_marks: number;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  syllabus_text?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort?: number;
}

/**
 * The whole of one setup row: the class-wide one (discipline null) or one
 * discipline's. Its subjects replace what was there.
 */
export class SaveSetupDto {
  /** Null or absent: the class-wide setup. Otherwise one of the class's disciplines. */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  discipline?: string | null;

  @IsEnum(AdmissionTestResultMode)
  result_mode: AdmissionTestResultMode;

  /** Percent of the total marks. Only a suggestion on the test-day screen. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  pass_mark?: number | null;

  /** The class's disciplines. Only on the class-wide setup; ignored with a discipline. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  disciplines?: string[];

  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => SetupSubjectDto)
  subjects: SetupSubjectDto[];
}

export class SaveCampusRuleDto {
  @IsInt()
  @Min(0)
  @Max(60)
  min_gap_days: number;

  @IsString()
  @Matches(TEST_TIME, {
    message: 'test_time must be HH:mm, 24-hour (e.g. 09:00)',
  })
  test_time: string;

  /** Blank or null: the campus address. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  venue?: string | null;

  /** Null: no cap. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  max_per_saturday?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  instructions_text?: string | null;
}
