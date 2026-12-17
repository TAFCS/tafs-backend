import {
  Body,
  Controller,
  Get,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { RequireAction } from '../../decorators/require-action.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  CopyTeacherSubjectDto,
  TeacherSubjectCellDto,
} from './teacher-subjects.dto';
import { TeacherSubjectsService } from './teacher-subjects.service';

const ids = (v?: string) =>
  (v ?? '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);

/**
 * TAFSD-782: Teacher subjects (Subjects tile `school-setup.subjects`). Reading
 * needs the tile; changing needs `teachers.manage`. Campus (and class/section)
 * scope applies to both.
 */
@Controller('teacher-subjects')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class TeacherSubjectsController {
  constructor(private readonly service: TeacherSubjectsService) {}

  /** One class's sections × top-level subjects for a year, and who teaches each cell. */
  @Get('class-matrix')
  @RequireAction('school-setup.subjects#view')
  async classMatrix(
    @CurrentUser() u: IJwtStaffPayload,
    @Query('class_id', ParseIntPipe) classId: number,
    @Query('year') year?: string,
    @Query('campus_ids') campusIds?: string,
  ) {
    return {
      success: true,
      data: await this.service.classMatrix(
        { classId, year, campusIds: ids(campusIds) },
        u,
      ),
    };
  }

  /** The "+" picker: active staff in scope matching `q`, `campus_id`'s own first. Empty `q` → []. */
  @Get('teachers/search-simple')
  @RequireAction('school-setup.subjects#teachers.manage')
  async searchTeachers(
    @CurrentUser() u: IJwtStaffPayload,
    @Query('q') q?: string,
    @Query('campus_id') campusId?: string,
  ) {
    const campus = Number(campusId);
    return {
      success: true,
      data: await this.service.searchTeachers(
        {
          q,
          campusId: Number.isInteger(campus) && campus > 0 ? campus : undefined,
        },
        u,
      ),
    };
  }

  @Post('add')
  @RequireAction('school-setup.subjects#teachers.manage')
  async add(
    @Body() dto: TeacherSubjectCellDto,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return { success: true, data: await this.service.add(dto, u) };
  }

  @Post('remove')
  @RequireAction('school-setup.subjects#teachers.manage')
  async remove(
    @Body() dto: TeacherSubjectCellDto,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return { success: true, data: await this.service.remove(dto, u) };
  }

  /** "Same for all sections": the subject's specific teachers in `to` become `from`'s. */
  @Post('copy')
  @RequireAction('school-setup.subjects#teachers.manage')
  async copy(
    @Body() dto: CopyTeacherSubjectDto,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return { success: true, data: await this.service.copy(dto, u) };
  }
}
