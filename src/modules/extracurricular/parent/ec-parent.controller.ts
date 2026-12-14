import { Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtParentGuard } from '../../../common/guards/jwt-parent.guard';
import { AllowWhileViewingAsParent } from '../../../common/auth/parent-impersonation';
import { CurrentUser } from '../../../decorators/current-user.decorator';
import { createApiResponse } from '../../../utils/serializer.util';
import type { IJwtParentPayload } from '../../auth/interfaces/jwt-payload.interface';
import { EcParentService } from './ec-parent.service';

/**
 * TAFSD-612: extracurricular vouchers in the parent app (TAFS Connect). Parent
 * logins only; every route checks the student is in the caller's family. Its own
 * prefix, so nothing here can collide with the staff `ec-vouchers/:id` routes.
 */
@ApiTags('Extracurricular (parent app)')
@ApiBearerAuth()
@Controller('extracurricular/parent')
@UseGuards(JwtParentGuard)
export class EcParentController {
    constructor(private readonly service: EcParentService) {}

    @Get('student/:cc/vouchers')
    @ApiOperation({ summary: "A child's extracurricular vouchers, newest first, with open and lapsed balances" })
    async vouchers(@Param('cc', ParseIntPipe) cc: number, @CurrentUser() user: IJwtParentPayload) {
        return createApiResponse(await this.service.vouchers(cc, user.familyId), HttpStatus.OK, 'Extracurricular vouchers');
    }

    /** POST: the first call may render and upload the PDF (and freezes the paid receipt). */
    @Post('student/:cc/vouchers/:id/pdf')
    @AllowWhileViewingAsParent()
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'The challan PDF to open, or the paid receipt once paid' })
    async pdf(@Param('cc', ParseIntPipe) cc: number, @Param('id', ParseIntPipe) id: number, @CurrentUser() user: IJwtParentPayload) {
        return createApiResponse(await this.service.pdfFor(cc, id, user.familyId), HttpStatus.OK, 'Challan ready');
    }
}
