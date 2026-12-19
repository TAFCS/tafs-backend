import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { RequireAction } from '../../decorators/require-action.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { AdmissionTestSettingsService } from './admission-test-settings.service';
import { SaveCampusRuleDto, SaveSetupDto } from './admission-tests.dto';

/**
 * TAFSD-733: Admission Tests (tile `student.admission_tests`). Step 1
 * (TAFSD-749): each class's test setup and each campus's test-day rules.
 * Reading is `view` (booking reads the setup too); every change is
 * `manage_settings` and goes to the activity log.
 */
@Controller('admission-tests')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class AdmissionTestsController {
  constructor(private readonly settings: AdmissionTestSettingsService) {}

  @Get('settings/classes')
  @RequireAction('student.admission_tests#view')
  async listClasses(@CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.settings.listClasses(u) };
  }

  @Get('settings/classes/:classId')
  @RequireAction('student.admission_tests#view')
  async getClass(
    @Param('classId', ParseIntPipe) classId: number,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return { success: true, data: await this.settings.getClass(classId, u) };
  }

  @Put('settings/classes/:classId')
  @RequireAction('student.admission_tests#manage_settings')
  async saveSetup(
    @Param('classId', ParseIntPipe) classId: number,
    @Body() dto: SaveSetupDto,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return {
      success: true,
      data: await this.settings.saveSetup(classId, dto, u),
    };
  }

  /** `?discipline=X` removes that discipline's own subjects; without it, the class's whole test. */
  @Delete('settings/classes/:classId')
  @RequireAction('student.admission_tests#manage_settings')
  async removeSetup(
    @Param('classId', ParseIntPipe) classId: number,
    @CurrentUser() u: IJwtStaffPayload,
    @Query('discipline') discipline?: string,
  ) {
    return {
      success: true,
      data: await this.settings.removeSetup(classId, discipline, u),
    };
  }

  @Get('settings/campuses')
  @RequireAction('student.admission_tests#view')
  async listCampusRules(@CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.settings.listCampusRules(u) };
  }

  @Put('settings/campuses/:campusId')
  @RequireAction('student.admission_tests#manage_settings')
  async saveCampusRule(
    @Param('campusId', ParseIntPipe) campusId: number,
    @Body() dto: SaveCampusRuleDto,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return {
      success: true,
      data: await this.settings.saveCampusRule(campusId, dto, u),
    };
  }

  /** The settings page's Subjects search box: active catalogue subjects; empty `q` → []. */
  @Get('subjects/search-simple')
  @RequireAction('student.admission_tests#manage_settings')
  async searchSubjects(@Query('q') q?: string) {
    return { success: true, data: await this.settings.searchSubjects(q) };
  }
}
