import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { FcmModule } from '../../common/fcm/fcm.module';
import { StorageModule } from '../../common/storage/storage.module';
import { AuthModule } from '../auth/auth.module';
import { ExamDocumentNotificationsController, ExamDocumentsController } from './exam-documents.controller';
import { ExamDocumentsService } from './exam-documents.service';
import { ExamAutoReleaseSchedulerService } from './exam-auto-release-scheduler.service';
import { ExamPrintJobsController } from './exam-print-jobs.controller';
import { ExamPrintJobsService } from './exam-print-jobs.service';

/** TAFSD-510: exam schedules, admit cards and statements of entry gated by dues. */
@Module({
    imports: [PrismaModule, AuthModule, StorageModule, FcmModule],
    controllers: [ExamDocumentsController, ExamDocumentNotificationsController, ExamPrintJobsController],
    providers: [ExamDocumentsService, ExamAutoReleaseSchedulerService, ExamPrintJobsService],
    exports: [ExamDocumentsService],
})
export class ExamDocumentsModule {}
