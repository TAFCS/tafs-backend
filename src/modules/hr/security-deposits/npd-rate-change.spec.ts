import { Prisma } from '@prisma/client';
import { SecurityDepositsService } from './security-deposits.service';

// TAFSD-727: change the NPD rate partway through. Salary 40,000, NPD target
// 40,000 at 25% (10,000 a month), Aug and Sep collected; changed to 4,000.

jest.mock('../../../common/auth/super-admin', () => ({
  assertMayChangeEmployee: jest.fn(async () => undefined),
  isSuperAdmin: () => true,
}));

const user = { sub: 'u1', username: 'admin', role: 'SUPER_ADMIN' } as any;
const D = (n: number) => new Prisma.Decimal(n);
const OCT_RUN = { id: 10, period_start: new Date('2026-09-26'), period_end: new Date('2026-10-25'), is_test: false };

function build(opts: { lineState: 'DRAFT' | 'FINALIZED' | 'PAID'; octCollected?: number }) {
  const plan: any = {
    id: 1,
    employee_id: 9,
    total_amount: D(40000),
    recovered_amount: D(20000 + (opts.octCollected ?? 0)),
    refunded_amount: D(0),
    forfeited_amount: D(0),
    carried_forward_amount: D(0),
    installment_amount: D(10000),
    installment_schedule: opts.octCollected ? [10000] : [10000, 10000],
    status: 'ACTIVE',
    start_period_start: new Date('2026-07-26'),
  };
  const line = {
    id: 500,
    payroll_run_id: 10,
    employee_id: 9,
    finalized_at: opts.lineState === 'DRAFT' ? null : new Date('2026-10-27'),
    disbursed_at: opts.lineState === 'PAID' ? new Date('2026-10-28') : null,
    payroll_runs: OCT_RUN,
  };
  const txns: any[] = [
    { id: 1, type: 'DEDUCTION', amount: D(10000), payroll_run_line_id: 300, payroll_run_line: { payroll_runs: { period_start: new Date('2026-07-26') } } },
    { id: 2, type: 'DEDUCTION', amount: D(10000), payroll_run_line_id: 400, payroll_run_line: { payroll_runs: { period_start: new Date('2026-08-26') } } },
  ];
  if (opts.octCollected) {
    txns.push({ id: 3, type: 'DEDUCTION', amount: D(opts.octCollected), payroll_run_line_id: 500, payroll_run_line: { payroll_runs: { period_start: OCT_RUN.period_start } } });
  }

  const svc = Object.create(SecurityDepositsService.prototype) as any;
  const createdTxns: any[] = [];
  const planUpdates: any[] = [];
  const db: any = {
    employee_security_deposits: {
      findFirst: jest.fn(async () => plan),
      findUniqueOrThrow: jest.fn(async () => plan),
      update: jest.fn(async ({ data }: any) => {
        planUpdates.push(data);
        Object.assign(plan, data);
        return plan;
      }),
    },
    employee_security_deposit_transactions: {
      findMany: jest.fn(async () => txns),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: 99, ...data };
        createdTxns.push(row);
        return row;
      }),
    },
    payroll_run_lines: {
      findUnique: jest.fn(async () => line),
      findFirst: jest.fn(async () => line),
    },
  };
  db.$transaction = jest.fn(async (fn: any) => fn(db));
  svc.prisma = db;
  svc.auditLogs = { log: jest.fn() };
  svc.assertEmployee = jest.fn(async () => undefined);
  svc.lockEmployeePlans = jest.fn(async () => undefined);
  svc.recapOpenDraftLines = jest.fn(async () => undefined);
  svc.applySnapshotToLine = jest.fn(async () => undefined);
  svc.commitLineDeduction = jest.fn(async () => undefined);
  // Reversing October's posting: take it back off the plan.
  svc.reverseDeductionRow = jest.fn(async (row: any) => {
    plan.recovered_amount = plan.recovered_amount.minus(row.amount);
  });
  svc.payrollAdjustments = { create: jest.fn(async () => ({ id: 1 })) };
  return { svc, plan, createdTxns, planUpdates };
}

describe('previewRateChange', () => {
  it('October still a draft: 12,000 over-collected; keep = 5 months, give back = 8 months', async () => {
    const { svc } = build({ lineState: 'DRAFT' });
    const p = await svc.previewRateChange(9, { run_id: 10, new_monthly: 4000 }, user);
    expect(p.over_collected).toBe(12000);
    expect(p.should_have_collected).toBe(8000);
    expect(p.keep).toEqual({ remaining: 20000, months: 5, schedule: [4000, 4000, 4000, 4000, 4000] });
    expect(p.give_back.remaining).toBe(32000);
    expect(p.give_back.months).toBe(8);
    expect(p.line_state).toBe('DRAFT');
  });

  it("October finalized (not paid): its 10,000 is redone at the new rate, so it isn't counted as over", async () => {
    const { svc } = build({ lineState: 'FINALIZED', octCollected: 10000 });
    const p = await svc.previewRateChange(9, { run_id: 10, new_monthly: 4000 }, user);
    expect(p.over_collected).toBe(12000);
    expect(p.collected_total).toBe(20000);
  });

  it('October paid at 10,000: it counts, so 18,000 is over', async () => {
    const { svc } = build({ lineState: 'PAID', octCollected: 10000 });
    const p = await svc.previewRateChange(9, { run_id: 10, new_monthly: 4000 }, user);
    expect(p.over_collected).toBe(18000);
    expect(p.keep.remaining).toBe(10000);
  });

  it('the last month takes what does not divide evenly', async () => {
    const { svc } = build({ lineState: 'DRAFT' });
    const p = await svc.previewRateChange(9, { run_id: 10, new_monthly: 3000 }, user);
    expect(p.keep.schedule).toEqual([3000, 3000, 3000, 3000, 3000, 3000, 2000]);
  });
});

