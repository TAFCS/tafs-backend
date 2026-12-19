import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { AdmissionTestsController } from './admission-tests.controller';
import { AdmissionTestSettingsService } from './admission-test-settings.service';

/** TAFSD-733: admission tests. Step 1 (TAFSD-749): test setup per class, campus rules. */
@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [AdmissionTestsController],
  providers: [AdmissionTestSettingsService],
  exports: [AdmissionTestSettingsService],
})
export class AdmissionTestsModule {}
