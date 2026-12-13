import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import {
  RequireAction,
  RequireAnyAction,
} from '../../decorators/require-action.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { VoucherRunsService } from './voucher-runs.service';

class OpenRunDto {
  @IsString()
  @Matches(/^\d{4}-\d{2}-01$/, {
    message: 'fee_date must be the 1st of a month (YYYY-MM-01).',
  })
  fee_date: string;
}

class ExcludeStudentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}

/**
 * TAFSD-729: monthly voucher Runs. Tile `finance.voucher_runs` (off by default).
 * The bulk voucher page and the deposit page read the two lookups below with
 * their own grants, so they can join a Run / show the released voucher.
 */
@Controller('voucher-runs')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class VoucherRunsController {
  constructor(private readonly runs: VoucherRunsService) {}

  @Get()
  @RequireAction('finance.voucher_runs#view')
  async list() {
    return { success: true, data: await this.runs.listRuns() };
  }

  /** The open Run, for the bulk voucher page. */
  @Get('current')
  @RequireAnyAction('finance.voucher_runs#view', 'finance.bulk_voucher#view')
  async current() {
    return { success: true, data: await this.runs.currentOpenRun() };
  }

  /** What a deposit released (a held student's late voucher), for the deposit page. */
  @Get('deposits/:depositId')
  @RequireAnyAction('finance.voucher_runs#view', 'finance.receive_deposit#view')
  async depositOutcome(@Param('depositId', ParseIntPipe) depositId: number) {
    return { success: true, data: await this.runs.depositOutcome(depositId) };
  }

  /** One Run. `q`, `campus_ids`, `class_ids`, `statuses` (comma-joined) narrow the student list. */
  @Get(':id')
  @RequireAction('finance.voucher_runs#view')
  async get(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
    @Query('q') q?: string,
    @Query('campus_ids') campusIds?: string,
    @Query('class_ids') classIds?: string,
    @Query('statuses') statuses?: string,
  ) {
    const ids = (v?: string) =>
      (v ?? '').split(',').map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
    return {
      success: true,
      data: await this.runs.getRun(id, user, {
        q,
        campus_ids: ids(campusIds),
        class_ids: ids(classIds),
        statuses: (statuses ?? '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean),
      }),
    };
  }

  @Post()
  @RequireAction('finance.voucher_runs#manage')
  async open(@Body() dto: OpenRunDto, @CurrentUser() user: IJwtStaffPayload) {
    return { success: true, data: await this.runs.openRun(dto.fee_date, user) };
  }

  @Post(':id/close')
  @RequireAction('finance.voucher_runs#manage')
  async close(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    return { success: true, data: await this.runs.closeRun(id, user) };
  }

  @Post(':id/students/:cc/exclude')
  @RequireAction('finance.voucher_runs#manage')
  async exclude(
    @Param('id', ParseIntPipe) id: number,
    @Param('cc', ParseIntPipe) cc: number,
    @Body() dto: ExcludeStudentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    return {
      success: true,
      data: await this.runs.excludeStudent(id, cc, dto.reason, user),
    };
  }

  @Post(':id/students/:cc/include')
  @RequireAction('finance.voucher_runs#manage')
  async include(
    @Param('id', ParseIntPipe) id: number,
    @Param('cc', ParseIntPipe) cc: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    return {
      success: true,
      data: await this.runs.includeStudent(id, cc, user),
    };
  }

  @Post(':id/students/:cc/retry')
  @RequireAction('finance.voucher_runs#manage')
  async retry(
    @Param('id', ParseIntPipe) id: number,
    @Param('cc', ParseIntPipe) cc: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    return { success: true, data: await this.runs.retryStudent(id, cc, user) };
  }
}
