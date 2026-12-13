import { Prisma } from '@prisma/client';
import { PayrollAdjustmentsService, cycleMonthLabel, cycleStartOf, nextCycleStart } from './payroll-adjustments.service';

// TAFSD-726: adjustments paid in this payroll or carried to the next.

jest.mock('../../../common/auth/super-admin', () => ({
  isSuperAdmin: (u: any) => u?.role === 'SUPER_ADMIN',
}));

const admin = { sub: 'u-admin', username: 'admin', role: 'SUPER_ADMIN' } as any;
const hr = { sub: 'u-hr', username: 'hr', role: 'HR_MANAGER' } as any;

const OCT = { id: 10, period_start: new Date('2026-09-26'), period_end: new Date('2026-10-25'), is_test: false };
const NOV_START = new Date('2026-10-26');

type Row = Record<string, any>;

/** Just enough of Prisma for payroll_adjustments, payroll_runs and payroll_run_lines. */
function fakeDb(opts: { lines: Row[]; runs: Row[] }) {
  const adjustments: Row[] = [];
  let nextId = 1;
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
      if (k === 'payroll_runs') {
        const run = opts.runs.find((r) => r.id === row.payroll_run_id);
        return !!run && matches(run, v as Row);
      }
      if (v instanceof Date) return row[k] instanceof Date && row[k].getTime() === v.getTime();
      if (v && typeof v === 'object' && !(v instanceof Prisma.Decimal)) {
        if ('in' in v) return (v.in as unknown[]).includes(row[k]);
        if ('not' in v) return v.not === null ? row[k] !== null : row[k] !== v.not;
      }
      return row[k] === v;
    });
  const db: any = {
    adjustments,
    payroll_adjustments: {
      findMany: jest.fn(async ({ where }: any) => adjustments.filter((a) => matches(a, where))),
      findUnique: jest.fn(async ({ where }: any) => adjustments.find((a) => a.id === where.id) ?? null),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => adjustments.find((a) => a.id === where.id)),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId++, paid_at: null, paid_by: null, paid_with_line: false, carried_from_id: null, deposit_transaction_id: null, created_at: new Date(), ...data, amount: new Prisma.Decimal(data.amount) };
        adjustments.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = adjustments.find((a) => a.id === where.id)!;
        Object.assign(row, data, data.amount !== undefined ? { amount: new Prisma.Decimal(data.amount) } : {});
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hit = adjustments.filter((a) => matches(a, where));
        hit.forEach((a) => Object.assign(a, data));
        return { count: hit.length };
      }),
      aggregate: jest.fn(async ({ where }: any) => {
        const hit = adjustments.filter((a) => matches(a, where));
        return { _sum: { amount: hit.length ? hit.reduce((s, a) => s.plus(a.amount), new Prisma.Decimal(0)) : null } };
      }),
    },
    payroll_runs: { findUnique: jest.fn(async ({ where }: any) => opts.runs.find((r) => r.id === where.id) ?? null) },
    payroll_run_lines: {
      findUnique: jest.fn(async ({ where }: any) => {
        const k = where.payroll_run_id_employee_id;
        return opts.lines.find((l) => l.payroll_run_id === k.payroll_run_id && l.employee_id === k.employee_id) ?? null;
      }),
      findFirst: jest.fn(async ({ where }: any) => opts.lines.find((l) => matches(l, where)) ?? null),
    },
  };
  db.$transaction = jest.fn(async (fn: any) => fn(db));
  return db;
}

function build(db: any) {
  const svc = new PayrollAdjustmentsService(db, { log: jest.fn() } as any);
  return { svc, log: (svc as any).auditLogs.log as jest.Mock };
}

const line = (runId: number, extra: Row = {}) => ({
  payroll_run_id: runId,
  employee_id: 9,
  net_pay: new Prisma.Decimal(1000),
  disbursed_at: null,
  employee_profiles: { full_name: 'Murtaza', employee_code: 'GEJ-03-00591' },
  ...extra,
});

describe('cycle helpers', () => {
  it('finds the 26th-25th cycle and the one after', () => {
    expect(cycleStartOf(new Date('2026-10-25'))).toEqual(new Date('2026-09-26'));
    expect(cycleStartOf(new Date('2026-10-26'))).toEqual(new Date('2026-10-26'));
    expect(nextCycleStart(new Date('2026-10-25'))).toEqual(NOV_START);
    expect(nextCycleStart(new Date('2026-12-25'))).toEqual(new Date('2026-12-26'));
    expect(cycleMonthLabel(NOV_START)).toBe('Nov 2026');
  });
});

