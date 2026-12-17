import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { TeachingResolver } from './teaching-resolver';

/**
 * TAFSD-777: "who teaches" (employee class/section subjects + teaching groups).
 * Import it where the resolver is needed (marks entry, TAFSD-779).
 */
@Module({
  imports: [PrismaModule],
  providers: [TeachingResolver],
  exports: [TeachingResolver],
})
export class TeachingModule {}
