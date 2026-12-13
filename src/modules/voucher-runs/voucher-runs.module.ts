import { Injectable, Logger, Module } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { BulkVoucherJobsModule } from '../bulk-voucher-jobs/bulk-voucher-jobs.module';
import { NoticeBoardModule } from '../notice-board/notice-board.module';
import { VouchersModule } from '../vouchers/vouchers.module';
import { VoucherRunsController } from './voucher-runs.controller';
import { VoucherRunsService } from './voucher-runs.service';

/** TAFSD-729: every 15 minutes, issue held students whose dues reached zero. */
@Injectable()
export class VoucherRunsSchedulerService {
    private readonly logger = new Logger(VoucherRunsSchedulerService.name);
    private running = false;

    constructor(private readonly runs: VoucherRunsService) {}

    @Cron('*/15 * * * *', { timeZone: 'Asia/Karachi' })
    async sweep() {
        if (this.running) return;
        this.running = true;
        try {
            await this.runs.sweep();
        } catch (err) {
            this.logger.error(`Voucher Run sweep failed: ${(err as Error).message}`);
        } finally {
            this.running = false;
        }
    }
}

@Module({
    imports: [PrismaModule, AuthModule, VouchersModule, BulkVoucherJobsModule, NoticeBoardModule],
    providers: [VoucherRunsService, VoucherRunsSchedulerService],
    controllers: [VoucherRunsController],
    exports: [VoucherRunsService],
})
export class VoucherRunsModule {}
