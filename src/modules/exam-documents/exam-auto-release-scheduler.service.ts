import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ExamDocumentsService } from './exam-documents.service';

/**
 * TAFSD-630: every 15 minutes, check again every student with a counter, family-credit or bank
 * deposit in the last two hours. Catches what the after-deposit attempt missed:
 * a restart, a PDF or push error, a race. Repeats are harmless: a student holding
 * a document is never issued another.
 */
@Injectable()
export class ExamAutoReleaseSchedulerService {
    private readonly logger = new Logger(ExamAutoReleaseSchedulerService.name);
    private running = false;

    constructor(private readonly service: ExamDocumentsService) {}

    @Cron('*/15 * * * *', { timeZone: 'Asia/Karachi' })
    async sweep() {
        if (this.running) return;
        this.running = true;
        try {
            const issued = await this.service.autoReleaseSweep();
            if (issued) this.logger.log(`Auto-release sweep issued ${issued} document(s)`);
        } catch (error) {
            this.logger.error(`Auto-release sweep failed: ${(error as Error).message}`, (error as Error).stack);
        } finally {
            this.running = false;
        }
    }
}
