import { EmploymentSubtype, LeaveRequestStatus, StaffRole } from '@prisma/client';
import { LeaveRequestsService } from './leave-requests.service';

// TAFSD-624 (Mirza, #kaam-waam 98): HR puts a staff member on leave of any
// type without a request from them. Saved already approved with HR recorded
// as who entered it, attendance written as on approval, the employee
// notified. Decisions (Aawaiz, 6 Dec 2026): HR may override the casual-leave
// rules after a warning; past dates are fine until that cycle's payroll is
// finalised for the employee.

jest.mock('../../../common/auth/super-admin', () => ({ assertMayChangeEmployee: jest.fn(async () => undefined) }));

const TYPES = [
  { id: 1, code: 'SICK', name: 'Sick', is_paid: true },
  { id: 2, code: 'CASUAL', name: 'Casual', is_paid: true },
  { id: 3, code: 'ANNUAL', name: 'Annual', is_paid: true },
  { id: 4, code: 'UNPAID', name: 'Unpaid', is_paid: false },
];
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const hr = { sub: 'hr-user', username: 'hr', role: StaffRole.SUPER_ADMIN } as any;

type Row = { id: number; employee_id: number; leave_type_id: number; start_date: Date; end_date: Date; status: LeaveRequestStatus };

function matches(r: Row, w: any): boolean {
  if (w.employee_id !== undefined && w.employee_id !== r.employee_id) return false;
  if (w.leave_type_id !== undefined && w.leave_type_id !== r.leave_type_id) return false;
  if (typeof w.status === 'string' && w.status !== r.status) return false;
  if (w.status?.in && !w.status.in.includes(r.status)) return false;
  if (w.start_date?.lte && r.start_date > w.start_date.lte) return false;
  if (w.end_date?.gte && r.end_date < w.end_date.gte) return false;
  return true;
}

function build(opts: {
  subtype?: EmploymentSubtype;
  existing?: Omit<Row, 'employee_id'>[];
  finalizedCycleStart?: Date;
  manual?: string[];
  syncFails?: boolean;
} = {}) {
  const subtype = opts.subtype ?? EmploymentSubtype.PERMANENT;
  const profile = {
    id: 5,
    full_name: 'Test Teacher',
    employee_code: 'T-5',
    campus_id: 1,
    segment_id: null,
    department_id: null,
    staff_category_id: null,
    is_permanent_employee: subtype === EmploymentSubtype.PERMANENT,
    employment_subtype: subtype,
    join_date: d('2015-01-01'),
    departments: { name: 'ACADEMICS' },
  };
  const rows: Row[] = (opts.existing ?? []).map((r) => ({ ...r, employee_id: 5 }));
  const prisma = {
    employee_profiles: { findUnique: jest.fn(async () => profile) },
    leave_types: {
      findMany: jest.fn(async () => TYPES),
      findUnique: jest.fn(async ({ where }: any) => TYPES.find((t) => t.code === where.code) ?? null),
    },
    leave_requests: {
      findFirst: jest.fn(async ({ where }: any) => {
        const r = rows.find((x) => matches(x, where));
        return r ? { ...r, leave_types: { name: TYPES.find((t) => t.id === r.leave_type_id)!.name } } : null;
      }),
      findMany: jest.fn(async ({ where, take }: any) => {
        const found = rows.filter((r) => matches(r, where)).sort((a, b) => +a.start_date - +b.start_date);
        return take ? found.slice(0, take) : found;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: 100 + rows.length,
          ...data,
          leave_types: TYPES.find((t) => t.id === data.leave_type_id),
          employee_profiles: profile,
        };
        rows.push(row);
        return row;
      }),
      delete: jest.fn(async () => undefined),
    },
    payroll_run_lines: {
      findFirst: jest.fn(async ({ where }: any) => {
        const s = opts.finalizedCycleStart;
        if (!s) return null;
        const e = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 25));
        const w = where.payroll_runs;
        return s <= w.period_start.lte && e >= w.period_end.gte ? { payroll_runs: { period_start: s } } : null;
      }),
    },
  };
  const sync = {
    syncApprovedLeaveToAttendance: jest.fn(async () => {
      if (opts.syncFails) throw new Error('calendar down');
      return 2;
    }),
    revertLeaveAttendance: jest.fn(async () => 0),
    previewLeaveDays: jest.fn(async (_e: number, _c: number, start: Date, end: Date) => {
      const working: string[] = [];
      for (let t = start.getTime(); t <= end.getTime(); t += 86_400_000) working.push(new Date(t).toISOString().slice(0, 10));
      const manual = opts.manual ?? [];
      return { working: working.filter((x) => !manual.includes(x)), manual: working.filter((x) => manual.includes(x)) };
    }),
  };
  const audit = { log: jest.fn() };
  const svc = new LeaveRequestsService(prisma as any, {} as any, sync as any, {} as any, audit as any, { assertEmployee: jest.fn() } as any, {} as any);
  (svc as any).notifyEmployeeReview = jest.fn(async () => undefined);
  return { svc, prisma, sync, audit, rows, notify: (svc as any).notifyEmployeeReview as jest.Mock };
}