describe('create', () => {
  it('this payroll: applied to the run straight away', async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc, log } = build(db);
    const adj = await svc.create(OCT, 9, { amount: 3000, kind: 'OVERTIME', reason: 'missed', apply_in: 'THIS_RUN' } as any, hr);
    expect(adj).toEqual(expect.objectContaining({ status: 'APPLIED', payroll_run_id: 10, created_on_run_id: 10 }));
    expect(log.mock.calls[0][0]).toEqual(expect.objectContaining({ action: 'ADJUSTMENT_ADDED', entity_id: '10', new_value: '9' }));
  });

  it("refuses a recovery larger than an unpaid line's pay", async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc } = build(db);
    await expect(
      svc.create(OCT, 9, { amount: -1500, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr),
    ).rejects.toThrow(/at most/);
  });

  it('a recovery on a paid line is not capped: it is recovered on its own', async () => {
    const db = fakeDb({ lines: [line(10, { disbursed_at: new Date() })], runs: [OCT] });
    const { svc } = build(db);
    const adj = await svc.create(OCT, 9, { amount: -1500, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr);
    expect(adj.status).toBe('APPLIED');
  });

  it("next payroll: waits as PENDING when next month's run doesn't exist", async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc } = build(db);
    const adj = await svc.create(OCT, 9, { amount: 12000, kind: 'NPD_RETURN', reason: 'npd', apply_in: 'NEXT_RUN' } as any, hr);
    expect(adj).toEqual(expect.objectContaining({ status: 'PENDING', payroll_run_id: null }));
    expect(adj.apply_period_start).toEqual(NOV_START);
  });

  it("next payroll: lands on next month's line when that run already exists", async () => {
    const NOV = { id: 11, period_start: NOV_START, period_end: new Date('2026-11-25'), is_test: false };
    const db = fakeDb({ lines: [line(10), line(11)], runs: [OCT, NOV] });
    const { svc } = build(db);
    const adj = await svc.create(OCT, 9, { amount: 12000, kind: 'NPD_RETURN', reason: 'npd', apply_in: 'NEXT_RUN' } as any, hr);
    expect(adj).toEqual(expect.objectContaining({ status: 'APPLIED', payroll_run_id: 11, created_on_run_id: 10 }));
  });

  it('is not available on test runs', async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc } = build(db);
    await expect(
      svc.create({ ...OCT, is_test: true }, 9, { amount: 5, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr),
    ).rejects.toThrow(/test runs/);
  });
});

describe('bindPendingToLine', () => {
  const NOV = { id: 11, period_start: NOV_START, period_end: new Date('2026-11-25'), is_test: false };

  it("binds this cycle's pending adjustments and leaves other cycles waiting", async () => {
    const db = fakeDb({ lines: [line(11)], runs: [NOV] });
    const { svc } = build(db);
    await db.payroll_adjustments.create({ data: { employee_id: 9, apply_period_start: NOV_START, amount: 500, kind: 'OTHER', reason: 'a', status: 'PENDING', payroll_run_id: null } });
    await db.payroll_adjustments.create({ data: { employee_id: 9, apply_period_start: new Date('2026-11-26'), amount: 700, kind: 'OTHER', reason: 'b', status: 'PENDING', payroll_run_id: null } });
    await svc.bindPendingToLine(11, 9, db);
    expect(db.adjustments.map((a: Row) => [a.status, a.payroll_run_id])).toEqual([
      ['APPLIED', 11],
      ['PENDING', null],
    ]);
  });

  it("caps a recovery at what the month's pay allows and carries the rest", async () => {
    const db = fakeDb({ lines: [line(11)], runs: [NOV] });
    const { svc } = build(db);
    await db.payroll_adjustments.create({ data: { employee_id: 9, created_on_run_id: 10, apply_period_start: NOV_START, amount: -1500, kind: 'OTHER', reason: 'loan', status: 'PENDING', payroll_run_id: null, created_by: 'u' } });
    await svc.bindPendingToLine(11, 9, db);
    const [first, carry] = db.adjustments;
    expect(Number(first.amount)).toBe(-1000);
    expect(first.status).toBe('APPLIED');
    expect(Number(carry.amount)).toBe(-500);
    expect(carry).toEqual(expect.objectContaining({ status: 'PENDING', carried_from_id: first.id }));
    expect(carry.apply_period_start).toEqual(new Date('2026-11-26'));
  });

  it('never binds to a test run', async () => {
    const db = fakeDb({ lines: [line(11)], runs: [{ ...NOV, is_test: true }] });
    const { svc } = build(db);
    await db.payroll_adjustments.create({ data: { employee_id: 9, apply_period_start: NOV_START, amount: 500, kind: 'OTHER', reason: 'a', status: 'PENDING', payroll_run_id: null } });
    await svc.bindPendingToLine(11, 9, db);
    expect(db.adjustments[0].status).toBe('PENDING');
  });
});