describe('changeRate', () => {
  it('KEEP: no return, the rest at the new rate', async () => {
    const { svc, plan, createdTxns } = build({ lineState: 'DRAFT' });
    await svc.changeRate(9, { run_id: 10, new_monthly: 4000, excess: 'KEEP', reason: 'asked' }, user);
    expect(createdTxns).toHaveLength(0);
    expect(plan.installment_schedule).toEqual([4000, 4000, 4000, 4000, 4000]);
    expect(Number(plan.recovered_amount)).toBe(20000);
    expect(svc.payrollAdjustments.create).not.toHaveBeenCalled();
    expect(svc.recapOpenDraftLines).toHaveBeenCalled();
  });

  it('RETURN_NEXT_RUN: posts a RETURN, re-collects it later, and carries +12,000 to next payroll', async () => {
    const { svc, plan, createdTxns } = build({ lineState: 'DRAFT' });
    await svc.changeRate(9, { run_id: 10, new_monthly: 4000, excess: 'RETURN_NEXT_RUN', reason: 'asked' }, user);
    expect(createdTxns[0]).toEqual(expect.objectContaining({ type: 'RETURN' }));
    expect(Number(createdTxns[0].amount)).toBe(12000);
    expect(Number(plan.recovered_amount)).toBe(8000);
    expect(plan.installment_schedule).toEqual(Array(8).fill(4000));
    expect(svc.payrollAdjustments.create).toHaveBeenCalledWith(
      expect.objectContaining({ id: 10 }),
      9,
      expect.objectContaining({ amount: 12000, kind: 'NPD_RETURN', apply_in: 'NEXT_RUN' }),
      user,
      expect.objectContaining({ depositTransactionId: 99 }),
    );
  });

  it('a finalized October is reversed, re-snapshotted and re-posted at the new rate', async () => {
    const { svc } = build({ lineState: 'FINALIZED', octCollected: 10000 });
    await svc.changeRate(9, { run_id: 10, new_monthly: 4000, excess: 'RETURN_THIS_RUN', reason: 'asked' }, user);
    expect(svc.reverseDeductionRow).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }), expect.anything(), 'unfinalize');
    expect(svc.applySnapshotToLine).toHaveBeenCalledWith(10, 9, expect.anything());
    expect(svc.commitLineDeduction).toHaveBeenCalledWith(500, 'u1', expect.anything());
    expect(svc.payrollAdjustments.create.mock.calls[0][2]).toEqual(expect.objectContaining({ amount: 12000, apply_in: 'THIS_RUN' }));
  });

  it('a paid October is left alone; its excess is part of what goes back', async () => {
    const { svc } = build({ lineState: 'PAID', octCollected: 10000 });
    await svc.changeRate(9, { run_id: 10, new_monthly: 4000, excess: 'RETURN_THIS_RUN', reason: 'asked' }, user);
    expect(svc.reverseDeductionRow).not.toHaveBeenCalled();
    expect(svc.commitLineDeduction).not.toHaveBeenCalled();
    expect(svc.payrollAdjustments.create.mock.calls[0][2].amount).toBe(18000);
  });

  // TAFSD-742: the extra was already sent back by IBFT.
  it('a give-back already sent outside payroll is recorded as paid, for the amount actually sent', async () => {
    const { svc, plan, createdTxns } = build({ lineState: 'PAID', octCollected: 10000 });
    const paid_outside = { paid_on: '2026-11-05', paid_via: 'IBFT', reference: 'TX-1' } as any;
    await svc.changeRate(
      9,
      { run_id: 10, new_monthly: 4000, excess: 'RETURN_THIS_RUN', return_amount: 15000, paid_outside, reason: 'sent by IBFT' },
      user,
    );
    // 18,000 over; 15,000 sent back, 3,000 stays in the deposit.
    expect(Number(createdTxns[0].amount)).toBe(15000);
    expect(Number(plan.recovered_amount)).toBe(30000 - 15000);
    expect(svc.payrollAdjustments.create.mock.calls[0][2]).toEqual(
      expect.objectContaining({ amount: 15000, apply_in: 'THIS_RUN', paid_outside }),
    );
  });

  it('refuses giving back more than was over-collected, or recording it outside payroll for next month', async () => {
    const over = build({ lineState: 'PAID', octCollected: 10000 });
    await expect(
      over.svc.changeRate(9, { run_id: 10, new_monthly: 4000, excess: 'RETURN_THIS_RUN', return_amount: 18000.01, reason: 'x' }, user),
    ).rejects.toThrow(/at most/);
    const next = build({ lineState: 'PAID', octCollected: 10000 });
    await expect(
      next.svc.changeRate(
        9,
        { run_id: 10, new_monthly: 4000, excess: 'RETURN_NEXT_RUN', paid_outside: { paid_on: '2026-11-05', paid_via: 'IBFT' } as any, reason: 'x' },
        user,
      ),
    ).rejects.toThrow(/this payroll/);
    expect(next.createdTxns).toHaveLength(0);
  });
});

