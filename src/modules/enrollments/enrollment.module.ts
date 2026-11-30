import { Module } from '@nestjs/common';
import { EnrollmentService } from './enrollment.service';
import { EnrollmentController } from './enrollment.controller';
import { PrismaModule } from '../../../prisma/prisma.module';
import { StudentAllocationModule } from '../student-allocation/student-allocation.module';
import { ProgressionHistoryModule } from '../students/progression-history.module';
import { StorageModule } from '../../common/storage/storage.module';

@Module({
  imports: [PrismaModule, StudentAllocationModule, ProgressionHistoryModule, StorageModule],
  controllers: [EnrollmentController],
  providers: [EnrollmentService],
  exports: [EnrollmentService],
})
export class EnrollmentModule {}
