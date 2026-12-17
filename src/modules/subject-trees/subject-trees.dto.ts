import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { SorChildrenMode, SubjectGradingKind } from '@prisma/client';

const YEAR = /^\d{4}-\d{4}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class NodeCodeDto {
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  board: string;

  @IsString()
  @MinLength(1)
  @MaxLength(40)
  code: string;
}

/** Settings of a node. Every field optional: only those sent change. */
export class NodeSettingsDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  paper_name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  sor_label?: string | null;

  @IsOptional()
  @IsInt()
  sort_order?: number;

  @IsOptional()
  @IsEnum(SorChildrenMode)
  children_on_sor?: SorChildrenMode;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  weight?: number | null;

  @IsOptional()
  @IsBoolean()
  counts_toward_parent?: boolean;

  @IsOptional()
  @IsBoolean()
  counts_toward_total?: boolean;

  @IsOptional()
  @IsEnum(SubjectGradingKind)
  grading_kind?: SubjectGradingKind;

  @IsOptional()
  @IsBoolean()
  is_compulsory?: boolean;

  @IsOptional()
  @IsInt()
  option_group_id?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  short_code?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  paper_code?: string | null;

  @IsOptional()
  @IsBoolean()
  is_taught?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => NodeCodeDto)
  codes?: NodeCodeDto[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  excluded_campus_ids?: number[];

  @IsOptional()
  @IsInt()
  parent_id?: number | null;

  /**
   * Other class trees of the same segment and year that get the same change.
   * When they cover every class of the segment, the segment template gets it too.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  also_tree_ids?: number[];
}

export class MoveNodeDto {
  /** The new parent; null for the top level. */
  @IsOptional()
  @IsInt()
  parent_id?: number | null;

  /** The sibling it goes after; null to go first. */
  @IsOptional()
  @IsInt()
  after_id?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  also_tree_ids?: number[];
}

export class CreateNodeDto extends NodeSettingsDto {
  /** A catalogue subject. Leave out and give paper_name for a paper/part of this tree only. */
  @IsOptional()
  @IsInt()
  subject_id?: number | null;
}

/** TAFSD-783: bring subjects and papers another class of the segment has into this one. */
export class AddFromSisterDto {
  @IsInt()
  source_tree_id: number;

  /** The other class's nodes to add. A missing subject above a chosen paper comes too. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  source_node_ids: number[];
}

export class CreateTreeDto {
  @Matches(YEAR, { message: 'academic_year must look like 2026-2027' })
  academic_year: string;

  @IsIn(['TEMPLATE', 'CLASS'])
  kind: 'TEMPLATE' | 'CLASS';

  @IsOptional()
  @IsInt()
  segment_id?: number;

  @IsOptional()
  @IsInt()
  class_id?: number;

  /**
   * CLASS: TEMPLATE (default) starts from the segment's template for the year and
   * stays linked to it; EMPTY starts blank. COPY (either kind) copies copy_from_tree_id.
   */
  @IsOptional()
  @IsIn(['TEMPLATE', 'EMPTY', 'COPY'])
  start_from?: 'TEMPLATE' | 'EMPTY' | 'COPY';

  @IsOptional()
  @IsInt()
  copy_from_tree_id?: number;
}

export class UpdateTreeDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  min_subjects?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  max_subjects?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class CopyYearDto {
  @Matches(YEAR)
  from_year: string;

  @Matches(YEAR)
  to_year: string;
}

export class OptionGroupDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @IsInt()
  @Min(1)
  @Max(20)
  pick_count: number;
}

export class SetChoiceDto {
  @IsInt()
  student_id: number;

  @IsInt()
  node_id: number;

  @Matches(DATE, { message: 'starts_on must be YYYY-MM-DD' })
  starts_on: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class EndChoiceDto {
  @Matches(DATE, { message: 'ends_on must be YYYY-MM-DD' })
  ends_on: string;
}

/** TAFSD-778: one cell of the Student subjects grid. */
export class StudentSubjectCellDto {
  @IsInt()
  student_id: number;

  @IsInt()
  node_id: number;
}

export class StudentSubjectUntickDto extends StudentSubjectCellDto {
  /** Also take the student out of the teaching groups of that subject (asked first on the grid). */
  @IsOptional()
  @IsBoolean()
  remove_from_groups?: boolean;
}

/** TAFSD-782: most students one bulk tick / untick or G.R. paste takes. */
export const STUDENT_SUBJECTS_BULK_MAX = 500;

/** TAFSD-782: tick or untick one elective for many students of one class. */
export class StudentSubjectsBulkDto {
  @IsOptional()
  @Matches(YEAR)
  year?: string;

  @IsInt()
  class_id: number;

  @IsInt()
  node_id: number;

  @IsIn(['tick', 'untick'])
  action: 'tick' | 'untick';

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(STUDENT_SUBJECTS_BULK_MAX)
  @IsInt({ each: true })
  student_ccs: number[];

  /** Untick: also take students out of that subject's teaching groups. Otherwise they are skipped. */
  @IsOptional()
  @IsBoolean()
  remove_from_groups?: boolean;
}

/** TAFSD-782: G.R. numbers pasted from a sheet, matched against one class's students. */
export class StudentSubjectsResolveGrDto {
  @IsOptional()
  @Matches(YEAR)
  year?: string;

  @IsInt()
  class_id: number;

  @IsArray()
  @ArrayMaxSize(2000)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  gr_numbers: string[];
}
