import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../decorators/current-user.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { PoliciesGuard } from '../../common/guards/policies.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CheckPolicies } from '../../decorators/check-policies.decorator';
import { RequireAction } from '../../decorators/require-action.decorator';
import { Action } from '../auth/casl/actions';
import type { AppAbility } from '../auth/casl/casl-ability.factory';
import { createApiResponse } from '../../utils/serializer.util';
import { FinancialReportsService } from './financial-reports.service';
import { DefaulterNotifyService } from './defaulter-notify.service';
import { DefaulterHistoryService } from './defaulter-history.service';
import {
  DefaulterAsOfQueryDto,
  DefaulterCompareQueryDto,
  ExportDefaulterAsOfQueryDto,
  ExportDefaulterCompareQueryDto,
} from './dto/defaulter-history.dto';
import {
  ExportCollectionsQueryDto,
  ExportDefaultersQueryDto,
  ExportDepositsQueryDto,
  ExportFeeHeadsQueryDto,
  ExportFeeMatrixQueryDto,
  ExportFeePositionQueryDto,
  ListCollectionsQueryDto,
  ListDefaultersQueryDto,
  ListDepositsQueryDto,
  ListFeeHeadsQueryDto,
  ListFeeMatrixQueryDto,
} from './dto/financial-report-query.dto';
import { DefaulterNotifyBodyDto, DefaulterNotifyPreviewQueryDto } from './dto/defaulter-notify.dto';
import {
  CreateFeeHeadsSnapshotDto,
  ListFeeHeadsSnapshotsQueryDto,
} from './dto/financial-report-snapshot.dto';

const canReadAnalytics = (ability: AppAbility) =>
  ability.can(Action.Read, 'all') || ability.can(Action.Manage, 'all');

const canFinalizeAnalytics = (ability: AppAbility) =>
  ability.can(Action.Manage, 'all');

@Controller('financial-reports')
@UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
export class FinancialReportsController {
  constructor(
    private readonly financialReportsService: FinancialReportsService,
    private readonly defaulterNotify: DefaulterNotifyService,
    private readonly defaulterHistory: DefaulterHistoryService,
  ) {}

  @Get('filter-options')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#view')
  async filterOptions() {
    const data = await this.financialReportsService.listFilterOptions();
    return createApiResponse(data, HttpStatus.OK, 'Financial report filters retrieved successfully');
  }

