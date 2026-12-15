import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { TimetablesModule } from '../timetables/timetables.module';
import { SubjectTreesController } from './subject-trees.controller';
import { SubjectTreesService } from './subject-trees.service';

/** TAFSD-736: subjects base layer — catalogue, class subject trees, student electives. */
@Module({
  imports: [PrismaModule, AuthModule, TimetablesModule],
  controllers: [SubjectTreesController],
  providers: [SubjectTreesService],
  exports: [SubjectTreesService],
})
export class SubjectTreesModule {}