const mark = (over: Record<string, unknown> = {}) => ({
  employeeId: 5,
  leaveTypeCode: 'UNPAID',
  startDate: '2026-12-08',
  endDate: '2026-12-09',
  reason: 'Family emergency, told HR by phone',
  ...over,
});

describe('HR marks leave for an employee', () => {
  it('saves it already approved, with HR as who entered and approved it', async () => {
    const { svc, prisma, sync } = build();
    const res = await svc.markLeave(mark() as any, hr);
    const data = prisma.leave_requests.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      employee_id: 5,
      leave_type_id: 4,
      status: LeaveRequestStatus.APPROVED,
      is_paid: false,
      entered_by: 'hr-user',
      reviewed_by: 'hr-user',
      reason: 'Family emergency, told HR by phone',
    });
    expect(data.reviewed_at).toBeInstanceOf(Date);
    expect(sync.syncApprovedLeaveToAttendance).toHaveBeenCalledWith(res.id);
    expect(res.attendance_days).toBe(2);
  });

  it('notifies the employee and audits the entry', async () => {
    const { svc, notify, audit } = build();
    await svc.markLeave(mark() as any, hr);
    expect(notify).toHaveBeenCalledWith(expect.anything(), 'entered', expect.any(Number), 'Family emergency, told HR by phone', undefined);
    expect(audit.log.mock.calls[0][0]).toMatchObject({ entity_type: 'LEAVE_REQUEST', action: 'CREATED', new_value: 'APPROVED' });
    expect(audit.log.mock.calls[0][0].note).toContain('Entered by HR');
  });

  it('needs a reason', async () => {
    const { svc, prisma } = build();
    await expect(svc.markLeave(mark({ reason: '  ' }) as any, hr)).rejects.toThrow('Reason is required');
    expect(prisma.leave_requests.create).not.toHaveBeenCalled();
  });

  it('needs Paid or Unpaid for sick leave and stores the choice', async () => {
    const { svc } = build();
    await expect(svc.markLeave(mark({ leaveTypeCode: 'SICK' }) as any, hr)).rejects.toThrow('Paid or Unpaid');

    const unpaid = build();
    await unpaid.svc.markLeave(mark({ leaveTypeCode: 'SICK', isPaid: false }) as any, hr);
    expect(unpaid.prisma.leave_requests.create.mock.calls[0][0].data.is_paid).toBe(false);
    expect(unpaid.notify.mock.calls[0][4]).toBe('unpaid');
  });

  it('needs no attachment for sick leave', async () => {
    const { svc, prisma } = build();
    await svc.markLeave(mark({ leaveTypeCode: 'SICK', isPaid: true }) as any, hr);
    expect(prisma.leave_requests.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a retired leave type', async () => {
    const { svc } = build();
    await expect(svc.markLeave(mark({ leaveTypeCode: 'ANNUAL' }) as any, hr)).rejects.toThrow('no longer offered');
  });

  it('refuses an end date before the start date', async () => {
    const { svc } = build();
    await expect(svc.markLeave(mark({ startDate: '2026-12-09', endDate: '2026-12-08' }) as any, hr)).rejects.toThrow('on or after');
  });

  it('removes the leave again if attendance cannot be written', async () => {
    const { svc, prisma, sync } = build({ syncFails: true });
    await expect(svc.markLeave(mark() as any, hr)).rejects.toThrow('calendar down');
    expect(sync.revertLeaveAttendance).toHaveBeenCalled();
    expect(prisma.leave_requests.delete).toHaveBeenCalled();
  });
});

