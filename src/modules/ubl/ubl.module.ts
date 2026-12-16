import { ExamDocumentsModule } from '../exam-documents/exam-documents.module';
import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { VouchersModule } from '../vouchers/vouchers.module';
import { ExtracurricularModule } from '../extracurricular/extracurricular.module';
import { UblController } from './ubl.controller';
import { UblReconciliationController } from './ubl-reconciliation.controller';
import { UblReconciliationService } from './ubl-reconciliation.service';
import { UblService } from './ubl.service';
import { UblAccessMiddleware } from './ubl-access.middleware';
import { UblApiLogMiddleware } from './ubl-api-log.middleware';

@Module({
  imports: [VouchersModule, AuthModule, ExamDocumentsModule, ExtracurricularModule],
  controllers: [UblController, UblReconciliationController],
  providers: [UblService, UblReconciliationService],
  exports: [UblService],
})
export class UblModule implements NestModule {
  /**
   * UBL's bank-facing routes only (not the staff reconciliation reports):
   * TAFSD-771 logs every request first, so the requests TAFSD-548's IP
   * allow-list and rate limit refuse are logged too.
   */
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(UblApiLogMiddleware, UblAccessMiddleware)
      .forRoutes(
        { path: 'ubl/bill-inquiry', method: RequestMethod.GET },
        { path: 'ubl/bill-payment', method: RequestMethod.POST },
      );
  }
}
