import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ParentImpersonationInterceptor } from './common/auth/parent-impersonation';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AppMaintenanceGuard } from './common/guards/app-maintenance.guard';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { IdentityModule } from './modules/identity/identity.module';
import { StudentsModule } from './modules/students/students.module';
import { FamiliesModule } from './modules/families/families.module';
import { ClassesModule } from './modules/classes/classes.module';
import { SectionsModule } from './modules/sections/sections.module';
import { HousesModule } from './modules/houses/houses.module';
import { StudentReportsModule } from './modules/student-reports/student-reports.module';
import { FeeTypesModule } from './modules/fee-types/fee-types.module';
import { ClassFeeScheduleModule } from './modules/class-fee-schedule/class-fee-schedule.module';
import { FeesModule } from './modules/fees/fees.module';
import { StudentFeesModule } from './modules/student-fees/student-fees.module';
import { CampusesModule } from './modules/campuses/campuses.module';
import { StaffEditingModule } from './modules/staff-editing/staff-editing.module';
import { BankAccountsModule } from './modules/bank-accounts/bank-accounts.module';
import { StudentCategoriesModule } from './modules/student-categories/student-categories.module';
import { StudentDocumentsModule } from './modules/student-documents/student-documents.module';
import { FamilyCreditModule } from './modules/family-credit/family-credit.module';
import { ApiDocsModule } from './modules/api-docs/api-docs.module';
import { ExamDocumentsModule } from './modules/exam-documents/exam-documents.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { ExtracurricularModule } from './modules/extracurricular/extracurricular.module';
import { VouchersModule } from './modules/vouchers/vouchers.module';
import { BulkVoucherJobsModule } from './modules/bulk-voucher-jobs/bulk-voucher-jobs.module';
import { VoucherRunsModule } from './modules/voucher-runs/voucher-runs.module';
import { SubjectTreesModule } from './modules/subject-trees/subject-trees.module';
import { AdmissionTestsModule } from './modules/admission-tests/admission-tests.module';
import { TeachingModule } from './modules/teaching/teaching.module';
import { ExamRunsModule } from './modules/exam-runs/exam-runs.module';
import { DuesEventsModule } from './common/dues-events/dues-events.service';
import { EnrollmentModule } from './modules/enrollments/enrollment.module';
import { MediaModule } from './modules/media/media.module';
import { StudentFlagsModule } from './modules/student-flags/student-flags.module';
import { PostdatedChequesModule } from './modules/postdated-cheques/postdated-cheques.module';
import { TransferModule } from './modules/transfers/transfer.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { FinancialReportsModule } from './modules/financial-reports/financial-reports.module';
import { AppPortalModule } from './modules/app-portal/app-portal.module';
import { InstallmentsModule } from './modules/installments/installments.module';
import { MeezanModule } from './modules/meezan/meezan.module';
import { UblModule } from './modules/ubl/ubl.module';
import { UniformPhotosModule } from './modules/uniform-photos/uniform-photos.module';
import { DiscountPresetsModule } from './modules/discount-presets/discount-presets.module';
import { ScholarshipPresetsModule } from './modules/scholarship-presets/scholarship-presets.module';
import { ParentChangeRequestsModule } from './modules/parent-change-requests/parent-change-requests.module';
import { ChatModule } from './modules/chat/chat.module';
import { SupportTicketsModule } from './modules/support-tickets/support-tickets.module';
import { BackupsModule } from './modules/backups/backups.module';
import { HrModule } from './modules/hr/hr.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { NoticeBoardModule } from './modules/notice-board/notice-board.module';
import { EmployeeNoticeBoardModule } from './modules/employee-notice-board/employee-notice-board.module';
import { StaffNotificationsModule } from './modules/staff-notifications/staff-notifications.module';
import { AppConfigModule } from './modules/app-config/app-config.module';
import { AuditLogsModule } from './modules/audit-logs/audit-logs.module';
import { TimetablesModule } from './modules/timetables/timetables.module';
import { UnconfirmedAdmissionsModule } from './modules/unconfirmed-admissions/unconfirmed-admissions.module';
import { HouseBalancerModule } from './modules/house-balancer/house-balancer.module';
import { StudentAllocationModule } from './modules/student-allocation/student-allocation.module';
import { DailyDigestModule } from './modules/daily-digest/daily-digest.module';
import { AccessModule } from './modules/access/access.module';
import { ScopeModule } from './common/scope/scope.module';
import { HierarchyModule } from './common/hierarchy/hierarchy.module';
import { McpModule } from './modules/mcp/mcp.module';
import { GuideModule } from './modules/guide/guide.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // SCHEDULERS_ENABLED=false keeps every @Cron job off. Only one live host
    // may run them (duplicate digests/notifications otherwise), so it is set
    // on any parallel or preview deployment.
    ...(process.env.SCHEDULERS_ENABLED === 'false' ? [] : [ScheduleModule.forRoot()]),
    PrismaModule,
    DuesEventsModule,
    UsersModule,
    AuthModule,
    IdentityModule,
    StudentsModule,
    FamiliesModule,
    ClassesModule,
    SectionsModule,
    HousesModule,
    StudentReportsModule,
    FeeTypesModule,
    ClassFeeScheduleModule,
    FeesModule,
    StudentFeesModule,
    CampusesModule,
    StaffEditingModule,
    BankAccountsModule,
    StudentCategoriesModule,
    StudentDocumentsModule,
    FamilyCreditModule,
    ApiDocsModule,
    ExamDocumentsModule,
    DocumentsModule,
    ExtracurricularModule,
    VouchersModule,
    BulkVoucherJobsModule,
    VoucherRunsModule,
    SubjectTreesModule,
    AdmissionTestsModule,
    TeachingModule,
    ExamRunsModule,
    EnrollmentModule,
    MediaModule,
    StudentFlagsModule,
    PostdatedChequesModule,
    TransferModule,
    AnalyticsModule,
    FinancialReportsModule,
    AppPortalModule,
    InstallmentsModule,
    MeezanModule,
    UblModule,
    UniformPhotosModule,
    DiscountPresetsModule,
    ScholarshipPresetsModule,
    ParentChangeRequestsModule,
    ChatModule,
    SupportTicketsModule,
    BackupsModule,
    HrModule,
    AttendanceModule,
    TimetablesModule,
    NoticeBoardModule,
    EmployeeNoticeBoardModule,
    StaffNotificationsModule,
    AppConfigModule,
    AuditLogsModule,
    UnconfirmedAdmissionsModule,
    StudentAllocationModule,
    HouseBalancerModule,
    DailyDigestModule,
    AccessModule,
    ScopeModule,
    HierarchyModule,
    McpModule,
    GuideModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: AppMaintenanceGuard,
    },
    // TAFSD-732: a super admin acting as a family: a few actions refused, the rest audited.
    {
      provide: APP_INTERCEPTOR,
      useClass: ParentImpersonationInterceptor,
    },
  ],
})
export class AppModule { }
