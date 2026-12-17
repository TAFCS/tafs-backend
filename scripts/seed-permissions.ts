import { PrismaClient, StaffRole } from '@prisma/client';

const prisma = new PrismaClient();

const permissionsList = [
    // Academic Administration
    { key: 'academic.campuses.view', module: 'Academic Administration', description: 'View campuses' },
    { key: 'academic.campuses.edit', module: 'Academic Administration', description: 'Create/Edit campuses' },
    { key: 'academic.classes.view', module: 'Academic Administration', description: 'View classes' },
    { key: 'academic.classes.edit', module: 'Academic Administration', description: 'Create/Edit classes' },
    { key: 'academic.sections.view', module: 'Academic Administration', description: 'View sections' },
    { key: 'academic.sections.edit', module: 'Academic Administration', description: 'Create/Edit sections' },
    { key: 'academic.transfers.view', module: 'Academic Administration', description: 'View student transfers' },
    { key: 'academic.transfers.execute', module: 'Academic Administration', description: 'Execute student transfers' },
    { key: 'academic.bulk_promote.execute', module: 'Academic Administration', description: 'Perform bulk promotion' },

    // Student Management
    { key: 'students.registration.view', module: 'Student Management', description: 'View registration list' },
    { key: 'students.registration.create', module: 'Student Management', description: 'Register new students' },
    { key: 'students.enrollment.view', module: 'Student Management', description: 'View enrollment list' },
    { key: 'students.enrollment.complete', module: 'Student Management', description: 'Complete admission (SOFT -> ENROLLED)' },
    { key: 'students.directory.view', module: 'Student Management', description: 'View student directory' },
    { key: 'students.directory.edit', module: 'Student Management', description: 'Edit student details' },
    { key: 'students.families.view', module: 'Student Management', description: 'View families directory' },
    { key: 'students.families.edit', module: 'Student Management', description: 'Edit family/guardian details' },
    // TAFSD-510: granted with the Exam Documents tile, per person.
    { key: 'students.exam_documents.view', module: 'Student Management', description: 'Open Exam Documents' },

    // Fee Administration
    { key: 'fee_admin.fee_types.view', module: 'Fee Administration', description: 'View fee types' },
    { key: 'fee_admin.fee_types.edit', module: 'Fee Administration', description: 'Manage fee types' },
    { key: 'fee_admin.classwise_schedule.view', module: 'Fee Administration', description: 'View class fee schedules' },
    { key: 'fee_admin.classwise_schedule.edit', module: 'Fee Administration', description: 'Manage class fee schedules' },
    { key: 'fee_admin.studentwise_schedule.view', module: 'Fee Administration', description: 'View student overrides' },
    { key: 'fee_admin.studentwise_schedule.edit', module: 'Fee Administration', description: 'Manage student overrides' },
    { key: 'fee_admin.bundles.view', module: 'Fee Administration', description: 'View fee bundles' },
    { key: 'fee_admin.bundles.edit', module: 'Fee Administration', description: 'Manage fee bundles' },

    // Finance Operations
    { key: 'finance.vouchers.generate_single', module: 'Finance Operations', description: 'Generate single voucher' },
    { key: 'finance.vouchers.generate_bulk', module: 'Finance Operations', description: 'Generate bulk vouchers' },
    { key: 'finance.vouchers.view', module: 'Finance Operations', description: 'View vouchers' },
    { key: 'finance.vouchers.download', module: 'Finance Operations', description: 'Download voucher PDFs' },
    { key: 'finance.vouchers.split_partial', module: 'Finance Operations', description: 'Split vouchers for partial pay' },
    { key: 'finance.vouchers.release', module: 'Finance Operations', description: 'Release held vouchers to parents' },
    { key: 'finance.deposits.record', module: 'Finance Operations', description: 'Record new deposits' },
    { key: 'finance.deposits.view', module: 'Finance Operations', description: 'View deposit history' },
    { key: 'finance.banks.view', module: 'Finance Operations', description: 'View bank accounts' },
    { key: 'finance.banks.edit', module: 'Finance Operations', description: 'Manage bank accounts' },
    // Deliberately in NO roleMappings entry below: nobody holds it by default.
    // A SUPER_ADMIN grants the Post-dated Cheques tile (and its actions) per
    // role or person in People & Access.
    { key: 'finance.postdated_cheques.view', module: 'Finance Operations', description: 'Open Post-dated Cheques' },
    // TAFSD-504: granted with the Family Credit tile, per person.
    { key: 'finance.family_credit.view', module: 'Finance Operations', description: 'Open Family Credit' },
    // TAFSD-556: granted with the Not Enrolled Check-ins tile, per person.
    { key: 'attendance.non_enrolled_check_ins.view', module: 'HR & Attendance', description: 'Open Not Enrolled Check-ins' },
    // TAFSD-605: granted with the Extracurricular Fees tiles, per person.
    { key: 'extracurricular.fee_heads.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Fee Heads' },
    { key: 'extracurricular.class_schedule.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Class Amounts' },
    { key: 'extracurricular.student_charges.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Student Charges' },
    { key: 'extracurricular.single_voucher.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Single Voucher' },
    { key: 'extracurricular.bulk_voucher.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Bulk Voucher' },
    { key: 'extracurricular.vouchers.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Vouchers' },
    { key: 'extracurricular.receive_deposit.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Receive Deposit' },
    { key: 'extracurricular.payment_history.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Payment History' },
    { key: 'extracurricular.reports.view', module: 'Extracurricular Fees', description: 'Open Extracurricular Reports' },

    // System Administration
    { key: 'system.users.view', module: 'System Administration', description: 'View staff accounts' },
    { key: 'system.users.edit', module: 'System Administration', description: 'Manage staff accounts' },
    { key: 'system.permissions.manage', module: 'System Administration', description: 'Manage user permissions' },
    { key: 'system.analytics.view', module: 'System Administration', description: 'View dashboard analytics' },
    { key: 'system.analytics.view_amounts', module: 'System Administration', description: 'View financial amounts in analytics' },
    { key: 'system.analytics.finalize', module: 'System Administration', description: 'Finalize financial report snapshots' },
    { key: 'system.backups.view', module: 'System Administration', description: 'View database backups' },
    // TAFSD-531: granted with the AI Assistant (MCP) tile, per person.
    { key: 'system.ai_assistant.use', module: 'System Administration', description: 'Connect an AI assistant (MCP)' },
    // TAFSD-615: granted with the MCP Docs tile, per person.
    { key: 'system.mcp_docs.view', module: 'System Administration', description: 'Read the MCP (AI Assistant) docs' },
    // TAFSD-614: granted with the API Docs tile, per person.
    { key: 'system.api_docs.view', module: 'System Administration', description: 'Read the API docs' },
    // TAFSD-616: granted with the Guide tile, per person.
    { key: 'system.guide.view', module: 'System Administration', description: 'Read and download the user guide' },

    // HR & Attendance
    { key: 'hr.employees.view', module: 'HR & Attendance', description: 'View employee directory' },
    { key: 'hr.employees.edit', module: 'HR & Attendance', description: 'Manage employee profiles' },
    { key: 'hr.policies.manage', module: 'HR & Attendance', description: 'Manage HR policies and calendar' },
    { key: 'hr.leave.apply', module: 'HR & Attendance', description: 'Apply for leave' },
    // TAFS Staff App self-service tabs — referenced by the staff_app access
    // tiles, so AccessSync will not boot on a database missing them.
    { key: 'attendance.self.view', module: 'HR & Attendance', description: 'View own attendance records' },
    { key: 'payroll.self.view', module: 'HR & Attendance', description: 'View own payroll run lines' },
    { key: 'hr.timetable.self_view', module: 'HR & Attendance', description: 'View own timetable in the Staff App' },
    { key: 'hr.leave.approve', module: 'HR & Attendance', description: 'Approve leave requests' },
    { key: 'hr.payroll.view', module: 'HR & Attendance', description: 'View payroll runs' },
    { key: 'hr.payroll.manage', module: 'HR & Attendance', description: 'Generate and finalize payroll runs' },
    { key: 'attendance.self.view', module: 'HR & Attendance', description: 'View own attendance records' },
    { key: 'payroll.self.view', module: 'HR & Attendance', description: 'View own payroll run lines' },
    { key: 'hr.objections.review', module: 'HR & Attendance', description: 'Review attendance objections' },
    { key: 'attendance.staff.mark', module: 'HR & Attendance', description: 'Mark staff daily attendance' },
    { key: 'attendance.reports.view', module: 'HR & Attendance', description: 'View attendance reports' },
    { key: 'attendance.events.import', module: 'HR & Attendance', description: 'Import attendance events' },
    { key: 'attendance.student.biometric.view', module: 'HR & Attendance', description: 'View student biometric logs' },
    { key: 'attendance.student.rollcall.mark', module: 'HR & Attendance', description: 'Mark student roll call attendance' },
    { key: 'attendance.student.rollcall.view', module: 'HR & Attendance', description: 'View student roll call attendance' },
    { key: 'attendance.student.edit_locked', module: 'HR & Attendance', description: 'Edit locked student attendance records' },
    { key: 'hr.timetable.view', module: 'HR & Attendance', description: 'View A-Level class timetables' },
    { key: 'hr.timetable.manage', module: 'HR & Attendance', description: 'Create and edit A-Level class timetables' },

    // Communication
    { key: 'communication.view_chats', module: 'Communication', description: 'View legacy chat hub (announcements)' },
    { key: 'communication.send_announcements', module: 'Communication', description: 'Send announcements and notice board posts' },
    { key: 'communication.support_tickets.view', module: 'Communication', description: 'View and respond to support tickets' },
    { key: 'communication.support_tickets.approve', module: 'Communication', description: 'Approve staff ticket replies before delivery to parents' },
    { key: 'communication.send_employee_announcements', module: 'Communication', description: 'Send announcements to staff by role' },
];