// TAFSD-743: the remaining months set by hand.
describe('Change NPD with months set by hand', () => {
  it('preview names the cycle the first remaining month is for', async () => {
    const draft = await build({ lineState: 'DRAFT' }).svc.previewRateChange(9, { run_id: 10, new_monthly: 4000 }, user);
    expect(draft.first_cycle_start).toBe('2026-09-26');
    // A finalized October is redone, so October is still the first month.
    const fin = await build({ lineState: 'FINALIZED', octCollected: 10000 }).svc.previewRateChange(9, { run_id: 10, new_monthly: 4000 }, user);
    expect(fin.first_cycle_start).toBe('2026-09-26');
    const paid = await build({ lineState: 'PAID', octCollected: 10000 }).svc.previewRateChange(9, { run_id: 10, new_monthly: 4000 }, user);
    expect(paid.first_cycle_start).toBe('2026-10-26');
  });

  it('KEEP: the plan takes the months as given, skips included', async () => {
    const { svc, plan } = build({ lineState: 'DRAFT' });
    await svc.changeRate(9, { run_id: 10, new_monthly: 4000, excess: 'KEEP', schedule: [0, 10000, 10000], reason: 'asked' }, user);
    expect(plan.installment_schedule).toEqual([0, 10000, 10000]);
    expect(plan.installment_count).toBe(3);
    expect(Number(plan.installment_amount)).toBe(0);
  });

  it('giving back: the months must cover what goes back too', async () => {
    const { svc, plan } = build({ lineState: 'DRAFT' });
    await svc.changeRate(
      9,
      { run_id: 10, new_monthly: 4000, excess: 'RETURN_NEXT_RUN', schedule: [4000, 4000, 8000, 8000, 8000], reason: 'asked' },
      user,
    );
    expect(Number(plan.recovered_amount)).toBe(8000);
    expect(plan.installment_schedule).toEqual([4000, 4000, 8000, 8000, 8000]);
  });

  it('refuses months that do not add up to what is left, and changes nothing', async () => {
    const { svc, createdTxns, planUpdates } = build({ lineState: 'DRAFT' });
    await expect(
      svc.changeRate(9, { run_id: 10, new_monthly: 4000, excess: 'KEEP', schedule: [4000, 4000], reason: 'asked' }, user),
    ).rejects.toThrow(/add up to the remaining balance of 20000.00/);
    expect(createdTxns).toHaveLength(0);
    expect(planUpdates).toHaveLength(0);
  });
});

describe('reverseReturn', () => {
  function forReturn(laterEntries: number) {
    const svc = Object.create(SecurityDepositsService.prototype) as any;
    const plan: any = {
      id: 1,
      employee_id: 9,
      total_amount: D(40000),
      recovered_amount: D(8000),
      refunded_amount: D(0),
      forfeited_amount: D(0),
      carried_forward_amount: D(0),
      installment_amount: D(4000),
      installment_schedule: Array(8).fill(4000),
    };
    const tx: any = {
      employee_security_deposit_transactions: {
        findUnique: jest.fn(async () => ({ id: 99, deposit_id: 1, type: 'RETURN', amount: D(12000) })),
        count: jest.fn(async () => laterEntries),
        delete: jest.fn(async () => ({})),
      },
      employee_security_deposits: {
        findUniqueOrThrow: jest.fn(async () => plan),
        update: jest.fn(async ({ data }: any) => Object.assign(plan, data)),
      },
    };
    svc.lockEmployeePlans = jest.fn(async () => undefined);
    svc.recapOpenDraftLines = jest.fn(async () => undefined);
    return { svc, plan, tx };
  }

  it('puts the money back in the deposit and trims the months it added', async () => {
    const { svc, plan, tx } = forReturn(0);
    await svc.reverseReturn(99, tx);
    expect(Number(plan.recovered_amount)).toBe(20000);
    expect(plan.installment_schedule).toEqual(Array(5).fill(4000));
    expect(tx.employee_security_deposit_transactions.delete).toHaveBeenCalled();
  });

  it('refuses when something was posted after it', async () => {
    const { svc, tx } = forReturn(1);
    await expect(svc.reverseReturn(99, tx)).rejects.toThrow(/later entries/);
  });
});
