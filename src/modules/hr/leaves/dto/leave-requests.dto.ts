import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { LeaveRequestStatus } from '@prisma/client';
import { IsArray, IsBoolean, IsDateString, IsEnum, IsInt, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { toNumberArray, toStringArray } from '../../../../common/transforms/query-array.transform';

export class CreateLeaveRequestDto {
  @ApiProperty({ description: 'Leave type code: SICK | CASUAL (permanent staff only, one day, once per 26th–25th pay cycle) | UNPAID' })
  @IsString()
  @MinLength(2)
  @MaxLength(20)
  leaveTypeCode: string;

  @ApiProperty({ example: '2026-03-01' })
  @IsDateString()
  startDate: string;

  @ApiProperty({ example: '2026-03-03' })
  @IsDateString()
  endDate: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  attachmentUrl?: string;

  @ApiPropertyOptional({ enum: ['image', 'document'] })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  attachmentType?: string;
}

export class ListLeaveRequestsQueryDto {
  @ApiPropertyOptional({ type: [Number], description: 'Campus IDs (comma-separated or repeated)' })
  @IsOptional()
  @Transform(toNumberArray)
  @IsArray()
  @IsInt({ each: true })
  campusId?: number[];

  @ApiPropertyOptional({ type: [String], description: 'Leave type codes (comma-separated or repeated)' })
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsString({ each: true })
  leaveTypeCode?: string[];

  @ApiPropertyOptional({ enum: LeaveRequestStatus, isArray: true })
  @IsOptional()
  @Transform(toStringArray)
  @IsArray()
  @IsEnum(LeaveRequestStatus, { each: true })
  status?: LeaveRequestStatus[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  fromDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  toDate?: string;
}

export class ReviewLeaveRequestDto {
  @ApiProperty({ enum: LeaveRequestStatus })
  @IsEnum(LeaveRequestStatus)
  status: LeaveRequestStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reviewReason?: string;

  /**
   * TAFSD-462: required when approving sick leave — paid days stay SICK_LEAVE,
   * unpaid days are marked UNPAID_LEAVE and payroll deducts them. Ignored for
   * other types, which are paid or unpaid by type.
   */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isPaid?: boolean;
}

export class RevokeLeaveRequestDto {
  @ApiProperty()
  @IsString()
  @MaxLength(500)
  reviewReason: string;
}

/**
 * TAFSD-624: HR puts an employee on leave without a request from them. Saved
 * already approved. Used by both the check (warnings, nothing saved) and the
 * mark route.
 */
export class MarkLeaveDto {
  @ApiProperty()
  @IsInt()
  employeeId: number;

  @ApiProperty({ description: 'Leave type code, e.g. SICK | CASUAL | UNPAID' })
  @IsString()
  @MinLength(2)
  @MaxLength(20)
  leaveTypeCode: string;

  @ApiProperty({ example: '2026-03-01' })
  @IsDateString()
  startDate: string;

  @ApiProperty({ example: '2026-03-03' })
  @IsDateString()
  endDate: string;

  @ApiProperty({ description: 'Why HR is entering it. Shown to the employee.' })
  @IsString()
  @MaxLength(1000)
  reason: string;

  /** Required for sick leave (TAFSD-462); other types are paid or unpaid by type. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isPaid?: boolean;

  /**
   * The leave breaks a leave-type rule (TAFSD-621: casual leave is one day,
   * permanent staff only, once per pay cycle). HR may enter it anyway, but
   * only after seeing the warning and sending this as true.
   */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  overrideRules?: boolean;
}
