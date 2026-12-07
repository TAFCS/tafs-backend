import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt } from 'class-validator';

export class SetEcUblOrderDto {
    @ApiProperty({ type: [Number], description: "Every open EC voucher of the student, in the order UBL should be shown them (first is shown first)" })
    @IsArray()
    @ArrayMaxSize(200)
    @Type(() => Number)
    @IsInt({ each: true })
    voucher_ids: number[];
}
