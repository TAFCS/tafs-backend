import { Body, Controller, Delete, Get, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtStaffGuard } from '../../../common/guards/jwt-staff.guard';
import { PoliciesGuard } from '../../../common/guards/policies.guard';
import { TileActionGuard } from '../../../common/guards/tile-action.guard';
import { CheckPolicies } from '../../../decorators/check-policies.decorator';
import { RequireAction } from '../../../decorators/require-action.decorator';
import { CurrentUser } from '../../../decorators/current-user.decorator';
import { Action } from '../../auth/casl/actions';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { createApiResponse } from '../../../utils/serializer.util';
import { PayrollService } from './payroll.service';
import {
  ChangeNpdDto,
  CreatePayrollAdjustmentDto,
  MarkAdjustmentPaidDto,
  PreviewLineCorrectionDto,
  RecordLineCorrectionDto,
  NpdChangePreviewQueryDto,
  PayrollAdjustmentReasonDto,
  UpdatePayrollAdjustmentDto,
} from './dto/payroll-adjustment.dto';
import { GenerateCustomPayrollRunDto, GeneratePayrollRunDto, ListPayrollRunsQueryDto, RenamePayrollRunDto, SearchPayrollRunLinesQueryDto, SearchPayrollRunsQueryDto } from './dto/payroll.dto';
import { BulkStatutoryWaiversDto, DecidePayrollFlagDto, SetDeductionWaiversDto, DisbursePayrollLineDto, ExcludePayrollLineDto, SetFullPayDto, SetStatutoryWaiversDto, SettlePayrollLineDto, UndoPayrollPaymentDto } from './dto/payroll-self.dto';

@ApiTags('HR Payroll')
@ApiBearerAuth()
@Controller('hr/payroll/runs')
@UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
export class PayrollController {
  constructor(private readonly payrollService: PayrollService) {}

