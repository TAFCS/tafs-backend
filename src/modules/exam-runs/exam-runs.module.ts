import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { ExamRunsController } from './exam-runs.controller';
import { ExamRunsService } from './exam-runs.service';

/** TAFSD-762: exam runs on subject trees — ticks, marks and paper dates per class. */
@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [ExamRunsController],
  providers: [ExamRunsService],
  exports: [ExamRunsService],
})
export class ExamRunsModule {}
