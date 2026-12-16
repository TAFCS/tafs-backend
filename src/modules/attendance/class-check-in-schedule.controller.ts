import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Query,
  Param,
  ParseIntPipe,
  UseGuards,
  HttpStatus,
  Req,
  BadRequestException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { PoliciesGuard } from '../../common/guards/policies.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { RequireAction } from '../../decorators/require-action.decorator';
import { CheckPolicies } from '../../decorators/check-policies.decorator';
import { Action } from '../auth/casl/actions';
import { createApiResponse } from '../../utils/serializer.util';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { auditActorLabel } from '../../common/utils/audit-actor.util';
import {
  BulkCreateClassScheduleDto,
  BulkScheduleIdsDto,
  BulkUpdateClassScheduleDto,
  ClassCheckInScheduleService,
  CreateClassScheduleDto,
  UpdateClassScheduleDto,
} from './class-check-in-schedule.service';

@ApiTags('Class Check-In Schedules')
@ApiBearerAuth()
// Called only by the Attendance Settings page. Policy check unchanged and ANDed
// with the tile action; every route is limited to the caller's campus and class
// scope.
@Controller('hr/class-check-in-schedules')
@UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
export class ClassCheckInScheduleController {
  constructor(private readonly service: ClassCheckInScheduleService) {}

  @Get()
  @CheckPolicies((ability) => ability.can(Action.Read, 'Policy'))
  @RequireAction('attendance.settings#view')
  async findAll(
    @Query('campus_id') campusId: string | string[] | undefined,
    @Query('campus_ids') campusIds: string | string[] | undefined,
    @Req() req: { user: IJwtStaffPayload },
  ) {
    // TAFSD-772: repeated or comma-joined; none means every campus in scope.
    const raw = [campusId, campusIds].flat().filter((v): v is string => typeof v === 'string');
    const ids = raw.flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
    const parsed = ids.map((v) => Number(v));
    if (parsed.some((n) => !Number.isInteger(n) || n <= 0)) {
      throw new BadRequestException('campus_id must be a list of campus ids');
    }
    const data = await this.service.findAll([...new Set(parsed)], req.user);
    return createApiResponse(data, HttpStatus.OK, 'Class schedules retrieved successfully');
  }

  /**
   * The exact wording parents would get, without sending anything. The dialog
   * shows this beside the Notify toggle so nobody fires a push blind.
   */
  @Post('preview-notification')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async previewNotification(
    @Body()
    dto: {
      campus_id: number;
      class_id: number;
      expected_check_in: string;
      end_time?: string | null;
      effective_from: string;
      effective_to?: string | null;
    },
    @Req() req: { user: IJwtStaffPayload },
  ) {
    if (!dto?.campus_id || !dto?.class_id) {
      throw new BadRequestException('campus_id and class_id are required');
    }
    const data = await this.service.previewNotification(
      {
        campusId: dto.campus_id,
        classId: dto.class_id,
        expectedCheckIn: dto.expected_check_in,
        endTime: dto.end_time,
        effectiveFrom: dto.effective_from,
        effectiveTo: dto.effective_to,
      },
      req.user,
    );
    return createApiResponse(data, HttpStatus.OK, 'Notification preview generated');
  }

  @Post()
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async create(@Body() dto: CreateClassScheduleDto, @Req() req: { user: IJwtStaffPayload }) {
    const data = await this.service.create(dto, req.user.sub, auditActorLabel(req.user), req.user);
    return createApiResponse(data, HttpStatus.CREATED, 'Class schedule created successfully');
  }

  // ─── TAFSD-760: bulk actions. Same action and policy as a single write;
  // each row is still checked against the caller's campus and class scope.

  @Post('bulk-create')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async bulkCreate(@Body() dto: BulkCreateClassScheduleDto, @Req() req: { user: IJwtStaffPayload }) {
    const data = await this.service.bulkCreate(dto, req.user.sub, auditActorLabel(req.user), req.user);
    return createApiResponse(data, HttpStatus.CREATED, 'Class schedules created');
  }

  @Post('bulk-update')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async bulkUpdate(@Body() dto: BulkUpdateClassScheduleDto, @Req() req: { user: IJwtStaffPayload }) {
    const data = await this.service.bulkUpdate(dto, auditActorLabel(req.user), req.user);
    return createApiResponse(data, HttpStatus.OK, 'Class schedules updated');
  }

  @Post('bulk-delete')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async bulkDelete(@Body() dto: BulkScheduleIdsDto, @Req() req: { user: IJwtStaffPayload }) {
    const data = await this.service.bulkRemove(dto.ids, auditActorLabel(req.user), req.user);
    return createApiResponse(data, HttpStatus.OK, 'Class schedules deleted');
  }

  @Post('bulk-notify')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async bulkNotify(@Body() dto: BulkScheduleIdsDto, @Req() req: { user: IJwtStaffPayload }) {
    const data = await this.service.bulkNotify(dto.ids, auditActorLabel(req.user), req.user);
    return createApiResponse(data, HttpStatus.OK, 'Parents notified');
  }

  @Patch(':id')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateClassScheduleDto,
    @Req() req: { user: IJwtStaffPayload },
  ) {
    const data = await this.service.update(id, dto, auditActorLabel(req.user), req.user);
    return createApiResponse(data, HttpStatus.OK, 'Class schedule updated successfully');
  }

  @Delete(':id')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Policy'))
  @RequireAction('attendance.settings#schedules.manage')
  async remove(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: { user: IJwtStaffPayload },
  ) {
    const data = await this.service.remove(id, auditActorLabel(req.user), req.user);
    return createApiResponse(data, HttpStatus.OK, 'Class schedule deleted successfully');
  }
}
