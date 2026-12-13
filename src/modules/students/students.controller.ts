import { Body, Controller, Get, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../decorators/current-user.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import type { Response } from 'express';
import { StudentsService } from './students.service';
import { GetStudentsDto } from './dto/get-students.dto';
import { PaymentHistoryQueryDto } from './dto/payment-history-query.dto';
import { AssignStudentDto } from './dto/assign-student.dto';
import { PromoteSingleStudentDto } from './dto/promote-single-student.dto';
import { PromoteBulkStudentsDto } from './dto/promote-bulk-students.dto';
import { SuggestGrNumbersDto } from './dto/suggest-gr-numbers.dto';
import { ChangeStatusDto } from './dto/change-status.dto';
import { ReturnStudentDto } from './dto/return-student.dto';
import { StudentReturnMode } from '../../constants/student-return-mode.constant';
import { createApiResponse, createPaginatedApiResponse } from '../../utils/serializer.util';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { PoliciesGuard } from '../../common/guards/policies.guard';
import { RequireAction, RequireAnyAction, RequireAnyTile } from '../../decorators/require-action.decorator';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CheckPolicies } from '../../decorators/check-policies.decorator';
import { Action } from '../auth/casl/actions';
import { STUDENTS_MESSAGES } from '../../constants/api-response/students.constant';
import { SearchSimpleQueryDto } from './dto/search-simple-query.dto';
import { pktDateKey } from '../../common/utils/pkt-time.util';

@Controller('students')
@UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
export class StudentsController {
  constructor(private readonly studentsService: StudentsService) { }

  // The student search box is shared by every page that lists or picks students,
  // so it is open to a holder of ANY of those pages' tiles, not just the Student
  // Directory. That is an allowlist, not "any staff member": a user holding none
  // of them is still refused, and results stay limited to the caller's scope.
  // The Read Student policy check is dropped here on purpose: a user delegated
  // only, say, Receive Deposit holds none of the student capabilities it demands.
  // Add a tile here when a new page gains a student search.
  @Get('search-simple')
  @RequireAnyTile(
    'student.directory',
    'student.documents',
    'student.academic_actions',
    'finance.vouchers',
    'finance.single_voucher',
    'finance.bulk_voucher',
    'finance.receive_deposit',
    'finance.payment_history',
    'finance.postdated_cheques',
    'finance.student_overrides',
    'finance.financial_reports',
    'hr.employee_directory',
    'hr.register_employee',
    'hr.employee_loans',
    'hr.security_deposits',
    'attendance.student_attendance',
    'attendance.teaching_groups',
    'attendance.zk_device_logs',
    'communication.notice_board',
    'student.enrollments',
    'student.families',
    // TAFSD-605: Extracurricular Fees pages that pick a student.
    'extracurricular.student_charges',
    'extracurricular.single_voucher',
    'extracurricular.receive_deposit',
    'extracurricular.payment_history',
    'extracurricular.bulk_voucher',
  )
  async searchSimple(@Query() query: SearchSimpleQueryDto, @CurrentUser() user: IJwtStaffPayload) {
    const results = await this.studentsService.searchSimple(query, user);
    return createApiResponse(
      results,
      HttpStatus.OK,
      'Search results retrieved successfully',
    );
  }

  // Also the roster / preview list behind Academic Actions (bulk promote) and
  // Section Allocation Rules, the family-member lookup on Families, and the
  // section roster on Teaching Groups. An allowlist of tiles (holding a tile
  // means holding its `view`), not "any staff member"; scope is unchanged. The
  // Read Student policy check is dropped on purpose: a Families or Teaching
  // Groups user holds none of the student capabilities it demands.
  @Get()
  @RequireAnyTile(
    'student.directory',
    'student.academic_actions',
    'student.section_allocation',
    'school-setup.section_allocation',
    'student.families',
    'attendance.teaching_groups',
  )
  async findAll(
    @Query() query: GetStudentsDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const { items, meta } = await this.studentsService.findAll(query, user);
    return createPaginatedApiResponse(
      items,
      meta,
      HttpStatus.OK,
      STUDENTS_MESSAGES.LIST_SUCCESS,
    );
  }

  @Get('export')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student'))
  @RequireAction('student.directory#export')
  async exportExcel(
    @Query() query: GetStudentsDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    const buffer = await this.studentsService.exportExcel(query, user);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="student-directory-${pktDateKey()}.xlsx"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }

  @Get('fee-benefit-expiry-alerts')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student') || ability.can(Action.Read, 'Fee'))
  @RequireAction('student.directory#view')
  async feeBenefitExpiryAlerts(
    @Query('within_days') withinDays: string | undefined,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const days = withinDays != null && withinDays !== '' ? Number(withinDays) : 14;
    const alerts = await this.studentsService.getFeeBenefitExpiryAlerts(days, user);
    return createApiResponse(
      alerts,
      HttpStatus.OK,
      'Fee benefit expiry alerts retrieved successfully',
    );
  }

  @Post('gr-numbers/suggest-for-promotion')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student'))
  @RequireAnyAction('student.directory#promote', 'student.academic_actions#promote')
  async suggestGrNumbersForPromotion(@Body() dto: SuggestGrNumbersDto, @CurrentUser() user: IJwtStaffPayload) {
    await this.studentsService.assertStudentsVisible(user, dto.student_ccs);
    const assignments = await this.studentsService.suggestGrNumbersForPromotion(
      dto.student_ccs,
      dto.a_level !== false,
      dto.target_campus_id,
      dto.target_class_id,
    );
    return createApiResponse(
      { assignments },
      HttpStatus.OK,
      'GR number suggestions retrieved successfully',
    );
  }

