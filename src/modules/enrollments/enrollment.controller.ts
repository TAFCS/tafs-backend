import { Controller, Get, Post, Patch, Body, Param, ParseIntPipe, HttpStatus, Query, UseGuards, Res } from '@nestjs/common';
import type { Response } from 'express';
import { EnrollmentService } from './enrollment.service';
import { EnrollStudentDto } from './dto/enroll-student.dto';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { createApiResponse } from '../../utils/serializer.util';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { RequireAction, RequireAnyAction } from '../../decorators/require-action.decorator';
import { CurrentUser } from '../../decorators/current-user.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { RenderLeavingCertificateDto } from './dto/render-leaving-certificate.dto';

@ApiTags('enrollments')
@ApiBearerAuth()
// Route-shaped. `candidates` and `suggestions` are read only by the Enrollments
// page (`view`); `enroll` and `pursuit-status` are its writes. The certificate,
// admission-order and houses routes are ALSO used by Student Directory tabs and
// the Register page, so they carry no tile action -- pinning them here would
// lock those users out -- but every cc-addressed route is scoped (404).
@Controller('enrollments')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class EnrollmentController {
  constructor(private readonly enrollmentService: EnrollmentService) {}

  @Get('candidates')
  @RequireAction('student.enrollments#view')
  @ApiOperation({ summary: 'Get list of students with SOFT_ADMISSION status' })
  async getCandidates(@CurrentUser() user: IJwtStaffPayload) {
    const candidates = await this.enrollmentService.getCandidates(user);
    return createApiResponse(
      candidates,
      HttpStatus.OK,
      'Enrollment candidates retrieved successfully'
    );
  }

  @Get('houses')
  @ApiOperation({ summary: 'Get list of all houses' })
  async getHouses() {
    const houses = await this.enrollmentService.getAllHouses();
    return createApiResponse(
      houses,
      HttpStatus.OK,
      'Houses retrieved successfully'
    );
  }

  @Get(':cc/suggestions')
  @RequireAction('student.enrollments#view')
  @ApiOperation({ summary: 'Get suggested GR number and balanced House for a student' })
  async getSuggestions(
    @Param('cc', ParseIntPipe) cc: number,
    @Query('section_id') sectionId?: number,
    @Query('class_id') classId?: number,
    @CurrentUser() user?: IJwtStaffPayload,
  ) {
    const suggestions = await this.enrollmentService.getSuggestions(
      cc,
      sectionId ? Number(sectionId) : undefined,
      classId ? Number(classId) : undefined,
      user,
    );
    return createApiResponse(
      suggestions,
      HttpStatus.OK,
      'Enrollment suggestions retrieved successfully'
    );
  }

  @Post(':cc/enroll')
  @RequireAction('student.enrollments#enroll')
  @ApiOperation({ summary: 'Formally enroll a student with final GR and House' })
  async enroll(
    @Param('cc', ParseIntPipe) cc: number,
    @Body() dto: EnrollStudentDto,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const student = await this.enrollmentService.enroll(cc, dto, user.username, user);
    return createApiResponse(
      student,
      HttpStatus.OK,
      'Student enrolled successfully'
    );
  }

  @Patch(':cc/pursuit-status')
  @RequireAction('student.enrollments#pursuit_status')
  @ApiOperation({ summary: 'Update whether a candidate is not pursuing admission' })
  async updatePursuitStatus(
    @Param('cc', ParseIntPipe) cc: number,
    @Body('not_pursuing') notPursuing: boolean,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const student = await this.enrollmentService.updatePursuitStatus(cc, notPursuing, user.username, user);
    return createApiResponse(
      student,
      HttpStatus.OK,
      'Student pursuit status updated successfully'
    );
  }

  // Certificates and orders were scope-checked but open to any staff member
  // (TAFSD-365). Each is now tied to the pages that print it: the Student
  // Directory's certificates tab, Enrollments and Registration (admission
  // order), and Transfers (transfer order, which only logs here).
  @Get(':cc/admission-order')
  @RequireAnyAction('student.directory#certificates.view', 'student.enrollments#view', 'student.registration#view')
  @ApiOperation({ summary: 'Get student data for admission order PDF' })
  async getAdmissionOrder(
    @Param('cc', ParseIntPipe) cc: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.enrollmentService.getAdmissionOrderData(cc, user);
    return createApiResponse(
      data,
      HttpStatus.OK,
      'Admission order data retrieved successfully'
    );
  }

  @Get(':cc/leaving-certificate')
  @RequireAction('student.directory#certificates.view')
  @ApiOperation({ summary: 'Get student data for leaving certificate (SLC) PDF' })
  async getLeavingCertificate(
    @Param('cc', ParseIntPipe) cc: number,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.enrollmentService.getLeavingCertificateData(cc, user?.username || 'STAFF', user);
    return createApiResponse(
      data,
      HttpStatus.OK,
      'Leaving certificate data retrieved successfully'
    );
  }

  /**
   * Returns the leaving certificate already stamped onto the school's
   * pre-printed blank for the student's campus / class, as PDF bytes. The body
   * carries whatever the operator has on the form, so edits made there are what
   * print. `tafsal-pdf` is the route's old name, kept so a webapp still on the
   * previous build keeps working through a deploy.
   */
  @Post([':cc/leaving-certificate/pdf', ':cc/leaving-certificate/tafsal-pdf'])
  @RequireAction('student.directory#certificates.view')
  @ApiOperation({ summary: 'Render the leaving certificate onto its pre-printed blank' })
  async getLeavingCertificatePdf(
    @Param('cc', ParseIntPipe) cc: number,
    @Body() body: RenderLeavingCertificateDto,
    @Res() res: Response,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const { pdf, prefix } = await this.enrollmentService.renderLeavingCertificate(cc, body ?? {}, user);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${prefix}_Leaving_Certificate_${cc}.pdf"`,
    );
    res.end(Buffer.from(pdf));
  }

  @Post(':cc/log-certificate-generation')
  @RequireAnyAction('student.directory#certificates.view', 'student.enrollments#view', 'student.registration#view', 'student.transfers#print')
  @ApiOperation({ summary: 'Log certificate issuance/download event' })
  async logCertificateGeneration(
    @Param('cc', ParseIntPipe) cc: number,
    @Body() body: { document_type: string; ref_number?: string; note?: string },
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    const data = await this.enrollmentService.logCertificateGeneration(
      cc,
      body.document_type,
      body.ref_number,
      body.note,
      user?.username || 'STAFF',
      user,
    );
    return createApiResponse(
      data,
      HttpStatus.OK,
      'Certificate generation logged successfully',
    );
  }

  @Get(':cc/certificate-history')
  @RequireAction('student.directory#certificates.view')
  @ApiOperation({ summary: 'Get history of generated certificates and documents' })
  async getCertificateHistory(@Param('cc', ParseIntPipe) cc: number, @CurrentUser() user: IJwtStaffPayload) {
    const data = await this.enrollmentService.getCertificateHistory(cc, user);
    return createApiResponse(
      data,
      HttpStatus.OK,
      'Certificate history retrieved successfully',
    );
  }
}