describe('what stands in the way', () => {
  it('refuses dates overlapping a pending request, pointing HR at it', async () => {
    const { svc, prisma } = build({
      existing: [{ id: 1, leave_type_id: 1, start_date: d('2026-12-09'), end_date: d('2026-12-10'), status: LeaveRequestStatus.PENDING }],
    });
    const check = await svc.checkMarkLeave(mark() as any, hr);
    expect(check.blocking.join(' ')).toContain('pending sick leave request');
    await expect(svc.markLeave(mark() as any, hr)).rejects.toThrow('Approve or reject it instead');
    expect(prisma.leave_requests.create).not.toHaveBeenCalled();
  });

  it('refuses dates the employee is already on leave for', async () => {
    const { svc } = build({
      existing: [{ id: 1, leave_type_id: 4, start_date: d('2026-12-08'), end_date: d('2026-12-08'), status: LeaveRequestStatus.APPROVED }],
    });
    await expect(svc.markLeave(mark() as any, hr)).rejects.toThrow('already on unpaid leave');
  });

  it('ignores rejected (and revoked) leaves', async () => {
    const { svc, prisma } = build({
      existing: [{ id: 1, leave_type_id: 4, start_date: d('2026-12-08'), end_date: d('2026-12-08'), status: LeaveRequestStatus.REJECTED }],
    });
    await svc.markLeave(mark() as any, hr);
    expect(prisma.leave_requests.create).toHaveBeenCalledTimes(1);
  });

  it('allows past dates, but not once that cycle is finalised for the employee', async () => {
    const open = build({ finalizedCycleStart: d('2026-10-26') });
    await open.svc.markLeave(mark({ startDate: '2026-11-27', endDate: '2026-11-27' }) as any, hr);
    expect(open.prisma.leave_requests.create).toHaveBeenCalledTimes(1);

    const locked = build({ finalizedCycleStart: d('2026-10-26') });
    await expect(
      locked.svc.markLeave(mark({ startDate: '2026-11-20', endDate: '2026-11-27' }) as any, hr),
    ).rejects.toThrow('already finalised');
    expect(locked.prisma.leave_requests.create).not.toHaveBeenCalled();
  });

  it('lists days already set by hand, which the leave leaves alone', async () => {
    const { svc } = build({ manual: ['2026-12-09'] });
    const check = await svc.checkMarkLeave(mark() as any, hr);
    expect(check.working_days).toEqual(['2026-12-08']);
    expect(check.manual_days).toEqual(['2026-12-09']);
  });
});

describe('casual-leave rules: a warning HR may override', () => {
  const casual = (startDate: string, endDate = startDate, over: Record<string, unknown> = {}) =>
    mark({ leaveTypeCode: 'CASUAL', startDate, endDate, ...over });

  it('lists every rule broken without refusing the check', async () => {
    const { svc } = build({ subtype: EmploymentSubtype.CONTRACTUAL });
    const check = await svc.checkMarkLeave(casual('2026-12-08', '2026-12-09') as any, hr);
    expect(check.blocking).toEqual([]);
    expect(check.rule_issues).toHaveLength(2);
    expect(check.rule_issues.join(' ')).toContain('on contract');
    expect(check.rule_issues.join(' ')).toContain('one day only');
  });

  it('refuses until HR confirms the override, then saves it', async () => {
    const { svc, prisma, audit } = build({ subtype: EmploymentSubtype.NON_PERMANENT });
    await expect(svc.markLeave(casual('2026-12-08') as any, hr)).rejects.toThrow('Confirm the override');
    expect(prisma.leave_requests.create).not.toHaveBeenCalled();

    const res = await svc.markLeave(casual('2026-12-08', '2026-12-08', { overrideRules: true }) as any, hr);
    expect(prisma.leave_requests.create).toHaveBeenCalledTimes(1);
    expect(res.overridden_rules).toHaveLength(1);
    expect(audit.log.mock.calls[0][0].note).toContain('Rules overridden');
  });

  it('counts only approved casual leave toward the pay-cycle limit', async () => {
    const pending = build({
      existing: [{ id: 1, leave_type_id: 2, start_date: d('2026-12-01'), end_date: d('2026-12-01'), status: LeaveRequestStatus.PENDING }],
    });
    expect((await pending.svc.checkMarkLeave(casual('2026-12-08') as any, hr)).rule_issues).toEqual([]);

    const approved = build({
      existing: [{ id: 1, leave_type_id: 2, start_date: d('2026-12-01'), end_date: d('2026-12-01'), status: LeaveRequestStatus.APPROVED }],
    });
    const issues = (await approved.svc.checkMarkLeave(casual('2026-12-08') as any, hr)).rule_issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('once per pay cycle');
    expect(issues[0]).toContain('2026-12-01');
  });

  it('a permanent employee with a free cycle raises no warning', async () => {
    const { svc } = build();
    expect((await svc.checkMarkLeave(casual('2026-12-08') as any, hr)).rule_issues).toEqual([]);
  });
});

describe('leave types HR can mark', () => {
  it('offers every type but the retired ones, sick with a paid choice', async () => {
    const { svc } = build();
    const types = await svc.markableLeaveTypes();
    expect(types.map((t) => t.code)).toEqual(['SICK', 'CASUAL', 'UNPAID']);
    expect(types.find((t) => t.code === 'SICK')?.paid_choice).toBe(true);
    expect(types.find((t) => t.code === 'CASUAL')?.single_day).toBe(true);
  });
});
