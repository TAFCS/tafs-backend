import { Body, Controller, Get, Param, ParseIntPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import { HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { RequireAction } from '../../decorators/require-action.decorator';
import { createApiResponse } from '../../utils/serializer.util';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { ExamDocumentListQueryDto, ExamPrintJobCreateDto } from './dto/exam-print-jobs.dto';
import { ExamPrintJobsService } from './exam-print-jobs.service';

/**
 * TAFSD-661: the Issued documents page of the Exam Documents tile (student.exam_documents).
 * Listing needs `view`; printing is a reprint, so it needs `issue` ("Issue and reprint documents").
 */
@ApiTags('Exam Documents')
@Controller('exam-documents')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class ExamPrintJobsController {
    constructor(private readonly service: ExamPrintJobsService) {}

    @Get('documents')
    @ApiOperation({ summary: 'Issued admit cards and statements of entry across schedules, filtered, newest first' })
    @RequireAction('student.exam_documents#view')
    async list(@Query() query: ExamDocumentListQueryDto, @CurrentUser() user: IJwtStaffPayload) {
        return createApiResponse(await this.service.list(query, user), HttpStatus.OK, 'Issued documents');
    }

    @Get('documents/filter-options')
    @ApiOperation({ summary: 'The campuses, schedules, classes and sections your issued documents fall in' })
    @RequireAction('student.exam_documents#view')
    async filterOptions(@CurrentUser() user: IJwtStaffPayload) {
        return createApiResponse(await this.service.filterOptions(user), HttpStatus.OK, 'Filter options');
    }

    @Post('documents/:docId/print')
    @ApiOperation({ summary: 'Print one document now. Counts as a print' })
    @RequireAction('student.exam_documents#issue')
    async printOne(@Param('docId', ParseIntPipe) docId: number, @CurrentUser() user: IJwtStaffPayload, @Res() res: Response) {
        const { buffer, filename } = await this.service.printOne(docId, user);
        this.sendPdf(res, buffer, filename);
    }

    @Post('print-jobs')
    @ApiOperation({ summary: 'Start a print job: the ticked documents, or all matching the filters, merged into one PDF' })
    @RequireAction('student.exam_documents#issue')
    async createJob(@Body() dto: ExamPrintJobCreateDto, @CurrentUser() user: IJwtStaffPayload) {
        const job = await this.service.createJob(dto, user);
        return createApiResponse(job, HttpStatus.CREATED, job.status === 'RUNNING' ? 'Print job started' : 'Nothing to print');
    }

    @Get('print-jobs')
    @ApiOperation({ summary: 'Recent print jobs: your own, or everyone\'s with unrestricted access' })
    @RequireAction('student.exam_documents#issue')
    async listJobs(@CurrentUser() user: IJwtStaffPayload) {
        return createApiResponse(await this.service.listJobs(user), HttpStatus.OK, 'Print jobs');
    }

    @Get('print-jobs/:jobId')
    @ApiOperation({ summary: 'A print job: progress, and its report once done' })
    @RequireAction('student.exam_documents#issue')
    async getJob(@Param('jobId', ParseIntPipe) jobId: number, @CurrentUser() user: IJwtStaffPayload) {
        return createApiResponse(await this.service.getJob(jobId, user), HttpStatus.OK, 'Print job');
    }

    @Get('print-jobs/:jobId/pdf')
    @ApiOperation({ summary: "The print job's merged PDF, or its zip of one PDF per student" })
    @RequireAction('student.exam_documents#issue')
    async jobPdf(@Param('jobId', ParseIntPipe) jobId: number, @CurrentUser() user: IJwtStaffPayload, @Res() res: Response) {
        const { buffer, filename, contentType } = await this.service.jobPdf(jobId, user);
        this.sendPdf(res, buffer, filename, contentType);
    }

    private sendPdf(res: Response, buffer: Buffer, filename: string, contentType = 'application/pdf') {
        res.set({
            'Content-Type': contentType,
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Content-Length': buffer.length,
            'Access-Control-Expose-Headers': 'Content-Disposition',
        });
        res.send(buffer);
    }
}
