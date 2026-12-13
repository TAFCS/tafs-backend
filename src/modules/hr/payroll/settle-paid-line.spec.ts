import { PayrollService } from './payroll.service';

// TAFSD-722: settling a line that's already paid edits the settlement
// (overtime, bonus, notes, payslip) but keeps the date it was paid, who paid
// it, and doesn't tell the employee they were paid a second time.

import { Prisma } from '@prisma/client';

jest.mock('../../../common/auth/super-admin', () => ({
  assertMayChangeEmployee: jest.fn(async () => undefined),
  isSuperAdmin: (u: any) => u?.role === 'SUPER_ADMIN',
}));

const user = { sub: 'u-now', username: 'now', role: 'SUPER_ADMIN' } as any;
const PAID_ON = new Date('2026-12-01T00:00:00Z');
const SETTLED_ON = new Date('2026-12-02T00:00:00Z');

function build(line: any) {
  const svc = Object.create(PayrollService.prototype) as any;
  const stored: { settlement?: any } = {};
  const tx = {
    lineUpdate: jest.fn(async ({ data }: any) => ({ ...line, ...data })),
    upsert: jest.fn(async (args: any) => {
      stored.settlement = { ...(line.payroll_settlements ?? {}), ...args.create, ...(line.payroll_settlements ? args.update : {}) };
      return stored.settlement;
    }),
    deleteMany: jest.fn(async (_args: any) => ({ count: 1 })),
  };
  svc.prisma = {
    payroll_runs: {
      findUnique: jest.fn(async () => ({
        id: 7,
        campus_id: 1,
        is_test: false,
        released_to_staff_at: new Date('2026-11-30'),
        period_start: new Date('2026-10-26'),
        period_end: new Date('2026-11-25'),
        campuses: { campus_name: 'Johar' },
      })),
    },
    // regeneratePayslip reads the line back with the settlement just written.
    payroll_run_lines: {
      findUnique: jest.fn(async () => ({ ...line, payroll_settlements: stored.settlement ?? line.payroll_settlements })),
      update: tx.lineUpdate,
    },
    payroll_settlements: {
      upsert: tx.upsert,
      deleteMany: tx.deleteMany,
      findUnique: jest.fn(async () => ({ payslip_pdf_url: null })),
      update: jest.fn(async () => ({ payslip_pdf_url: 'x.pdf' })),
    },
    payroll_adjustments: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  svc.canSeeRun = jest.fn(() => true);
  svc.payslipPdf = { generatePayslipPdf: jest.fn(async () => Buffer.from('')) };
  svc.storage = { upload: jest.fn(async () => 'x.pdf') };
  svc.auditLogs = { log: jest.fn() };
  svc.logger = { error: jest.fn() };
  svc.payrollNotice = jest.fn(async () => undefined);
  svc.deriveLineStatus = jest.fn(() => 'SETTLED');
  svc.getRun = jest.fn(async () => ({ id: 7 }));
  svc.adjustments = {
    payWithLine: jest.fn(async () => ({ count: 0 })),
    unpayWithLine: jest.fn(async () => ({ count: 0 })),
  };
  return { svc, tx };
}

const settled = {
  settled_at: SETTLED_ON,
  overtime_reward_amount: new Prisma.Decimal(0),
  cash_bonus_amount: new Prisma.Decimal(0),
  net_paid: new Prisma.Decimal(1000),
  settlement_notes: 'first',
};

const baseLine = {
  id: 55,
  employee_id: 9,
  finalized_at: new Date('2026-11-28'),
  net_pay: 1000,
  total_overtime_minutes: 120,
  overtime_days: 2,
  disbursement_notes: 'first',
  employee_profiles: { full_name: 'Murtaza', employee_code: 'GEJ-03-00591', job_title: null, user_id: 'emp-user' },
};

describe('settleLine', () => {
  it('first settle stamps the paid date, writes the settlement and notifies', async () => {
    const { svc, tx } = build({ ...baseLine, disbursed_at: null, disbursed_by: null, payroll_settlements: null });
    await svc.settleLine(7, 9, { notes: 'cash' }, user);
    const lineData = (tx.lineUpdate.mock.calls as any[])[0][0].data;
    expect(lineData.disbursed_at).toBeInstanceOf(Date);
    expect(lineData.disbursed_by).toBe('u-now');
    expect(tx.upsert.mock.calls[0][0].update).toEqual(expect.objectContaining({ settled_by: 'u-now' }));
    expect(svc.auditLogs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'SETTLED' }));
    expect(svc.payrollNotice).toHaveBeenCalledWith('settled', 9, 'emp-user', expect.any(String), 7);
  });

  it('on a line paid by Disburse All, keeps its paid date and records the settlement on that date', async () => {
    const { svc, tx } = build({ ...baseLine, disbursed_at: PAID_ON, disbursed_by: 'u-old', payroll_settlements: null });
    await svc.settleLine(7, 9, { disbursed_at: '2026-12-10', overtime: { rate_type: 'PER_HOUR', rate_amount: 100 } }, user);
    const lineData = (tx.lineUpdate.mock.calls as any[])[0][0].data;
    expect(lineData).not.toHaveProperty('disbursed_at');
    expect(lineData).not.toHaveProperty('disbursed_by');
    expect(lineData.disbursement_notes).toBe('first');
    // A Disburse All line has no settlement yet: it's created, dated when the line was paid.
    expect(tx.upsert.mock.calls[0][0].create).toEqual(expect.objectContaining({ settled_at: PAID_ON }));
    expect(svc.auditLogs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'SETTLEMENT_ADDED' }));
    expect(svc.payrollNotice).not.toHaveBeenCalled();
  });

  it('editing a settled line changes the amounts but not who settled it or when', async () => {
    const { svc, tx } = build({
      ...baseLine,
      disbursed_at: PAID_ON,
      disbursed_by: 'u-old',
      payroll_settlements: settled,
    });
    await svc.settleLine(7, 9, { cash_bonus_amount: 500, notes: 'fixed bonus', edit_reason: 'bonus was missed' }, user);
    const update = tx.upsert.mock.calls[0][0].update;
    expect(update).not.toHaveProperty('settled_at');
    expect(update).not.toHaveProperty('settled_by');
    expect(Number(update.cash_bonus_amount)).toBe(500);
    expect(update.settlement_notes).toBe('fixed bonus');
    expect((tx.lineUpdate.mock.calls as any[])[0][0].data).toEqual({ disbursement_notes: 'fixed bonus' });
    expect(svc.payrollNotice).not.toHaveBeenCalled();
  });

  it('a correction to a settled line needs a reason', async () => {
    const { svc, tx } = build({ ...baseLine, disbursed_at: PAID_ON, disbursed_by: 'u-old', payroll_settlements: settled });
    await expect(svc.settleLine(7, 9, { notes: 'x', edit_reason: '   ' }, user)).rejects.toThrow(/reason/);
    expect(tx.upsert).not.toHaveBeenCalled();
  });

  it('a correction logs old → new amounts and the reason, and stamps the payslip Revised', async () => {
    const { svc } = build({ ...baseLine, disbursed_at: PAID_ON, disbursed_by: 'u-old', payroll_settlements: settled });
    await svc.settleLine(
      7,
      9,
      { overtime: { rate_type: 'PER_HOUR', rate_amount: 100 }, notes: 'first', edit_reason: 'overtime was left out' },
      user,
    );
    const entry = svc.auditLogs.log.mock.calls[0][0];
    expect(entry.action).toBe('SETTLEMENT_EDITED');
    expect(entry.note).toContain('Overtime reward 0.00 → 200.00.');
    expect(entry.note).toContain('Total paid 1000.00 → 1200.00.');
    expect(entry.note).toContain('Reason: overtime was left out');
    expect(entry.note).not.toContain('Notes changed');
    expect(svc.payslipPdf.generatePayslipPdf).toHaveBeenCalledWith(expect.objectContaining({ revisedOn: expect.any(String) }));
  });

  it('TAFSD-726: a first settlement pays the line adjustments with it; a correction does not', async () => {
    const first = build({ ...baseLine, disbursed_at: null, disbursed_by: null, payroll_settlements: null });
    await first.svc.settleLine(7, 9, {}, user);
    expect(first.svc.adjustments.payWithLine).toHaveBeenCalledWith(7, [9], expect.any(Date), 'u-now');
    const again = build({ ...baseLine, disbursed_at: PAID_ON, disbursed_by: 'u-old', payroll_settlements: settled });
    await again.svc.settleLine(7, 9, { edit_reason: 'fix' }, user);
    expect(again.svc.adjustments.payWithLine).not.toHaveBeenCalled();
  });

  it('a first settlement is not stamped Revised', async () => {
    const { svc } = build({ ...baseLine, disbursed_at: null, disbursed_by: null, payroll_settlements: null });
    await svc.settleLine(7, 9, {}, user);
    expect(svc.payslipPdf.generatePayslipPdf).toHaveBeenCalledWith(expect.objectContaining({ revisedOn: undefined }));
  });
});

