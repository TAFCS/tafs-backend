import {
    BadRequestException,
    ForbiddenException,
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
    Req,
    UploadedFile,
    UploadedFiles,
    UseGuards,
    UseInterceptors,
    Delete,
    Inject,
    forwardRef,
    Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { VouchersService } from './vouchers.service';
import { VoucherHoldsService } from './voucher-holds.service';
import { CreateVoucherDto } from './dto/create-voucher.dto';
import { UpdateVoucherDto } from './dto/update-voucher.dto';
import { FilterVouchersDto } from './dto/filter-vouchers.dto';
import { FilterPendingReleaseVouchersDto } from './dto/filter-pending-release-vouchers.dto';
import { RecordVoucherDepositDto } from './dto/record-voucher-deposit.dto';
import { ClearDepositDto } from './dto/clear-deposit.dto';
import { ExamDocumentsService } from '../exam-documents/exam-documents.service';
import { ExamAutoReleasePreviewDto } from '../exam-documents/dto/exam-documents.dto';
import { reversalNote } from '../exam-documents/exam-auto-release';
import { WaiveVoucherDto } from './dto/waive-voucher.dto';
import { SplitPartiallyPaidDto } from './dto/split-partially-paid.dto';
import { GenerateVoucherPdfDto } from './dto/generate-voucher-pdf.dto';
import { RegenerateVoucherDto } from './dto/regenerate-voucher.dto';
import { BulkDeleteVouchersDto } from './dto/bulk-delete-vouchers.dto';
import { ReleaseVouchersDto } from './dto/release-vouchers.dto';
import { BatchPreviewDto } from './dto/batch-preview.dto';
import { StartBulkJobDto } from '../bulk-voucher-jobs/dto/start-bulk-job.dto';
import { BulkVoucherJobsService } from '../bulk-voucher-jobs/bulk-voucher-jobs.service';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { JwtParentGuard } from '../../common/guards/jwt-parent.guard';
import { PoliciesGuard } from '../../common/guards/policies.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CheckPolicies } from '../../decorators/check-policies.decorator';
import { RequireAction, RequireAnyAction, RequireAnyTile } from '../../decorators/require-action.decorator';
import { CurrentUser } from '../../decorators/current-user.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { Action } from '../auth/casl/actions';
import { actionsCover } from '../access/tiles.manifest';
import { StaffRole } from '@prisma/client';

/** Who may download (or first-generate) a voucher PDF. */
const PDF_DOWNLOAD_ACTIONS = [
    'finance.vouchers#download',
    'finance.receive_deposit#print',
    'finance.single_voucher#create',
    'finance.vouchers#edit',
] as const;
/** Who may re-render an existing PDF and set its hold / notify options. */
const PDF_REGENERATE_ACTIONS = ['finance.vouchers#regenerate', 'finance.receive_deposit#print'] as const;

function holdsAny(user: IJwtStaffPayload, keys: readonly string[]): boolean {
    if (user.role === StaffRole.SUPER_ADMIN) return true;
    const held = new Set(user.actions ?? []);
    return keys.some((k) => actionsCover(held, k));
}

@Controller('vouchers')
export class VouchersController {
    constructor(
        private readonly vouchersService: VouchersService,
        @Inject(forwardRef(() => BulkVoucherJobsService))
        private readonly bulkJobsService: BulkVoucherJobsService,
        private readonly examDocs: ExamDocumentsService,
        private readonly voucherHolds: VoucherHoldsService,
    ) {}

    @Post()
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @HttpCode(HttpStatus.CREATED)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Create, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.single_voucher#create')
    @UseInterceptors(FileInterceptor('pdf'))
    async create(
        @Body() dto: CreateVoucherDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
        @UploadedFile() pdf?: Express.Multer.File,
    ) {
        await this.vouchersService.assertCanIssueFor(user, dto.student_id);
        // TAFSD-639: warn before issuing to a student with old arrears; the
        // admin confirms with allow_old_arrears (the override).
        if (dto.fee_date && !dto.allow_old_arrears) {
            await this.voucherHolds.assertNoOldArrears(dto.student_id, dto.fee_date);
        }
        if (dto.waive_surcharge && !dto.waived_by) {
            dto.waived_by = req.user?.username || req.user?.id || 'Unknown';
        }
        const changedBy = req.user?.username || req.user?.id || 'system';
        const voucher = await this.vouchersService.create(dto, pdf?.buffer, changedBy);
        return {
            success: true,
            message: 'Voucher created successfully',
            data: voucher,
        };
    }

    /** Compute arrears for a student before a given fee_date. */
    @Get('arrears')
    @RequireAnyTile('finance.single_voucher')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async getArrears(
        @Query('student_id') studentIdStr: string,
        @Query('fee_date') feeDateStr: string,
        @CurrentUser() user: IJwtStaffPayload,
        @Query('waive_surcharge') waiveSurchargeStr?: string,
    ) {
        const studentId = parseInt(studentIdStr, 10);
        const feeDate = new Date(feeDateStr);
        const waiveSurcharge = waiveSurchargeStr === 'true';
        await this.vouchersService.assertStudentVisible(user, studentId);

        const result = await this.vouchersService.computeArrears(studentId, feeDate, waiveSurcharge);
        return {
            success: true,
            message: 'Arrears computed successfully',
            data: result,
        };
    }

    /**
     * Would a voucher for this student and fee_date be PAY IMMEDIATELY, and what
     * are its default due/validity dates for issue_date? Read-only — lets
     * /fee-challan prefill the dates and offer the override (TAFSD-174).
     */
    @Get('pay-immediate-preview')
    // finance.vouchers too: Regenerate on the Vouchers page prefills the same way (TAFSD-550).
    @RequireAnyTile('finance.single_voucher', 'finance.vouchers')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async previewPayImmediate(
        @Query('student_id') studentIdStr: string,
        @Query('fee_date') feeDateStr: string,
        @CurrentUser() user: IJwtStaffPayload,
        @Query('issue_date') issueDateStr?: string,
    ) {
        await this.vouchersService.assertStudentVisible(user, parseInt(studentIdStr, 10));
        return {
            success: true,
            data: await this.vouchersService.previewPayImmediate(parseInt(studentIdStr, 10), feeDateStr, issueDateStr),
        };
    }

    @Get()
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.vouchers#view')
    async findAll(@Query() query: FilterVouchersDto, @CurrentUser() user: IJwtStaffPayload) {
        const vouchers = await this.vouchersService.findAll(
            query.student_id,
            query.campus_id,
            query.status,
            query.class_id,
            query.section_id,
            query.cc,
            query.gr,
            query.id,
            query.date_from,
            query.date_to,
            query.page,
            query.limit,
            query.single_fee_date,
            query.multiple_fee_heads,
            query.class_scope,
            query.student_status,
            query.graduated_from_class_id,
            query.graduated_year_range,
            user,
        );
        return {
            success: true,
            message: 'Vouchers retrieved successfully',
            data: vouchers,
        };
    }

    @Get('by-student/:cc')
    @RequireAnyTile('finance.receive_deposit')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async findByStudent(@Param('cc', ParseIntPipe) cc: number, @CurrentUser() user: IJwtStaffPayload) {
        await this.vouchersService.assertStudentVisible(user, cc);
        const vouchers = await this.vouchersService.findByStudentCC(cc);
        return {
            success: true,
            message: 'Student vouchers retrieved successfully',
            data: vouchers,
        };
    }

    @Get('pending-release')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Manage, 'VoucherRelease') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.pending_release#view')
    async findPendingRelease(@Query() query: FilterPendingReleaseVouchersDto, @CurrentUser() user: IJwtStaffPayload) {
        const data = await this.vouchersService.findPendingRelease({
            campus_id: query.campus_id,
            class_id: query.class_id,
            bulk_voucher_job_id: query.bulk_voucher_job_id,
            cc: query.cc,
            gr: query.gr,
            page: query.page,
            limit: query.limit,
        }, user);
        return {
            success: true,
            message: 'Pending-release vouchers retrieved successfully',
            data,
        };
    }

    @Post('pending-release/release')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Manage, 'VoucherRelease') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.pending_release#release')
    async releaseVouchers(@Body() dto: ReleaseVouchersDto, @Req() req: any, @CurrentUser() user: IJwtStaffPayload) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        const result = await this.vouchersService.releaseVouchers(dto.ids, changedBy, user);
        return {
            success: true,
            message: `${result.released} voucher(s) released to parents`,
            data: result,
        };
    }

    @Post('pending-release/release-job/:jobId')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Manage, 'VoucherRelease') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.pending_release#release')
    async releaseByBulkJob(
        @Param('jobId', ParseIntPipe) jobId: number,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        const result = await this.vouchersService.releaseByBulkJobId(jobId, changedBy, user);
        return {
            success: true,
            message: `${result.released} voucher(s) released to parents`,
            data: result,
        };
    }

    @Get(':id')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.vouchers#view')
    async findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtStaffPayload) {
        const voucher = await this.vouchersService.findOne(id, user);
        return {
            success: true,
            message: 'Voucher retrieved successfully',
            data: voucher,
        };
    }

    /** Generate (or regenerate) the voucher PDF server-side, store it, and return the URL. */
    //
    // Tile actions decide who may call this, not CASL: the old Update Voucher
    // check was only satisfied by legacy role keys, so a granted Print still
    // 403'd. CASL now only asks that the caller can see vouchers or deposits.
    @Post(':id/generate-pdf')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAnyAction(...PDF_DOWNLOAD_ACTIONS)
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'Challan') ||
            ability.can(Action.Manage, 'all'),
    )
    async generatePdf(
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: GenerateVoucherPdfDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        // Download and Regenerate are separate grants. Hold/notify/REVISED only take
        // effect on a regenerate (opts.force), so a downloader cannot set them.
        if (dto.regenerate === true && !holdsAny(user, PDF_REGENERATE_ACTIONS)) {
            throw new ForbiddenException('Missing permission: Regenerate voucher PDF.');
        }
        await this.vouchersService.assertVoucherVisible(user, id);
        const generatedByName = await this.vouchersService.resolveGeneratedByName(req?.user?.id ?? req?.user?.sub);
        const result = await this.vouchersService.generatePdf(
            id,
            dto.show_discount ?? true,
            dto.paid_stamp ?? false,
            generatedByName,
            {
                force: dto.regenerate === true,
                send_notification: dto.send_notification,
                requires_release: dto.requires_release,
                is_revised: dto.is_revised,
                changedBy: String(req?.user?.username || req?.user?.id || generatedByName || 'system'),
                releasedBy: req?.user?.username || req?.user?.id || generatedByName,
            },
        );
        return {
            success: true,
            message: 'Voucher PDF generated successfully',
            data: result,
        };
    }

    /**
     * TAFSD-550 (Rule B): reissue the student's latest voucher with new issuance
     * settings (the /fee-challan settings, from the shared form). The old voucher
     * is superseded (VOID, linked) and comes back if the new one is deleted.
     * Returns the new voucher and its rendered PDF.
     */
    @Post(':id/regenerate')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAction('finance.vouchers#regenerate')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'Challan') ||
            ability.can(Action.Manage, 'all'),
    )
    async regenerate(
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: RegenerateVoucherDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        await this.vouchersService.assertVoucherVisible(user, id);
        const studentId = await this.vouchersService.studentIdOfVoucher(id);
        await this.vouchersService.assertCanIssueFor(user, studentId);
        if (dto.waive_surcharge && !dto.waived_by) {
            dto.waived_by = req.user?.username || req.user?.id || 'Unknown';
        }
        const changedBy = req.user?.username || req.user?.id || 'system';
        const result = await this.vouchersService.regenerateVoucher(id, dto, changedBy);
        return {
            success: true,
            message: `Voucher #${id} regenerated as #${result.voucher.id}`,
            data: result,
        };
    }

    /**
     * SPECIAL ADMIN WORKFLOW — see VouchersService.generateMainColumnReceipt()
     * for full context and the removal checklist. Only valid for a PAID
     * voucher produced by splitPartiallyPaid() whose heads are all old
     * (arrear) heads; everything else 400s with a specific reason.
     */
    @Post(':id/generate-main-column-receipt')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAnyAction('finance.receive_deposit#main_receipt', 'finance.vouchers#edit')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async generateMainColumnReceipt(
        @Param('id', ParseIntPipe) id: number,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        await this.vouchersService.assertVoucherVisible(user, id);
        const changedBy = req.user?.username || req.user?.id || 'system';
        const result = await this.vouchersService.generateMainColumnReceipt(id, changedBy);
        return {
            success: true,
            message: 'Main-column receipt generated successfully.',
            data: result,
        };
    }

    /** TAFSD-421: the voucher's family and credit balance, for the deposit screen. */
    @Get(':id/family-credit')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAnyAction('finance.receive_deposit#view', 'finance.vouchers#view')
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'Challan') ||
            ability.can(Action.Manage, 'all'),
    )
    async getFamilyCreditForVoucher(
        @Param('id', ParseIntPipe) id: number,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        return { success: true, data: await this.vouchersService.getFamilyCreditForVoucher(id, user) };
    }

    /** TAFSD-421: a family's credit balance and ledger, newest first. */
    @Get('family-credit/:familyId')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAnyAction('finance.receive_deposit#view', 'finance.vouchers#view', 'finance.family_credit#view')
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Read, 'Voucher') ||
            ability.can(Action.Manage, 'Challan') ||
            ability.can(Action.Manage, 'all'),
    )
    async getFamilyCreditLedger(
        @Param('familyId', ParseIntPipe) familyId: number,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        return { success: true, data: await this.vouchersService.getFamilyCreditLedger(familyId, user) };
    }

    @Post(':id/deposit')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAction('finance.receive_deposit#record')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async recordDeposit(
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: RecordVoucherDepositDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        // TAFSD-421: both are separate grants that can be revoked on their own.
        if (dto.excess_amount != null && !holdsAny(user, ['finance.receive_deposit#record_excess'])) {
            throw new ForbiddenException('Missing permission: Record excess payments as family credit.');
        }
        if (dto.pay_from_credit === true && !holdsAny(user, ['finance.receive_deposit#pay_from_credit'])) {
            throw new ForbiddenException('Missing permission: Pay a voucher from family credit.');
        }
        const changedBy = req.user?.username || req.user?.id || 'system';
        const { voucher, depositId } = await this.vouchersService.recordDepositWithId(id, dto, changedBy, user);
        // TAFSD-630: the deposit has committed. Issue (and, unless held, release) any
        // exam document it cleared. Never fails the deposit; the sweep retries misses.
        const exam_documents =
            depositId
                ? await this.examDocs.autoReleaseAfterDeposit(depositId, { hold: dto.hold_exam_documents === true })
                : [];
        return {
            success: true,
            message: 'Voucher deposit recorded successfully',
            data: voucher,
            deposit_id: depositId,
            exam_documents,
        };
    }

    /**
     * TAFSD-630: the line under the amount on Receive Deposit. For each exam schedule
     * that auto-releases for this student, what they owe through its fee date now and
     * after the planned payment.
     */
    @Post('exam-documents/auto-release-preview')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAction('finance.receive_deposit#record')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async examAutoReleasePreview(@Body() dto: ExamAutoReleasePreviewDto) {
        return { success: true, data: await this.examDocs.autoReleasePreview(dto) };
    }

    /** TAFSD-630: the PDF of a document held at the counter with "Don't release yet". */
    @Get('exam-documents/held/:documentId/pdf')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAction('finance.receive_deposit#record')
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async heldExamDocumentPdf(@Param('documentId', ParseIntPipe) documentId: number, @Res() res: Response) {
        const { buffer, filename } = await this.examDocs.heldDocumentPdf(documentId);
        res.set({
            'Content-Type': 'application/pdf',
            'Content-Disposition': `inline; filename="${filename}"`,
            'Content-Length': buffer.length,
            'Access-Control-Expose-Headers': 'Content-Disposition',
        });
        res.end(buffer);
    }

    @Post(':id/waive')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAnyAction('finance.receive_deposit#waive', 'finance.student_overrides#waive')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async waiveVoucher(
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: WaiveVoucherDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        const voucher: any = await this.vouchersService.waiveVoucher(id, dto.reason, changedBy, user);
        return {
            success: true,
            message: 'Voucher waived — fee heads written off.',
            data: voucher,
            // The WAIVED-stamped challan, minted on the spot by waiveVoucher()
            // exactly as a PAID receipt is. Null only if rendering failed — the
            // waiver still stands and the next PDF request mints it.
            waived_pdf_url: voucher?.waived_pdf?.pdf_url ?? null,
            waived_pdf_filename: voucher?.waived_pdf?.filename ?? null,
        };
    }

    @Post(':id/unwaive')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAnyAction('finance.receive_deposit#waive', 'finance.student_overrides#waive')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async unwaiveVoucher(
        @Param('id', ParseIntPipe) id: number,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        const voucher = await this.vouchersService.unwaiveVoucher(id, changedBy, user);
        return {
            success: true,
            message: 'Voucher waiver reversed — fee heads restored.',
            data: voucher,
        };
    }

    @Post(':id/clear-deposit')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.payment_history#clear_deposit')
    async clearDeposit(
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: ClearDepositDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        // TAFSD-630: read before the deposit is gone.
        const examNote = reversalNote(await this.examDocs.autoIssuedByDeposit(dto.depositId)) ?? '';
        const { voucher, outcome } = await this.vouchersService.clearDepositWithOutcome(id, dto.depositId, changedBy, user);
        // TAFSD-618: say what really happened. Payment History shows this text.
        const message = {
            SPLIT_UNDONE: `Deposit reversed. The split was undone: the original voucher is unpaid again and both split vouchers were deleted.`,
            VOUCHER_DELETED: `Deposit reversed. Voucher #${id} was deleted and its fee heads are back to Not Issued. Issue a new voucher for them.`,
            RECALCULATED: `Deposit reversed. Voucher #${id} was recalculated from the payments that remain.`,
        }[outcome] + examNote;
        return {
            success: true,
            message,
            data: voucher,
            deleted: voucher === null,
            outcome,
        };
    }

    @Patch(':id')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Update, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.vouchers#edit')
    async update(
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: UpdateVoucherDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        const voucher = await this.vouchersService.update(id, dto, changedBy, user);
        return {
            success: true,
            message: 'Voucher updated successfully',
            data: voucher,
        };
    }

    /**
     * Split a PARTIALLY_PAID voucher into a new PAID voucher + a new UNPAID balance voucher.
     * Per fee head: PARTIALLY_PAID student_fees rows are split into paid + balance rows; PAID/ISSUED
     * rows are re-linked without renaming. The original voucher is VOID; deposit_allocations stay on
     * the original voucher_id (Case A updates student_fee_id to the new paid fee row).
     */
    /**
     * Would splitting this voucher now issue a PAY IMMEDIATELY balance voucher,
     * and with what due/validity date for `issue_date`? Read-only — lets the split
     * modal prefill the dates the split itself will enforce.
     */
    @Get(':id/split-preview')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAction('finance.receive_deposit#split')
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Create, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async previewSplit(
        @Param('id', ParseIntPipe) id: number,
        @CurrentUser() user: IJwtStaffPayload,
        @Query('issue_date') issueDate?: string,
    ) {
        await this.vouchersService.assertVoucherVisible(user, id);
        return {
            success: true,
            data: await this.vouchersService.previewSplitPayImmediate(id, issueDate),
        };
    }

    @Post(':id/split-partially-paid')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @RequireAnyAction('finance.receive_deposit#split', 'finance.vouchers#edit', 'finance.single_voucher#create')
    @HttpCode(HttpStatus.CREATED)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Create, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    async splitPartiallyPaid(
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: SplitPartiallyPaidDto,
        @Req() req: any,
        @CurrentUser() user: IJwtStaffPayload,
    ) {
        await this.vouchersService.assertVoucherVisible(user, id);
        const changedBy = req.user?.username || req.user?.id || 'system';
        const result = await this.vouchersService.splitPartiallyPaid(id, dto, changedBy);
        return {
            success: true,
            message: 'Voucher split into paid and unpaid records successfully.',
            data: result,
        };
    }

    // --- Parent Facing ---

    @Get('parent/student/:cc')
    @UseGuards(JwtParentGuard)
    @HttpCode(HttpStatus.OK)
    async findByStudentForParent(
        @Param('cc', ParseIntPipe) cc: number,
        @Req() req: any,
    ) {
        const familyId = req.user.familyId;
        // Verify family access (usually inside service)
        const vouchers = await this.vouchersService.findByStudentCC(cc, familyId);
        return {
            success: true,
            message: 'Vouchers retrieved successfully',
            data: vouchers,
        };
    }

    /**
     * Lazily mint (first call) or return (every call after) the frozen PAID
     * receipt for one voucher. POST because the first call has a side effect —
     * it renders and uploads a PDF and freezes its filename forever.
     */
    @Post('parent/student/:cc/voucher/:id/paid-pdf')
    @UseGuards(JwtParentGuard)
    @HttpCode(HttpStatus.OK)
    async ensurePaidPdfForParent(
        @Param('cc', ParseIntPipe) cc: number,
        @Param('id', ParseIntPipe) id: number,
        @Req() req: any,
    ) {
        const result = await this.vouchersService.ensurePaidPdfForParent(
            id,
            cc,
            req.user.familyId,
        );
        return {
            success: true,
            message: 'Paid challan ready.',
            data: result,
        };
    }

    @Get('parent/student/:cc/resolve')
    @UseGuards(JwtParentGuard)
    @HttpCode(HttpStatus.OK)
    async resolveVoucherForParentByMonth(
        @Param('cc', ParseIntPipe) cc: number,
        @Query('academic_year') academicYear: string,
        @Query('target_month') targetMonth: string,
        @Req() req: any,
    ) {
        const parsedTargetMonth = Number(targetMonth);
        if (!academicYear || Number.isNaN(parsedTargetMonth)) {
            throw new BadRequestException(
                'academic_year and target_month query parameters are required.',
            );
        }

        if (parsedTargetMonth < 1 || parsedTargetMonth > 12) {
            throw new BadRequestException(
                'target_month must be between 1 and 12.',
            );
        }

        const familyId = req.user.familyId;
        const result = await this.vouchersService.resolveVoucherForParentByMonth(
            cc,
            familyId,
            academicYear,
            parsedTargetMonth,
        );

        return {
            success: true,
            message: 'Voucher resolution completed',
            data: result,
        };
    }

    /**
     * TAFSD-639: the student's voucher month held back for old arrears, if it
     * still is: { hold: null } or the amount still owed, live, and the message.
     */
    @Get('parent/student/:cc/hold')
    @UseGuards(JwtParentGuard)
    @HttpCode(HttpStatus.OK)
    async getHoldForParent(@Param('cc', ParseIntPipe) cc: number, @Req() req: any) {
        const hold = await this.voucherHolds.activeHoldForParent(cc, req.user.familyId);
        return {
            success: true,
            message: hold ? 'Voucher on hold' : 'No voucher on hold',
            data: { hold },
        };
    }

    @Post('batch-preview')
    @RequireAnyTile('finance.vouchers', 'finance.bulk_voucher')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @HttpCode(HttpStatus.OK)
    @CheckPolicies((ability) => ability.can(Action.Read, 'Voucher') || ability.can(Action.Manage, 'all'))
    async batchPreview(@Body() dto: BatchPreviewDto, @CurrentUser() user: IJwtStaffPayload) {
        const data = await this.vouchersService.batchPreview(dto, user);
        return {
            success: true,
            message: 'Batch preview generated successfully',
            data,
        };
    }

    @Post('batch-export')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies((ability) => ability.can(Action.Read, 'Voucher') || ability.can(Action.Manage, 'all'))
    @RequireAnyAction('finance.vouchers#download', 'finance.bulk_voucher#view')
    async batchExport(@Body() dto: { ids: number[] }, @Res() res: Response, @Req() req: any, @CurrentUser() user: IJwtStaffPayload) {
        req.setTimeout?.(300_000);
        res.setTimeout?.(300_000);
        req.socket?.setTimeout?.(300_000);
        const ids = await this.vouchersService.filterVisibleVoucherIds(user, dto.ids ?? []);
        const generatedByName = await this.vouchersService.resolveGeneratedByName(req?.user?.id ?? req?.user?.sub);
        res.set({
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename=vouchers_batch.zip',
        });
        await this.vouchersService.batchExport(ids, generatedByName, res);
    }

    @Post('batch-merge')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies((ability) => ability.can(Action.Read, 'Voucher') || ability.can(Action.Manage, 'all'))
    @RequireAnyAction('finance.vouchers#download', 'finance.bulk_voucher#view')
    async batchMerge(@Body() dto: { ids: number[] }, @Res() res: Response, @Req() req: any, @CurrentUser() user: IJwtStaffPayload) {
        req.setTimeout?.(300_000);
        res.setTimeout?.(300_000);
        req.socket?.setTimeout?.(300_000);
        const ids = await this.vouchersService.filterVisibleVoucherIds(user, dto.ids ?? []);
        const generatedByName = await this.vouchersService.resolveGeneratedByName(req?.user?.id ?? req?.user?.sub);
        const buffer = await this.vouchersService.batchMerge(ids, generatedByName);
        res.set({
            'Content-Type': 'application/pdf',
            'Content-Disposition': 'attachment; filename=vouchers_merged.pdf',
            'Content-Length': buffer.length,
        });
        res.send(buffer);
    }

    @Post('batch-issue')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @HttpCode(HttpStatus.ACCEPTED)
    @CheckPolicies((ability) => ability.can(Action.Create, 'Voucher') || ability.can(Action.Manage, 'all'))
    @RequireAnyAction('finance.bulk_voucher#start', 'finance.vouchers#edit')
    async batchIssue(@Body() dto: StartBulkJobDto, @Req() req: any, @CurrentUser() user: IJwtStaffPayload) {
        const createdBy: string = req?.user?.username ?? req?.user?.sub ?? 'system';
        const result = await this.bulkJobsService.startJob(
            dto,
            createdBy,
            req?.user?.fullName,
            user,
        );
        return {
            success: true,
            message: 'Batch generation job started',
            data: result,
        };
    }

    @Delete('bulk')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies((ability) => ability.can(Action.Delete, 'Voucher') || ability.can(Action.Manage, 'all'))
    @RequireAction('finance.vouchers#delete')
    async bulkRemove(@Body() dto: BulkDeleteVouchersDto, @Req() req: any, @CurrentUser() user: IJwtStaffPayload) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        const results = await this.vouchersService.bulkRemove(dto.ids, dto.force ?? false, changedBy, user);
        return {
            success: true,
            message: `${results.deleted} deleted, ${results.skipped} skipped.`,
            data: results,
        };
    }

    @Delete(':id')
    @UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
    @CheckPolicies(
        (ability) =>
            ability.can(Action.Delete, 'Voucher') ||
            ability.can(Action.Manage, 'all'),
    )
    @RequireAction('finance.vouchers#delete')
    async remove(@Param('id', ParseIntPipe) id: number, @Req() req: any, @CurrentUser() user: IJwtStaffPayload) {
        const changedBy = req.user?.username || req.user?.id || 'system';
        const result = await this.vouchersService.remove(id, changedBy, user);
        return {
            success: true,
            message: 'Voucher deleted and fee heads reset successfully.',
            data: result,
        };
    }
}
