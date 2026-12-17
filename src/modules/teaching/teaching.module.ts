import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { EmployeeProgressionService } from '../hr/employees/employee-progression.service';
import { TeacherSubjectsController } from './teacher-subjects.controller';
import { TeacherSubjectsService } from './teacher-subjects.service';
import { TeachingResolver } from './teaching-resolver';

/**
 * TAFSD-777: "who teaches" (employee class/section subjects + teaching groups).
 * Import it where the resolver is needed (marks entry, TAFSD-779).
 * TAFSD-782: the Teacher subjects screen's endpoints (`/teacher-subjects`).
 */
@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [TeacherSubjectsController],
  // EmployeeProgressionService is stateless; HrModule provides its own copy.
  providers: [
    TeachingResolver,
    TeacherSubjectsService,
    EmployeeProgressionService,
  ],
  exports: [TeachingResolver],
})
export class TeachingModule {}
