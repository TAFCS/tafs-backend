import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtStaffGuard } from '../../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../../common/guards/tile-action.guard';
import { RequireAction } from '../../../decorators/require-action.decorator';
import { CurrentUser } from '../../../decorators/current-user.decorator';
import { createApiResponse } from '../../../utils/serializer.util';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { ListLeaveRequestsQueryDto, MarkLeaveDto, ReviewLeaveRequestDto, RevokeLeaveRequestDto } from './dto/leave-requests.dto';
import { LeaveRequestsService } from './leave-requests.service';

@ApiTags('Leave Requests (Admin)')
@ApiBearerAuth()
@Controller('hr/leaves')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class LeaveRequestsController {
  constructor(private readonly leaveService: LeaveRequestsService) {}

  @Get()
  @RequireAction('attendance.leave_requests#view')
  async list(
    @Query() query: ListLeaveRequestsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.leaveService.listForReview(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Leave requests retrieved successfully');
  }

  /** TAFSD-624: the leave types HR can mark. Declared before :id. */
  @Get('mark/types')
  @RequireAction('attendance.leave_requests#mark_leave')
  async markTypes() {
    const data = await this.leaveService.markableLeaveTypes();
    return createApiResponse(data, HttpStatus.OK, 'Leave types retrieved successfully');
  }

  /** TAFSD-624: what marking this leave would do and what stands in its way. Saves nothing. */
  @Post('mark/check')
  @HttpCode(HttpStatus.OK)
  @RequireAction('attendance.leave_requests#mark_leave')
  async checkMark(
    @Body() dto: MarkLeaveDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.leaveService.checkMarkLeave(dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Leave checked');
  }

  /** TAFSD-624: put an employee on leave without a request from them, saved already approved. */
  @Post('mark')
  @RequireAction('attendance.leave_requests#mark_leave')
  async mark(
    @Body() dto: MarkLeaveDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.leaveService.markLeave(dto, user);
    return createApiResponse(data, HttpStatus.CREATED, 'Leave marked successfully');
  }

  @Get(':id')
  @RequireAction('attendance.leave_requests#view')
  async getOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.leaveService.getForReview(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Leave request retrieved successfully');
  }

  @Patch(':id/review')
  @RequireAction('attendance.leave_requests#approve')
  async review(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReviewLeaveRequestDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.leaveService.review(id, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Leave request reviewed successfully');
  }

  @Patch(':id/revoke')
  @RequireAction('attendance.leave_requests#approve')
  async revoke(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RevokeLeaveRequestDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.leaveService.revoke(id, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Leave request revoked successfully');
  }
}

