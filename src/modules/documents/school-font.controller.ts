import { Controller, Get, NotFoundException, UseGuards } from '@nestjs/common';
import * as fs from 'fs';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { createApiResponse } from '../../utils/serializer.util';
import { SCHOOL_FONT_AVAILABLE, SCHOOL_FONT_FAMILY, SCHOOL_FONT_FILE } from './school-font';

/**
 * TAFSD-623: the webapp draws the admission order and the student profile in the
 * browser, and their school name prints in the school font too. The font is
 * commercial, so it is not put in the webapp's public folder for anyone to
 * download: signed-in staff fetch it here and the browser registers it with
 * react-pdf before drawing.
 */
@Controller('documents')
@UseGuards(JwtStaffGuard)
export class SchoolFontController {
    private cached: string | null = null;

    @Get('school-font')
    schoolFont() {
        if (!SCHOOL_FONT_AVAILABLE) throw new NotFoundException('The school font is not installed on the server.');
        this.cached ??= fs.readFileSync(SCHOOL_FONT_FILE).toString('base64');
        return createApiResponse({ family: SCHOOL_FONT_FAMILY, format: 'truetype', base64: this.cached }, 200, 'School font');
    }
}
