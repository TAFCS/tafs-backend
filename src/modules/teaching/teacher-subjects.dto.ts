import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';

const YEAR = /^\d{4}-\d{4}$/;

/** TAFSD-782: one cell of the Teacher subjects screen and the teacher to add or take out. */
export class TeacherSubjectCellDto {
  @IsInt()
  @Min(1)
  employee_id: number;

  @IsInt()
  @Min(1)
  campus_id: number;

  @IsInt()
  @Min(1)
  class_id: number;

  @IsInt()
  @Min(1)
  section_id: number;

  @IsInt()
  @Min(1)
  subject_id: number;

  /** The year whose subject tree decides which subjects a teacher can be added to. Default: the current one. */
  @IsOptional()
  @Matches(YEAR)
  year?: string;
}

export class SectionRefDto {
  @IsInt()
  @Min(1)
  campus_id: number;

  @IsInt()
  @Min(1)
  section_id: number;
}

/** "Same for all sections": the subject's specific teachers in `to` become those of `from`. */
export class CopyTeacherSubjectDto {
  @IsInt()
  @Min(1)
  class_id: number;

  @IsInt()
  @Min(1)
  subject_id: number;

  @ValidateNested()
  @Type(() => SectionRefDto)
  from: SectionRefDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => SectionRefDto)
  to: SectionRefDto[];

  @IsOptional()
  @Matches(YEAR)
  year?: string;
}