  @Get(':id')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student'))
  @RequireAction('student.directory#view')
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const student = await this.studentsService.findOne(id, user);
    return createApiResponse(
      student,
      HttpStatus.OK,
      STUDENTS_MESSAGES.RETRIEVE_SUCCESS,
    );
  }

  @Get(':id/payment-history')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student'))
  @RequireAnyAction('student.directory#payment_history.view', 'finance.payment_history#view')
  async getPaymentHistory(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: PaymentHistoryQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const history = await this.studentsService.getPaymentHistory(
      id,
      query.academic_year,
      user,
    );
    return createApiResponse(
      history,
      HttpStatus.OK,
      'Payment history retrieved successfully',
    );
  }

  @Patch(':id/assignment')
  @CheckPolicies((ability) => ability.can(Action.Update, 'Student'))
  @RequireAnyAction(
    'student.directory#assignment.edit',
    'student.section_allocation#move',
    'school-setup.section_allocation#move',
  )
  async assignStudent(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignStudentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    await this.studentsService.assertStudentsVisible(user, [id]);
    this.studentsService.assertPlacementInScope(user, dto);
    const updated = await this.studentsService.assignStudent(id, dto, user.username);
    return createApiResponse(
      updated,
      HttpStatus.OK,
      'Student assignment updated successfully',
    );
  }

  @Patch(':id/unexpel')
  @CheckPolicies((ability) => ability.can(Action.Update, 'Student'))
  @RequireAction('student.directory#status.change')
  async unexpelStudent(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    await this.studentsService.assertStudentsVisible(user, [id]);
    const updated = await this.studentsService.unexpelStudent(id, user.username);
    return createApiResponse(
      updated,
      HttpStatus.OK,
      'Student unexpelled successfully',
    );
  }

  @Patch(':id/undo-left')
  @CheckPolicies((ability) => ability.can(Action.Update, 'Student'))
  @RequireAction('student.directory#status.change')
  async undoLeftStudent(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    await this.studentsService.assertStudentsVisible(user, [id]);
    const updated = await this.studentsService.undoLeftStudent(id, user.username);
    return createApiResponse(
      updated,
      HttpStatus.OK,
      'Student restored from left successfully',
    );
  }

  @Post(':id/return')
  @CheckPolicies((ability) => ability.can(Action.Update, 'Student'))
  @RequireAction('student.directory#status.change')
  async returnStudent(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReturnStudentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const updated = await this.studentsService.returnStudent(id, dto, user.username, user);
    return createApiResponse(
      updated,
      HttpStatus.OK,
      `Student ${dto.mode === StudentReturnMode.READMITTED ? 'readmitted' : 'reinstated'} successfully`,
    );
  }

  @Patch(':id/status')
  @CheckPolicies((ability) => ability.can(Action.Update, 'Student'))
  @RequireAction('student.directory#status.change')
  async changeStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ChangeStatusDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const updated = await this.studentsService.changeStatus(id, dto.status, dto.reason, user.username, user, dto.graduated_academic_year);
    return createApiResponse(
      updated,
      HttpStatus.OK,
      `Student status changed to ${dto.status} successfully`,
    );
  }

  @Post('promotion/single')
  @CheckPolicies((ability) => ability.can(Action.Update, 'Student'))
  @RequireAction('student.directory#promote')
  async promoteSingle(
    @Body() dto: PromoteSingleStudentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const result = await this.studentsService.promoteSingle(dto, user.username, user);
    return createApiResponse(
      result,
      HttpStatus.OK,
      STUDENTS_MESSAGES.PROMOTION_SINGLE_SUCCESS,
    );
  }

  @Post('promotion/bulk')
  @CheckPolicies((ability) => ability.can(Action.Update, 'Student'))
  @RequireAnyAction('student.directory#promote', 'student.academic_actions#promote')
  async promoteBulk(
    @Body() dto: PromoteBulkStudentsDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const result = await this.studentsService.promoteBulk(dto, user.username, user);
    return createApiResponse(
      result,
      HttpStatus.OK,
      STUDENTS_MESSAGES.PROMOTION_BULK_SUCCESS,
    );
  }

  @Get(':id/academic-history')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student'))
  @RequireAction('student.directory#progression.view')
  async getAcademicHistory(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    await this.studentsService.assertStudentsVisible(user, [id]);
    const history = await this.studentsService.getAcademicHistory(id);
    return createApiResponse(
      history,
      HttpStatus.OK,
      'Academic history retrieved successfully',
    );
  }

  @Get(':id/progression')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student'))
  @RequireAction('student.directory#progression.view')
  async getProgression(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    await this.studentsService.assertStudentsVisible(user, [id]);
    const periods = await this.studentsService.getProgressionPeriods(id);
    return createApiResponse(
      periods,
      HttpStatus.OK,
      'Progression periods retrieved successfully',
    );
  }

  @Get(':id/house-history')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Student'))
  @RequireAction('student.directory#progression.view')
  async getHouseHistory(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    await this.studentsService.assertStudentsVisible(user, [id]);
    const history = await this.studentsService.getHouseHistory(id);
    return createApiResponse(
      history,
      HttpStatus.OK,
      'House history retrieved successfully',
    );
  }
}