async function main() {
    console.log('Seeding permissions...');

    for (const p of permissionsList) {
        await prisma.permissions.upsert({
            where: { key: p.key },
            update: { module: p.module, description: p.description },
            create: p,
        });
    }

    const allPerms = await prisma.permissions.findMany();
    const permId = (key: string) => allPerms.find(p => p.key === key)!.id;

    console.log('Seeding role defaults...');

    const roleMappings: Record<StaffRole, string[]> = {
        SUPER_ADMIN: allPerms.map(p => p.key),
        CAMPUS_ADMIN: allPerms.map(p => p.key).filter(k =>
            !['system.permissions.manage', 'system.users.edit', 'system.backups.view', 'communication.send_employee_announcements'].includes(k)
        ),
        PRINCIPAL: [
            'academic.campuses.view', 'academic.classes.view', 'academic.sections.view', 'academic.transfers.view',
            'students.registration.view', 'students.enrollment.view', 'students.directory.view', 'students.families.view',
            'students.directory.edit', 'students.families.edit', // Principal can usually edit kids
            'fee_admin.fee_types.view', 'fee_admin.classwise_schedule.view', 'fee_admin.studentwise_schedule.view', 'fee_admin.bundles.view',
            'finance.vouchers.view', 'finance.vouchers.release', 'finance.deposits.view', 'finance.banks.view',
            'system.analytics.view', 'system.analytics.view_amounts',
            'hr.employees.view', 'hr.leave.apply', 'hr.leave.approve', 'attendance.reports.view',
            'attendance.staff.mark',
            'attendance.student.biometric.view', 'attendance.student.rollcall.view', 'attendance.student.edit_locked',
            'hr.timetable.view',
            'communication.support_tickets.view', 'communication.view_chats',
        ],
        FINANCE_CLERK: [
            'students.directory.view', 'students.families.view',
            'finance.vouchers.generate_single', 'finance.vouchers.generate_bulk', 
            'finance.vouchers.view', 'finance.vouchers.download', 'finance.vouchers.split_partial',
            'finance.deposits.record', 'finance.deposits.view', 'finance.banks.view',
            'system.analytics.view', 'system.analytics.view_amounts', 'system.analytics.finalize',
            'hr.leave.apply', 'hr.payroll.view', 'hr.payroll.manage',
            'communication.support_tickets.view',
        ],
        RECEPTIONIST: [
            'students.registration.create', 'students.directory.view', 'students.families.view',
            'finance.vouchers.view', 'hr.leave.apply'
        ],
        TEACHER: [
            'students.directory.view', 'system.analytics.view', 'hr.leave.apply',
            'attendance.student.rollcall.mark', 'attendance.student.rollcall.view'
        ],
        STAFF_EDITOR: [
            'students.directory.view', 'students.directory.edit', 'students.registration.view', 'hr.leave.apply'
        ],
        GENERAL_RESPONDENT: [
            'communication.support_tickets.view',
        ],
        EMPLOYEE: [
            'attendance.self.view',
            'payroll.self.view',
            'hr.leave.apply',
        ],
    };

    for (const [role, keys] of Object.entries(roleMappings)) {
        console.log(`Setting up role: ${role}`);
        for (const key of keys) {
            await prisma.role_permissions.upsert({
                where: {
                    role_permission_id: { // Assuming unique composite but we didn't name it that in schema?
                        // Wait, schema said @@unique([role, permission_id])
                        role: role as StaffRole,
                        permission_id: permId(key)
                    }
                },
                update: {},
                create: {
                    role: role as StaffRole,
                    permission_id: permId(key)
                }
            });
        }
    }

    console.log('Seeding complete.');
}

main()
    .catch(e => { console.error(e); process.exit(1); })
    .finally(async () => { await prisma.$disconnect(); });
