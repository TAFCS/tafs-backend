import { SubjectType } from '@prisma/client';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsBoolean,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';

export class ListSubjectsQueryDto {
  @IsOptional()
  @IsString()
  academic_system?: string;

  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return undefined;
  })
  @IsBoolean()
  active?: boolean;
}

export class CreateSubjectDto {
  @IsString()
  @MaxLength(100)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  academic_system?: string;

  /** TAFSD-736: Academic (default), Co-curricular or Activity. */
  @IsOptional()
  @IsEnum(SubjectType)
  subject_type?: SubjectType;
}

export class UpdateSubjectDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  academic_system?: string;

  @IsOptional()
  @IsEnum(SubjectType)
  subject_type?: SubjectType;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class TimetableGridQueryDto {
  @Type(() => Number)
  @IsInt()
  campus_id: number;

  @Type(() => Number)
  @IsInt()
  class_id: number;

  @Type(() => Number)
  @IsInt()
  section_id: number;

  @IsString()
  @MaxLength(10)
  academic_year: string;
}

export class DaySlotsQueryDto {
  @Type(() => Number)
  @IsInt()
  campus_id: number;

  @Type(() => Number)
  @IsInt()
  class_id: number;

  @Type(() => Number)
  @IsInt()
  section_id: number;

  @IsString()
  date: string;
}

export class CreateTimetableDto {
  @Type(() => Number)
  @IsInt()
  campus_id: number;

  @Type(() => Number)
  @IsInt()
  class_id: number;

  @Type(() => Number)
  @IsInt()
  section_id: number;

  @IsString()
  @MaxLength(10)
  academic_year: string;
}

export class GroupDaySlotsQueryDto {
  @Type(() => Number)
  @IsInt()
  teaching_group_id: number;

  @IsString()
  date: string;
}

export class TeachingGroupGridQueryDto {
  @Type(() => Number)
  @IsInt()
  teaching_group_id: number;

  @IsString()
  @MaxLength(10)
  academic_year: string;
}

export class CreateGroupTimetableDto {
  @Type(() => Number)
  @IsInt()
  teaching_group_id: number;

  @IsString()
  @MaxLength(10)
  academic_year: string;
}

export class ListClassPeriodsQueryDto {
  @Type(() => Number)
  @IsInt()
  campus_id: number;

  @Type(() => Number)
  @IsInt()
  class_id: number;
}

export class UpsertClassPeriodDto {
  @Type(() => Number)
  @IsInt()
  campus_id: number;

  @Type(() => Number)
  @IsInt()
  class_id: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  block_number: number;

  @IsString()
  start_time: string; // "HH:MM"

  @IsString()
  end_time: string; // "HH:MM"

  @IsOptional()
  @IsBoolean()
  is_break?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  label?: string;
}

export class UpsertSlotDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(6)
  day_of_week: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  block_number: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3)
  slot_order: number;

  @Type(() => Number)
  @IsInt()
  subject_id: number;

  @Type(() => Number)
  @IsInt()
  employee_id: number;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  room?: string;

  /**
   * Bypass the "teacher already scheduled at this time" conflict check.
   * Set when the two classes are deliberately taught together (merged
   * sections) so one teacher legitimately covers both at once.
   */
  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => value === true || value === 'true')
  allow_teacher_overlap?: boolean;
}
