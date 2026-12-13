import { EmployeeTimingsService } from './employees/employee-timings.service';
import { EmployeePayService } from './employees/employee-pay.service';
import { Module } from '@nestjs/common';
import { EmployeesController } from './employees/employees.controller';
import { EmployeesSelfController } from './employees/employees-self.controller';
import { EmployeesService } from './employees/employees.service';
import { EmployeeProgressionService } from './employees/employee-progression.service';
import { DepartmentsController } from './departments/departments.controller';
import { DepartmentsService } from './departments/departments.service';
import { SegmentsController } from './segments/segments.controller';
import { SegmentsService } from './segments/segments.service';
import { PoliciesController } from './policies/policies.controller';
import { PoliciesService } from './policies/policies.service';
import { PayrollRulesController } from './payroll-rules/payroll-rules.controller';
import { PayrollRulesService } from './payroll-rules/payroll-rules.service';
import { SecurityDepositsController } from './security-deposits/security-deposits.controller';
import { SecurityDepositsListController } from './security-deposits/security-deposits-list.controller';
import { SecurityDepositsService } from './security-deposits/security-deposits.service';
import { EmployeeLoansController } from './employee-loans/employee-loans.controller';
import { EmployeeLoansListController } from './employee-loans/employee-loans-list.controller';
import { EmployeeLoansService } from './employee-loans/employee-loans.service';
import { CalendarController } from './calendar/calendar.controller';
import { CalendarService } from './calendar/calendar.service';
import { CalendarDayResolverService } from './calendar/calendar-day-resolver.service';
import { HolidayAttendanceSyncService } from './calendar/holiday-attendance-sync.service';
import { HolidayAttendanceSchedulerService } from './calendar/holiday-attendance-scheduler.service';
import { ClassAttendanceModesController } from './class-attendance-modes/class-attendance-modes.controller';
import { ClassAttendanceModesService } from './class-attendance-modes/class-attendance-modes.service';
import { AuthModule } from '../auth/auth.module';
import { FcmModule } from '../../common/fcm/fcm.module';
import { CalendarNotificationService } from './calendar/calendar-notification.service';
import { StaffCalendarNotificationService } from './calendar/staff-calendar-notification.service';
import { CalendarNotificationsController } from './calendar/calendar-notifications.controller';
import { PayrollController } from './payroll/payroll.controller';
import { PayrollSelfController } from './payroll/payroll-self.controller';
import { PayrollMatrixController } from './payroll/payroll-matrix.controller';
import { PayrollService } from './payroll/payroll.service';
import { PayrollAdjustmentsService } from './payroll/payroll-adjustments.service';
import { PayslipPdfService } from './payroll/payslip-pdf/payslip-pdf.service';
import { EmployeeProfileResolverService } from './employee-profile-resolver.service';
import { LeavesModule } from './leaves/leaves.module';
import { SaturdaySchedulesModule } from './saturday-schedules/saturday-schedules.module';
import { ShiftOverridesModule } from './shift-overrides/shift-overrides.module';
import { TimetablesModule } from '../timetables/timetables.module';
import { StorageModule } from '../../common/storage/storage.module';
import { EmployeeNoticeBoardModule } from '../employee-notice-board/employee-notice-board.module';
import { AccessModule } from '../access/access.module';
import { SalaryIncrementsController } from './salary-increments/salary-increments.controller';
import { SalaryIncrementsService } from './salary-increments/salary-increments.service';
import { ReportingHierarchyController } from './reporting-hierarchy/reporting-hierarchy.controller';
import { ReportingHierarchyService } from './reporting-hierarchy/reporting-hierarchy.service';

@Module({
  imports: [
    AuthModule,
    FcmModule,
    LeavesModule,
    SaturdaySchedulesModule,
    ShiftOverridesModule,
    TimetablesModule,
    StorageModule,
    EmployeeNoticeBoardModule,
    AccessModule,
  ],
  controllers: [
    EmployeesSelfController,
    EmployeesController,
    DepartmentsController,
    SegmentsController,
    PoliciesController,
    CalendarController,
    ClassAttendanceModesController,
    CalendarNotificationsController,
    PayrollController,
    PayrollSelfController,
    PayrollMatrixController,
    PayrollRulesController,
    SecurityDepositsListController,
    SecurityDepositsController,
    EmployeeLoansListController,
    EmployeeLoansController,
    SalaryIncrementsController,
    ReportingHierarchyController,
  ],
  providers: [
    EmployeesService,
    EmployeeProgressionService,
    EmployeeTimingsService,
    EmployeePayService,
    DepartmentsService,
    SegmentsService,
    PoliciesService,
    PayrollRulesService,
    SecurityDepositsService,
    EmployeeLoansService,
    CalendarService,
    CalendarDayResolverService,
    HolidayAttendanceSyncService,
    HolidayAttendanceSchedulerService,
    ClassAttendanceModesService,
    CalendarNotificationService,
    StaffCalendarNotificationService,
    PayrollService,
    PayrollAdjustmentsService,
    PayslipPdfService,
    EmployeeProfileResolverService,
    SalaryIncrementsService,
    ReportingHierarchyService,
  ],
  exports: [
    EmployeesService,
    DepartmentsService,
    PoliciesService,
    CalendarService,
    CalendarDayResolverService,
    HolidayAttendanceSyncService,
    ClassAttendanceModesService,
    CalendarNotificationService,
    PayrollService,
    PayslipPdfService,
    EmployeeProfileResolverService,
  ],
})
export class HrModule {}
