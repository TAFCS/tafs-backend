import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DefaulterHistoryService } from './defaulter-history.service';

/**
 * TAFSD-675: saves the day's Defaulters list at 23:30 Pakistan time, so the
 * report can later be shown "as of" that day. Runs before the midnight backup
 * (00:00 PKT) and before the midnight voucher status update, so the list is
 * the day as staff left it. Idempotent: a re-run replaces the day.
 */
@Injectable()
export class DefaulterSnapshotsSchedulerService {
  private readonly logger = new Logger(DefaulterSnapshotsSchedulerService.name);

  constructor(private readonly history: DefaulterHistoryService) {}

  @Cron('30 23 * * *', { timeZone: 'Asia/Karachi' })
  async captureNightly() {
    try {
      const count = await this.history.captureToday('nightly');
      if (count != null) this.logger.log(`[Defaulter snapshots] Saved ${count} defaulter(s) for ${this.history.todayPkt()}`);
    } catch (err) {
      this.logger.error(`[Defaulter snapshots] Nightly capture failed: ${(err as Error).message}`);
    }
  }
}
