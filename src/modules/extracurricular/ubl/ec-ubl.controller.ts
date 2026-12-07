import { Body, Controller, Get, HttpStatus, Param, ParseIntPipe, Put, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtStaffGuard } from '../../../common/guards/jwt-staff.guard';
import { CurrentUser } from '../../../decorators/current-user.decorator';
import { createApiResponse } from '../../../utils/serializer.util';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { SetEcUblOrderDto } from './dto/ec-ubl.dto';
import { EcUblService } from './ec-ubl.service';

/**
 * TAFSD-697: EC Fees → EC UBL Payment Order (tile extracurricular.ubl_order).
 * SUPER_ADMIN only, enforced in the service by role. There is deliberately no
 * @RequireAction here: the tile is superAdminOnly and has no actions to grant.
 */
@ApiTags('Extracurricular Fees')
@Controller('ec-ubl-order')
@UseGuards(JwtStaffGuard)
export class EcUblController {
    constructor(private readonly service: EcUblService) {}

    @Get(':cc')
    @ApiOperation({ summary: "A student's open EC vouchers in the order UBL is shown them" })
    async order(@CurrentUser() user: IJwtStaffPayload, @Param('cc', ParseIntPipe) cc: number) {
        return createApiResponse(await this.service.order(user, cc), HttpStatus.OK, 'UBL order retrieved');
    }

    @Put(':cc')
    @ApiOperation({ summary: "Set the order UBL is shown a student's open EC vouchers in" })
    async setOrder(@CurrentUser() user: IJwtStaffPayload, @Param('cc', ParseIntPipe) cc: number, @Body() dto: SetEcUblOrderDto) {
        return createApiResponse(await this.service.setOrder(user, cc, dto.voucher_ids), HttpStatus.OK, 'UBL order saved');
    }
}
