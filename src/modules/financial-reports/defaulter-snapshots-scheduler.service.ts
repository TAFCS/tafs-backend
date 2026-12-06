import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DefaulterHistoryService } from './defaulter-history.service';

/**
 * TAFSD-675: saves the Defaulters list at 23:30 Pakistan time, stamped with
 * the exact time, so the report can later be shown "as of" that moment. Runs before the midnight backup
 * (00:00 PKT) and before the midnight voucher status update, so the list is
 * the day as staff left it. Idempotent per taken_at.
 */
@Injectable()
export class DefaulterSnapshotsSchedulerService {
  private readonly logger = new Logger(DefaulterSnapshotsSchedulerService.name);

  constructor(private readonly history: DefaulterHistoryService) {}

  @Cron('30 23 * * *', { timeZone: 'Asia/Karachi' })
  async captureNightly() {
    try {
      const saved = await this.history.captureNow('nightly');
      if (saved) this.logger.log(`[Defaulter snapshots] Saved ${saved.rowCount} defaulter(s) as run ${saved.runId}`);
    } catch (err) {
      this.logger.error(`[Defaulter snapshots] Nightly capture failed: ${(err as Error).message}`);
    }
  }
}
