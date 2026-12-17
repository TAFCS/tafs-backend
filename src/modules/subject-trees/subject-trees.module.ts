import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { TimetablesModule } from '../timetables/timetables.module';
import { SubjectTreesController } from './subject-trees.controller';
import { SubjectTreesService } from './subject-trees.service';
import { StudentSubjectsService } from './student-subjects.service';

/** TAFSD-736: subjects base layer — catalogue, class subject trees, student electives. */
@Module({
  imports: [PrismaModule, AuthModule, TimetablesModule],
  controllers: [SubjectTreesController],
  providers: [SubjectTreesService, StudentSubjectsService],
  // StudentSubjectsService.studentsTaking: who takes a subject, for marks entry and the SOR (TAFSD-778).
  exports: [SubjectTreesService, StudentSubjectsService],
})
export class SubjectTreesModule {}