  @Get('fee-heads/snapshots')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#fee_heads.view')
  async listFeeHeadsSnapshots(
    @Query() query: ListFeeHeadsSnapshotsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.listFeeHeadsSnapshots(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Fee heads snapshots retrieved successfully');
  }

  @Post('fee-heads/snapshots')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#snapshot.manage')
  async createFeeHeadsSnapshot(
    @Body() dto: CreateFeeHeadsSnapshotDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.createFeeHeadsSnapshot(dto, user);
    return createApiResponse(data, HttpStatus.CREATED, 'Fee heads snapshot created successfully');
  }

  @Get('fee-heads/snapshots/:id')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#fee_heads.view')
  async getFeeHeadsSnapshot(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.getFeeHeadsSnapshot(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Fee heads snapshot retrieved successfully');
  }

  @Post('fee-heads/snapshots/:id/finalize')
  @CheckPolicies(canFinalizeAnalytics)
  @RequireAction('finance.financial_reports#snapshot.finalize')
  async finalizeFeeHeadsSnapshot(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.finalizeFeeHeadsSnapshot(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Fee heads snapshot finalized successfully');
  }

  @Delete('fee-heads/snapshots/:id')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#snapshot.manage')
  async deleteFeeHeadsSnapshot(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.deleteFeeHeadsSnapshot(id, user);
    return createApiResponse(data, HttpStatus.OK, 'Fee heads snapshot deleted successfully');
  }

  @Get('fee-heads')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#fee_heads.view')
  async listFeeHeads(
    @Query() query: ListFeeHeadsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.listFeeHeads(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Fee heads report retrieved successfully');
  }

  @Get('fee-heads/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#fee_heads.view', 'finance.financial_reports#export')
  async exportFeeHeads(
    @Query() query: ExportFeeHeadsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    const file = await this.financialReportsService.exportFeeHeads(query, user);
    this.sendFile(res, file);
  }

  /** TAFSD-620: Consolidated Fee Position Statement, from the Fee Heads page. */
  @Get('fee-position/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#fee_heads.view', 'finance.financial_reports#export')
  async exportFeePosition(
    @Query() query: ExportFeePositionQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    const file = await this.financialReportsService.exportFeePosition(query, user);
    this.sendFile(res, file);
  }

  @Get('deposits')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#deposits.view')
  async listDeposits(
    @Query() query: ListDepositsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.listDeposits(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Deposits report retrieved successfully');
  }

  @Get('deposits/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#deposits.view', 'finance.financial_reports#export')
  async exportDeposits(
    @Query() query: ExportDepositsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    const file = await this.financialReportsService.exportDeposits(query, user);
    this.sendFile(res, file);
  }

  // TAFSD-640: money received, split into current month / defaulters / advance.
  @Get('collections')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#collections.view')
  async listCollections(
    @Query() query: ListCollectionsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.listCollections(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Collections summary retrieved successfully');
  }

  @Get('collections/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#collections.view', 'finance.financial_reports#export')
  async exportCollections(
    @Query() query: ExportCollectionsQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    const file = await this.financialReportsService.exportCollections(query, user);
    this.sendFile(res, file);
  }

  @Get('fee-matrix')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#fee_matrix.view')
  async listFeeMatrix(
    @Query() query: ListFeeMatrixQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.listFeeMatrix(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Fee matrix report retrieved successfully');
  }

  @Get('fee-matrix/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#fee_matrix.view', 'finance.financial_reports#export')
  async exportFeeMatrix(
    @Query() query: ExportFeeMatrixQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    const file = await this.financialReportsService.exportFeeMatrix(query, user);
    this.sendFile(res, file);
  }

  @Get('defaulters')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.view')
  async listDefaulters(
    @Query() query: ListDefaultersQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.financialReportsService.listDefaulters(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Defaulters report retrieved successfully');
  }

  // TAFSD-675: the list as it stood on a past day, and what changed between two days.
  @Get('defaulters/snapshot-dates')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.view')
  async defaulterSnapshotDates() {
    const data = await this.defaulterHistory.snapshotDates();
    return createApiResponse(data, HttpStatus.OK, 'Defaulter snapshot dates retrieved successfully');
  }

  @Get('defaulters/as-of')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.view')
  async defaultersAsOf(@Query() query: DefaulterAsOfQueryDto, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.defaulterHistory.asOf(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Defaulters as of the date retrieved successfully');
  }

  @Get('defaulters/as-of/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.view', 'finance.financial_reports#export')
  async exportDefaultersAsOf(
    @Query() query: ExportDefaulterAsOfQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    this.sendFile(res, await this.defaulterHistory.exportAsOf(query, user));
  }

  @Get('defaulters/compare')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.view')
  async compareDefaulters(@Query() query: DefaulterCompareQueryDto, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.defaulterHistory.compare(query, user);
    return createApiResponse(data, HttpStatus.OK, 'Defaulters comparison retrieved successfully');
  }

  @Get('defaulters/compare/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.view', 'finance.financial_reports#export')
  async exportDefaultersComparison(
    @Query() query: ExportDefaulterCompareQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    this.sendFile(res, await this.defaulterHistory.exportCompare(query, user));
  }

  // TAFSD-384: the notice "Notify through app" would send, then send it.
  @Get('defaulters/:cc/notice-preview')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.notify')
  async previewDefaulterNotice(
    @Param('cc', ParseIntPipe) cc: number,
    @Query() query: DefaulterNotifyPreviewQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.defaulterNotify.preview(cc, query.as_of_date, user);
    return createApiResponse(data, HttpStatus.OK, 'Defaulter notice preview retrieved successfully');
  }

  @Post('defaulters/:cc/notify')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.notify')
  async notifyDefaulter(
    @Param('cc', ParseIntPipe) cc: number,
    @Body() dto: DefaulterNotifyBodyDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.defaulterNotify.send(cc, dto.as_of_date, user);
    return createApiResponse(data, HttpStatus.CREATED, 'Defaulter notified through the app');
  }

  @Get('defaulters/export')
  @CheckPolicies(canReadAnalytics)
  @RequireAction('finance.financial_reports#defaulters.view', 'finance.financial_reports#export')
  async exportDefaulters(
    @Query() query: ExportDefaultersQueryDto,
    @CurrentUser() user: IJwtStaffPayload,
    @Res() res: Response,
  ) {
    const file = await this.financialReportsService.exportDefaulters(query, user);
    this.sendFile(res, file);
  }

  private sendFile(
    res: Response,
    file: { buffer: Buffer; filename: string; contentType: string },
  ): void {
    res.set({
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${file.filename}"`,
      'Content-Length': file.buffer.length,
    });
    res.send(file.buffer);
  }
}
