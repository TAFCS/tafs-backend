import { Controller, Get, Param, ParseIntPipe, Query, UseGuards } from '@nestjs/common';
import { AppPortalService } from './app-portal.service';
import { JwtParentGuard } from '../../common/guards/jwt-parent.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import type { IJwtParentPayload } from '../auth/interfaces/jwt-payload.interface';

/**
 * Parent app routes keyed by a student CC. Every one must check that the CC
 * belongs to the caller's family (`assertStudentInFamily`), or any parent login
 * could read any student by changing the number (TAFSD-669).
 */
@Controller('app')
@UseGuards(JwtParentGuard)
export class AppPortalController {
  constructor(private readonly appPortalService: AppPortalService) {}

  @Get('student/:cc/ledger')
  async getStudentLedger(
    @Param('cc', ParseIntPipe) cc: number,
    @CurrentUser() user: IJwtParentPayload,
  ) {
    await this.appPortalService.assertStudentInFamily(cc, user.familyId);
    return this.appPortalService.getStudentLedger(cc);
  }

  @Get('student/:cc/attendance-history')
  async getStudentAttendanceHistory(
    @Param('cc', ParseIntPipe) cc: number,
    @CurrentUser() user: IJwtParentPayload,
    @Query('month') month: string, // YYYY-MM
  ) {
    await this.appPortalService.assertStudentInFamily(cc, user.familyId);
    const departure = await this.appPortalService.departureUnlessLocked(cc);
    return this.appPortalService.getStudentAttendanceHistory(
      cc,
      month,
      departure?.left_on ?? null,
    );
  }

  /**
   * TAFSD-776: a graduate's alumni portal (card, "Your years at TAFS", alumni
   * notices). 404 for a child who did not graduate, 403 ALUMNI_LOCKED with the
   * amount while the graduate still owes fees.
   */
  @Get('student/:cc/alumni')
  async getAlumniPortal(
    @Param('cc', ParseIntPipe) cc: number,
    @CurrentUser() user: IJwtParentPayload,
  ) {
    await this.appPortalService.assertStudentInFamily(cc, user.familyId);
    return this.appPortalService.getAlumniPortal(cc, user.familyId);
  }
}
