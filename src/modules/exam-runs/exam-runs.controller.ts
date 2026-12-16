import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { RequireAction } from '../../decorators/require-action.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { CopyRunDto, CreateRunDto, SaveRowsDto, SoeImportDto, UpdateRunDto } from './exam-runs.dto';
import { ExamRunsService } from './exam-runs.service';

const by = (u: IJwtStaffPayload) => u?.username || String(u?.sub ?? 'system');
const campus = (v?: string) => {
  if (v == null || v === '' || v === 'all') return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/**
 * TAFSD-762: Exams (tile `school-setup.exams`). An exam run is one exam for one
 * class, laid over that class's subject tree: ticks, marks and paper dates.
 */
@Controller('exam-runs')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class ExamRunsController {
  constructor(private readonly runs: ExamRunsService) {}

  @Get('overview')
  @RequireAction('school-setup.exams#view')
  async overview(@Query('year') year?: string) {
    return { success: true, data: await this.runs.overview(year) };
  }

  @Get('trees/:treeId')
  @RequireAction('school-setup.exams#view')
  async treeRuns(@Param('treeId', ParseIntPipe) treeId: number) {
    return { success: true, data: await this.runs.treeRuns(treeId) };
  }

  /** TAFSD-768: what importing the year's SOE schedules would create. Writes nothing. */
  @Get('soe-import')
  @RequireAction('school-setup.exams#view')
  async soeImportPreview(@Query('year') year?: string, @Query('fill') fill?: string) {
    return { success: true, data: await this.runs.soeImportPreview(year, fill === '1' || fill === 'true') };
  }

  /** TAFSD-768: create Draft runs from the chosen SOE schedules. */
  @Post('soe-import')
  @RequireAction('school-setup.exams#runs.manage')
  async soeImport(@Body() dto: SoeImportDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.runs.soeImport(dto, by(u)) };
  }

  @Post()
  @RequireAction('school-setup.exams#runs.manage')
  async create(@Body() dto: CreateRunDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.runs.create(dto, by(u)) };
  }

  @Get(':id')
  @RequireAction('school-setup.exams#view')
  async get(@Param('id', ParseIntPipe) id: number, @Query('campus_id') campusId?: string) {
    return { success: true, data: await this.runs.get(id, campus(campusId)) };
  }

  @Patch(':id')
  @RequireAction('school-setup.exams#runs.manage')
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateRunDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.runs.update(id, dto, by(u)) };
  }

  @Delete(':id')
  @RequireAction('school-setup.exams#runs.manage')
  async remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.runs.remove(id, by(u)) };
  }

  @Put(':id/rows')
  @RequireAction('school-setup.exams#runs.manage')
  async saveRows(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SaveRowsDto,
    @CurrentUser() u: IJwtStaffPayload,
    @Query('campus_id') campusId?: string,
  ) {
    return { success: true, data: await this.runs.saveRows(id, dto, by(u), campus(campusId)) };
  }

  @Post(':id/check')
  @RequireAction('school-setup.exams#view')
  async check(@Param('id', ParseIntPipe) id: number) {
    return { success: true, data: await this.runs.check(id) };
  }

  @Post(':id/publish')
  @RequireAction('school-setup.exams#runs.publish')
  async publish(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.runs.publish(id, by(u)) };
  }

  @Post(':id/unpublish')
  @RequireAction('school-setup.exams#runs.publish')
  async unpublish(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.runs.unpublish(id, by(u)) };
  }

  @Post(':id/copy')
  @RequireAction('school-setup.exams#runs.manage')
  async copy(@Param('id', ParseIntPipe) id: number, @Body() dto: CopyRunDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.runs.copy(id, dto, by(u)) };
  }

  @Get(':id/timetable')
  @RequireAction('school-setup.exams#view')
  async timetable(@Param('id', ParseIntPipe) id: number) {
    return { success: true, data: await this.runs.timetable(id) };
  }
}
