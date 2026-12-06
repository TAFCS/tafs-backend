/**
 * TAFSD-624: HR puts a staff member on leave without a request from them,
 * through the real guards into a real Postgres.
 *
 * Covered: the action is default-deny (an hr.leave.approve holder with the
 * Leave Requests tile does not get it; only an explicit tick does); an
 * employee outside the HR user's campus scope is refused; marking saves the
 * leave already approved with HR as who entered it, writes LEAVE attendance
 * on working days only and leaves a hand-set day alone; the employee sees it
 * in their own leave history, marked as entered by HR, with a notice;
 * casual-leave rules are a warning HR must confirm; dates in a cycle whose
 * payroll is finalised for the employee are refused; revoking it removes the
 * attendance like any approved leave.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma, StaffRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../src/modules/access/access.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CAMPUS_B, USERS, seedSchool, type SeededUser } from './helpers/fixtures';

const HR: SeededUser = { id: 'db-suite-hr-624', username: 'dbsuite.hr624', role: StaffRole.FINANCE_CLERK };
const STAFF: SeededUser = { id: 'db-suite-staff-624', username: 'dbsuite.staff624', role: StaffRole.EMPLOYEE };
const TILE = 'attendance.leave_requests';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;

const EMP = { a: 0, b: 0, contract: 0 };
const d = (s: string) => new Date(`${s}T00:00:00Z`);

// Tue 8 – Sat 12 Dec 2026, inside the 26 Nov – 25 Dec 2026 cycle. Staff work
// Mon–Fri by default (days_per_week 5), so the Saturday is not marked.
const RANGE = { startDate: '2026-12-08', endDate: '2026-12-12' };

const hr = () => client(app, tokenFor(jwt, HR));
const admin = () => client(app, tokenFor(jwt, USERS.admin));
const staff = () => client(app, tokenFor(jwt, STAFF));

async function employee(code: string, campusId: number, extra: Partial<Prisma.employee_profilesUncheckedCreateInput> = {}) {
    const e = await prisma.employee_profiles.create({
        data: {
            employee_code: code,
            full_name: code,
            campus_id: campusId,
            monthly_pay: new Prisma.Decimal(40000),
            payroll_enabled: true,
            is_permanent_employee: true,
            employment_subtype: 'PERMANENT',
            join_date: d('2020-01-01'),
            ...extra,
        },
    });
    return e.id;
}

async function finalizeCycle(employeeId: number, periodStart: Date) {
    const end = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() + 1, 25));
    const run = await prisma.payroll_runs.create({ data: { campus_id: CAMPUS_A, period_start: periodStart, period_end: end } });
    const zero = new Prisma.Decimal(0);
    await prisma.payroll_run_lines.create({
        data: {
            payroll_run_id: run.id,
            employee_id: employeeId,
            scheduled_working_days: 26,
            present_days: 26,
            late_days: 0,
            half_days: 0,
            absent_days: 0,
            excused_days: 0,
            monthly_pay: new Prisma.Decimal(40000),
            daily_rate: zero,
            per_minute_rate: zero,
            absence_deduction: zero,
            half_day_deduction: zero,
            break_deduction: zero,
            total_deductions: zero,
            net_pay: new Prisma.Decimal(40000),
            finalized_at: new Date(),
        },
    });
}

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
    await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "attendance_staff_daily", "leave_requests", "payroll_run_lines", "payroll_runs", "staff_notifications", "employee_profiles" RESTART IDENTITY CASCADE',
    );
    for (const [code, name, is_paid] of [
        ['SICK', 'Sick Leave', true],
        ['CASUAL', 'Casual Leave', true],
        ['ANNUAL', 'Annual Leave', true],
        ['UNPAID', 'Unpaid Leave', false],
    ] as const) {
        await prisma.leave_types.upsert({ where: { code }, update: { name, is_paid }, create: { code, name, is_paid } });
    }

    for (const u of [HR, STAFF]) {
        await prisma.users.create({ data: { id: u.id, username: u.username, full_name: u.username, role: u.role, password_hash: 'x', is_active: true } });
    }
    const approve = await prisma.permissions.upsert({
        where: { key: 'hr.leave.approve' },
        update: {},
        create: { key: 'hr.leave.approve', module: 'hr', description: 'hr.leave.approve' },
    });
    await prisma.user_permissions.create({ data: { user_id: HR.id, permission_id: approve.id, granted: true, granted_by: USERS.admin.id } });
    await prisma.user_tile_grants.create({ data: { user_id: HR.id, tile_id: TILE, allow: true, granted_by: USERS.admin.id } });
    await prisma.user_scope_entries.create({ data: { user_id: HR.id, dimension: 'CAMPUS', ref_id: CAMPUS_A } });

    const apply = await prisma.permissions.upsert({
        where: { key: 'hr.leave.apply' },
        update: {},
        create: { key: 'hr.leave.apply', module: 'hr', description: 'hr.leave.apply' },
    });
    await prisma.user_permissions.create({ data: { user_id: STAFF.id, permission_id: apply.id, granted: true, granted_by: USERS.admin.id } });

    EMP.a = await employee('T624-A', CAMPUS_A, { user_id: STAFF.id });
    EMP.b = await employee('T624-B', CAMPUS_B);
    EMP.contract = await employee('T624-C', CAMPUS_A, { is_permanent_employee: false, employment_subtype: 'CONTRACTUAL' });
});

afterAll(async () => {
    await app?.close();
});

describe('HR marks leave without a request', () => {
    const unpaid = (employeeId: number, over: Record<string, unknown> = {}) => ({
        employeeId,
        leaveTypeCode: 'UNPAID',
        ...RANGE,
        reason: 'Away on family business, told HR',
        ...over,
    });

    it('is default-deny: holding approve on the tile does not confer it', async () => {
        const res = await hr().post('/hr/leaves/mark').send(unpaid(EMP.a));
        expect(res.status).toBe(403);
        const types = await hr().get('/hr/leaves/mark/types');
        expect(types.status).toBe(403);
        // The same holder still reviews requests.
        expect((await hr().get('/hr/leaves')).status).toBe(200);

        await prisma.user_tile_action_grants.create({
            data: { user_id: HR.id, tile_id: TILE, action_id: 'mark_leave', allow: true, granted_by: USERS.admin.id },
        });
        app.get(AccessService).invalidateLiveSession(HR.id);
    });

    it('offers every leave type but the retired one', async () => {
        const res = await hr().get('/hr/leaves/mark/types');
        expect(res.status).toBe(200);
        expect(res.body.data.map((t: { code: string }) => t.code)).toEqual(['SICK', 'CASUAL', 'UNPAID']);
    });

    it('refuses an employee outside the HR user\'s campus scope', async () => {
        const res = await hr().post('/hr/leaves/mark').send(unpaid(EMP.b));
        expect(res.status).toBe(403);
        expect(await prisma.leave_requests.count({ where: { employee_id: EMP.b } })).toBe(0);
    });

    it('saves it approved, entered by HR, and writes LEAVE attendance on working days', async () => {
        // A day HR already set by hand stays as it is.
        await prisma.attendance_staff_daily.create({
            data: { employee_id: EMP.a, campus_id: CAMPUS_A, date: d('2026-12-10'), status: 'PRESENT', source: 'MANUAL' },
        });

        const check = await hr().post('/hr/leaves/mark/check').send(unpaid(EMP.a));
        expect(check.status).toBe(200);
        expect(check.body.data.working_days).toEqual(['2026-12-08', '2026-12-09', '2026-12-11']);
        expect(check.body.data.manual_days).toEqual(['2026-12-10']);
        expect(check.body.data.blocking).toEqual([]);
        expect(check.body.data.rule_issues).toEqual([]);

        const res = await hr().post('/hr/leaves/mark').send(unpaid(EMP.a));
        expect(res.status).toBe(201);
        expect(res.body.data.attendance_days).toBe(3);

        const row = await prisma.leave_requests.findFirstOrThrow({ where: { employee_id: EMP.a } });
        expect(row).toMatchObject({ status: 'APPROVED', is_paid: false, entered_by: HR.id, reviewed_by: HR.id });

        const days = await prisma.attendance_staff_daily.findMany({ where: { employee_id: EMP.a }, orderBy: { date: 'asc' } });
        expect(days.map((x) => [x.date.toISOString().slice(0, 10), x.status, x.source])).toEqual([
            ['2026-12-08', 'UNPAID_LEAVE', 'LEAVE'],
            ['2026-12-09', 'UNPAID_LEAVE', 'LEAVE'],
            ['2026-12-10', 'PRESENT', 'MANUAL'],
            ['2026-12-11', 'UNPAID_LEAVE', 'LEAVE'],
        ]);
    });

    it('shows in the employee\'s own leave history as entered by HR, with a notice', async () => {
        const res = await staff().get('/hr/leaves/me');
        expect(res.status).toBe(200);
        const mine = res.body.data.find((r: { entered_by: string | null }) => r.entered_by === HR.id);
        expect(mine).toBeDefined();
        expect(mine.status).toBe('APPROVED');
        expect(mine.enterer).toMatchObject({ id: HR.id });

        // The notice is written after the response, so give it a moment.
        let notice: { id: number } | null = null;
        for (let i = 0; i < 20 && !notice; i++) {
            notice = await prisma.staff_notifications.findFirst({ where: { user_id: STAFF.id, kind: 'LEAVE_ENTERED' } });
            if (!notice) await new Promise((r) => setTimeout(r, 100));
        }
        expect(notice).not.toBeNull();
    });

    it('refuses dates the employee is already on leave for', async () => {
        const res = await hr().post('/hr/leaves/mark').send(unpaid(EMP.a, { startDate: '2026-12-11', endDate: '2026-12-11' }));
        expect(res.status).toBe(400);
        expect(res.body.message).toContain('already on unpaid leave');
    });

    it('treats the casual-leave rules as a warning HR must confirm', async () => {
        const casual = { employeeId: EMP.contract, leaveTypeCode: 'CASUAL', startDate: '2026-12-15', endDate: '2026-12-16', reason: 'Asked HR in person' };
        const check = await hr().post('/hr/leaves/mark/check').send(casual);
        expect(check.body.data.rule_issues).toHaveLength(2);

        const refused = await hr().post('/hr/leaves/mark').send(casual);
        expect(refused.status).toBe(400);
        expect(refused.body.message).toContain('Confirm the override');

        const ok = await hr().post('/hr/leaves/mark').send({ ...casual, overrideRules: true });
        expect(ok.status).toBe(201);
        expect(ok.body.data.overridden_rules).toHaveLength(2);
        const days = await prisma.attendance_staff_daily.count({ where: { employee_id: EMP.contract, status: 'CASUAL_LEAVE' } });
        expect(days).toBe(2);
    });

    it('needs Paid or Unpaid for sick leave', async () => {
        const sick = { employeeId: EMP.contract, leaveTypeCode: 'SICK', startDate: '2026-12-21', endDate: '2026-12-21', reason: 'Called in sick' };
        const res = await hr().post('/hr/leaves/mark').send(sick);
        expect(res.status).toBe(400);
        expect(res.body.message).toContain('Paid or Unpaid');
        const paid = await hr().post('/hr/leaves/mark').send({ ...sick, isPaid: true });
        expect(paid.status).toBe(201);
        const day = await prisma.attendance_staff_daily.findFirstOrThrow({ where: { employee_id: EMP.contract, date: d('2026-12-21') } });
        expect(day.status).toBe('SICK_LEAVE');
    });

    it('allows past dates, but not once that cycle\'s payroll is finalised for the employee', async () => {
        const past = { employeeId: EMP.contract, leaveTypeCode: 'UNPAID', startDate: '2026-10-06', endDate: '2026-10-06', reason: 'Missed day, entered late' };
        await finalizeCycle(EMP.contract, d('2026-09-26'));
        const res = await hr().post('/hr/leaves/mark').send(past);
        expect(res.status).toBe(400);
        expect(res.body.message).toContain('already finalised');

        const open = await hr().post('/hr/leaves/mark').send({ ...past, startDate: '2026-11-03', endDate: '2026-11-03' });
        expect(open.status).toBe(201);
    });

    it('can be revoked like any approved leave, which clears its attendance', async () => {
        const row = await prisma.leave_requests.findFirstOrThrow({ where: { employee_id: EMP.a, entered_by: HR.id } });
        const res = await admin().patch(`/hr/leaves/${row.id}/revoke`).send({ reviewReason: 'Entered by mistake' });
        expect(res.status).toBe(200);
        const left = await prisma.attendance_staff_daily.findMany({ where: { employee_id: EMP.a } });
        expect(left.map((x) => x.source)).toEqual(['MANUAL']);
    });
});