describe('undoPayment', () => {
  it('is refused for anyone but a super admin', async () => {
    const { svc, tx } = build({ ...baseLine, disbursed_at: PAID_ON, payroll_settlements: settled });
    await expect(svc.undoPayment(7, 9, { reason: 'wrong person' }, { ...user, role: 'HR_MANAGER' })).rejects.toThrow(/super admin/);
    expect(tx.lineUpdate).not.toHaveBeenCalled();
  });

  it('needs a reason', async () => {
    const { svc } = build({ ...baseLine, disbursed_at: PAID_ON, payroll_settlements: settled });
    await expect(svc.undoPayment(7, 9, { reason: '  ' }, user)).rejects.toThrow(/reason/);
  });

  it('refuses a line that is not paid', async () => {
    const { svc } = build({ ...baseLine, disbursed_at: null, payroll_settlements: null });
    await expect(svc.undoPayment(7, 9, { reason: 'oops' }, user)).rejects.toThrow(/not marked as paid/);
  });

  it('clears the payment, removes the settlement and logs what was undone', async () => {
    const { svc, tx } = build({ ...baseLine, disbursed_at: PAID_ON, disbursed_by: 'u-old', payroll_settlements: settled });
    await svc.undoPayment(7, 9, { reason: 'Disburse All caught him' }, user);
    expect((tx.deleteMany.mock.calls as any[])[0][0]).toEqual({ where: { payroll_run_line_id: 55 } });
    expect((tx.lineUpdate.mock.calls as any[])[0][0].data).toEqual({ disbursed_at: null, disbursed_by: null, disbursement_notes: null });
    const entry = svc.auditLogs.log.mock.calls[0][0];
    expect(entry.action).toBe('PAYMENT_UNDONE');
    expect(entry.note).toContain('Was paid 2026-12-01');
    expect(entry.note).toContain('total paid 1000.00');
    expect(entry.note).toContain('Reason: Disburse All caught him');
    expect(svc.adjustments.unpayWithLine).toHaveBeenCalledWith(7, 9);
  });
});
