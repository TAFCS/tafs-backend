import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/** TAFSD-732: the "view as parent" family picker. */
export class ViewAsParentSearchQueryDto {
  @ApiPropertyOptional({
    description:
      'Family number, household name, or a child / guardian name, CC, GR, CNIC or phone',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}