  @Get()
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#view')
  async list(@Query() query: ListPayrollRunsQueryDto, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.listRuns(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll runs retrieved successfully');
  }

  @Post()
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#generate')
  async generate(@Body() dto: GeneratePayrollRunDto, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.generateRun(dto, user);
    return createApiResponse(data, HttpStatus.CREATED, 'Payroll run generated successfully');
  }

  // TAFSD-271: hand-picked employees over any date range (one run per campus).
  @Post('custom')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#generate')
  async generateCustom(@Body() dto: GenerateCustomPayrollRunDto, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.generateCustomRun(dto, user);
    return createApiResponse(data, HttpStatus.CREATED, 'Custom payroll run generated successfully');
  }

  // TAFSD-641: find a run by number, name, campus or an employee on it.
  // Declared before ':id' so the path isn't read as a run id.
  @Get('search-simple')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#view')
  async searchSimple(@Query() query: SearchPayrollRunsQueryDto, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.searchSimple(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll runs found');
  }

  // TAFSD-738: the run page's search box. Employees on this run only, by name,
  // code, CNIC or device PIN; same guards as opening the run.
  @Get(':id/search-simple')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#view')
  async searchRunLines(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: SearchPayrollRunLinesQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.searchRunLines(id, query.q, user);
    return createApiResponse(data, HttpStatus.OK, 'Employees on this run found');
  }

  @Get(':id')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#view')
  async getOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.getRun(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll run retrieved successfully');
  }

  @Get(':id/export')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#export')
  async exportRun(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload, @Res() res: Response) {
    const buffer = await this.payrollService.exportRun(id, user);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="payroll-run-${id}.xlsx"`,
      'Content-Length': buffer.length,
    });
    res.send(buffer);
  }

  @Post(':id/finalize')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#finalize')
  async finalize(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.finalizeRun(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll run finalized successfully');
  }

  @Post(':id/unfinalize')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#unfinalize')
  async unfinalize(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.unfinalizeRun(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll run un-finalized successfully');
  }

  // TAFSD-478: finalizing no longer shows a run to staff; this does.
  @Post(':id/release')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#finalize')
  async release(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.releaseRun(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll run released to the staff app');
  }

  @Post(':id/unrelease')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#finalize')
  async unrelease(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.unreleaseRun(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll run hidden from the staff app');
  }

  // TAFSD-719: name a run after it's generated (naming happens at generate, so same permission).
  @Patch(':id')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#generate')
  async rename(@Param('id', ParseIntPipe) id: number, @Body() dto: RenamePayrollRunDto, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.renameRun(id, dto.group_name, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll run renamed');
  }

  @Delete(':id')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#delete')
  async remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.deleteRun(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll run deleted successfully');
  }

  @Post(':runId/lines/:employeeId/disburse')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#disburse')
  async disburseLine(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: DisbursePayrollLineDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.disburseLine(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll line marked as disbursed');
  }

  @Post(':runId/disburse-all')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#disburse')
  async disburseAll(
    @Param('runId', ParseIntPipe) runId: number,
    @Body() dto: DisbursePayrollLineDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.disburseAll(runId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'All undisbursed payroll lines marked as disbursed');
  }

  @Post(':runId/lines/:employeeId/regenerate')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async regenerateLine(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.regenerateLine(runId, employeeId, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll line regenerated successfully');
  }

  @Post(':runId/lines/:employeeId/finalize')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#finalize')
  async finalizeLine(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.finalizeLine(runId, employeeId, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll line finalized successfully');
  }

  @Post(':runId/lines/:employeeId/unfinalize')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#unfinalize')
  async unfinalizeLine(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.unfinalizeLine(runId, employeeId, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll line un-finalized successfully');
  }

  @Post(':runId/lines/:employeeId/exclude')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async excludeLine(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: ExcludePayrollLineDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.excludeLine(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Employee excluded from payroll run');
  }

  @Post(':runId/lines/:employeeId/full-pay')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async setFullPay(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: SetFullPayDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.setFullPayOverride(runId, employeeId, dto.enabled, user);
    return createApiResponse(data, HttpStatus.OK, dto.enabled ? 'Employee set to full salary' : 'Full salary override removed');
  }

  @Post(':runId/statutory-waivers')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async setStatutoryWaiversBulk(
    @Param('runId', ParseIntPipe) runId: number,
    @Body() dto: BulkStatutoryWaiversDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.setStatutoryWaiversBulk(runId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Statutory deductions updated for this cycle');
  }

  @Post(':runId/lines/:employeeId/statutory-waivers')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async setStatutoryWaivers(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: SetStatutoryWaiversDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.setStatutoryWaivers(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Statutory deductions updated for this cycle');
  }

  // TAFSD-471/472: deductions off for the cycle by type, or on single days.
  @Post(':runId/lines/:employeeId/deduction-waivers')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async setDeductionWaivers(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: SetDeductionWaiversDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.setDeductionWaivers(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Deductions updated for this cycle');
  }

  @Post(':runId/lines/:employeeId/include')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async includeLine(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.includeLine(runId, employeeId, user);
    return createApiResponse(data, HttpStatus.OK, 'Employee re-included on payroll run');
  }

  @Post(':runId/lines/:employeeId/settle')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#line_manage')
  async settleLine(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: SettlePayrollLineDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.settleLine(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll line settled and payslip generated');
  }

  /** TAFSD-722: super admin only (checked in the service); the line goes back to "to pay". */
  @Post(':runId/lines/:employeeId/undo-payment')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#disburse')
  async undoPayment(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: UndoPayrollPaymentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.undoPayment(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Payment undone; the employee is back on the to-pay list');
  }

  // ── TAFSD-726: adjustments ──

  @Post(':runId/lines/:employeeId/adjustments')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#adjust')
  async addAdjustment(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: CreatePayrollAdjustmentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.addAdjustment(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.CREATED, 'Adjustment added');
  }

  @Patch(':runId/lines/:employeeId/adjustments/:adjustmentId')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#adjust')
  async updateAdjustment(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Param('adjustmentId', ParseIntPipe) adjustmentId: number,
    @Body() dto: UpdatePayrollAdjustmentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.updateAdjustment(runId, employeeId, adjustmentId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Adjustment updated');
  }

  /** POST rather than DELETE: a cancel carries a reason and keeps the row. */
  @Post(':runId/lines/:employeeId/adjustments/:adjustmentId/cancel')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#adjust')
  async cancelAdjustment(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Param('adjustmentId', ParseIntPipe) adjustmentId: number,
    @Body() dto: PayrollAdjustmentReasonDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.cancelAdjustment(runId, employeeId, adjustmentId, dto.reason, user);
    return createApiResponse(data, HttpStatus.OK, 'Adjustment cancelled');
  }

  // ── TAFSD-745: correct a finalized line's attendance deductions ──

  @Post(':runId/lines/:employeeId/correction/preview')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#adjust')
  async previewLineCorrection(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: PreviewLineCorrectionDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.previewLineCorrection(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'Line worked out again');
  }

  @Post(':runId/lines/:employeeId/correction')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#adjust')
  async recordLineCorrection(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: RecordLineCorrectionDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.recordLineCorrection(runId, employeeId, dto, user);
    return createApiResponse(data, HttpStatus.CREATED, 'Correction recorded as an adjustment');
  }

  @Post(':runId/lines/:employeeId/adjustments/:adjustmentId/paid')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#disburse')
  async markAdjustmentPaid(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Param('adjustmentId', ParseIntPipe) adjustmentId: number,
    @Body() dto: MarkAdjustmentPaidDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.markAdjustmentPaid(runId, employeeId, adjustmentId, dto ?? {}, user);
    return createApiResponse(data, HttpStatus.OK, 'Adjustment marked paid');
  }

  /** Super admin only (checked in the service). */
  @Post(':runId/lines/:employeeId/adjustments/:adjustmentId/undo-paid')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#disburse')
  async undoAdjustmentPaid(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Param('adjustmentId', ParseIntPipe) adjustmentId: number,
    @Body() dto: PayrollAdjustmentReasonDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.undoAdjustmentPaid(runId, employeeId, adjustmentId, dto.reason, user);
    return createApiResponse(data, HttpStatus.OK, 'Adjustment back to to pay');
  }

  @Get('adjustments/pending/:employeeId')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#view')
  async pendingAdjustments(@Param('employeeId', ParseIntPipe) employeeId: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.payrollService.pendingAdjustments(employeeId, user);
    return createApiResponse(data, HttpStatus.OK, 'Pending adjustments retrieved');
  }

  // ── TAFSD-727: change NPD ──

  @Get('npd-change/:employeeId/preview')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#adjust')
  async previewNpdChange(
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Query() query: NpdChangePreviewQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.previewNpdChange(employeeId, query, user);
    return createApiResponse(data, HttpStatus.OK, 'NPD change preview');
  }

  @Post('npd-change/:employeeId')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#adjust')
  async changeNpd(
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() dto: ChangeNpdDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.changeNpd(employeeId, dto, user);
    return createApiResponse(data, HttpStatus.OK, 'NPD changed');
  }

  @Get(':runId/lines/:employeeId/history')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#view')
  async getLineHistory(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.getLineHistory(runId, employeeId, user);
    return createApiResponse(data, HttpStatus.OK, 'Payment history retrieved');
  }

  @Patch(':runId/lines/:employeeId/flags/:flagId')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Payroll'))
  @RequireAction('hr.payroll#flag_review')
  async decideFlag(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Param('flagId', ParseIntPipe) flagId: number,
    @Body() dto: DecidePayrollFlagDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.decidePayrollFlag(runId, employeeId, flagId, dto.status, user);
    return createApiResponse(data, HttpStatus.OK, 'Payroll flag decision recorded');
  }

  @Get(':runId/lines/:employeeId/payslip')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Payroll'))
  @RequireAction('hr.payroll#view')
  async getPayslip(
    @Param('runId', ParseIntPipe) runId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.payrollService.getPayslip(runId, employeeId, user);
    return createApiResponse(data, HttpStatus.OK, 'Payslip retrieved successfully');
  }
}