describe('paying', () => {
  it('mark paid needs the salary to be paid first', async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc } = build(db);
    const adj = await svc.create(OCT, 9, { amount: 300, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr);
    await expect(svc.markPaid(OCT, 9, adj.id, hr)).rejects.toThrow(/Settle/);
  });

  it('mark paid on a paid line, then only a super admin undoes it', async () => {
    const db = fakeDb({ lines: [line(10, { disbursed_at: new Date() })], runs: [OCT] });
    const { svc } = build(db);
    const adj = await svc.create(OCT, 9, { amount: 300, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr);
    await svc.markPaid(OCT, 9, adj.id, hr);
    expect(db.adjustments[0]).toEqual(expect.objectContaining({ status: 'PAID', paid_with_line: false, paid_by: 'u-hr' }));
    await expect(svc.undoPaid(OCT, 9, adj.id, 'oops', hr)).rejects.toThrow(/super admin/);
    await svc.undoPaid(OCT, 9, adj.id, 'oops', admin);
    expect(db.adjustments[0]).toEqual(expect.objectContaining({ status: 'APPLIED', paid_at: null }));
  });

  it('payWithLine / unpayWithLine move only that line\'s adjustments', async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc } = build(db);
    await svc.create(OCT, 9, { amount: 300, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr);
    await db.payroll_adjustments.create({ data: { employee_id: 8, payroll_run_id: 10, apply_period_start: OCT.period_start, amount: 50, kind: 'OTHER', reason: 'y', status: 'APPLIED' } });
    const paidAt = new Date('2026-10-30');
    await svc.payWithLine(10, [9], paidAt, 'u-hr', db);
    expect(db.adjustments.map((a: Row) => a.status)).toEqual(['PAID', 'APPLIED']);
    expect(db.adjustments[0]).toEqual(expect.objectContaining({ paid_with_line: true, paid_at: paidAt }));
    await svc.unpayWithLine(10, 9, db);
    expect(db.adjustments[0]).toEqual(expect.objectContaining({ status: 'APPLIED', paid_with_line: false, paid_at: null }));
  });

  it('cancel and edit are refused once paid', async () => {
    const db = fakeDb({ lines: [line(10, { disbursed_at: new Date() })], runs: [OCT] });
    const { svc } = build(db);
    const adj = await svc.create(OCT, 9, { amount: 300, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr);
    await svc.markPaid(OCT, 9, adj.id, hr);
    await expect(svc.cancel(OCT, 9, adj.id, 'no', hr)).rejects.toThrow(/already paid/);
    await expect(svc.update(OCT, 9, adj.id, { amount: 10, edit_reason: 'x' } as any, hr)).rejects.toThrow(/no longer be changed/);
  });

  it('an NPD return keeps its amount: change it from Change NPD', async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc } = build(db);
    const adj = await svc.create(OCT, 9, { amount: 300, kind: 'NPD_RETURN', reason: 'x', apply_in: 'THIS_RUN' } as any, hr, { depositTransactionId: 77 });
    await expect(svc.update(OCT, 9, adj.id, { amount: 10, edit_reason: 'x' } as any, hr)).rejects.toThrow(/Change NPD/);
  });

  it('unbindFromRun sends unpaid adjustments back to waiting', async () => {
    const db = fakeDb({ lines: [line(10)], runs: [OCT] });
    const { svc } = build(db);
    await svc.create(OCT, 9, { amount: 300, kind: 'OTHER', reason: 'x', apply_in: 'THIS_RUN' } as any, hr);
    await svc.unbindFromRun(10, undefined, db);
    expect(db.adjustments[0]).toEqual(expect.objectContaining({ status: 'PENDING', payroll_run_id: null }));
    expect(db.adjustments[0].apply_period_start).toEqual(OCT.period_start);
  });
});
