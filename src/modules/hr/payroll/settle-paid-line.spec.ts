import { PayrollService } from './payroll.service';

// TAFSD-722: settling a line that's already paid edits the settlement
// (overtime, bonus, notes, payslip) but keeps the date it was paid, who paid
// it, and doesn't tell the employee they were paid a second time.

jest.mock('../../../common/auth/super-admin', () => ({
  assertMayChangeEmployee: jest.fn(async () => undefined),
}));

const user = { sub: 'u-now', username: 'now', role: 'SUPER_ADMIN' } as any;
const PAID_ON = new Date('2026-12-01T00:00:00Z');
const SETTLED_ON = new Date('2026-12-02T00:00:00Z');

function build(line: any) {
  const svc = Object.create(PayrollService.prototype) as any;
  const tx = {
    lineUpdate: jest.fn(async ({ data }: any) => ({ ...line, ...data })),
    upsert: jest.fn(async () => ({})),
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
    payroll_run_lines: { findUnique: jest.fn(async () => line), update: tx.lineUpdate },
    payroll_settlements: {
      upsert: tx.upsert,
      findUnique: jest.fn(async () => ({ payslip_pdf_url: null })),
      update: jest.fn(async () => ({ payslip_pdf_url: 'x.pdf' })),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  svc.canSeeRun = jest.fn(() => true);
  svc.payslipPdf = { generatePayslipPdf: jest.fn(async () => Buffer.from('')) };
  svc.storage = { upload: jest.fn(async () => 'x.pdf') };
  svc.auditLogs = { log: jest.fn() };
  svc.logger = { error: jest.fn() };
  svc.payrollNotice = jest.fn(async () => undefined);
  svc.deriveLineStatus = jest.fn(() => 'SETTLED');
  return { svc, tx };
}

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
    const lineData = tx.lineUpdate.mock.calls[0][0].data;
    expect(lineData.disbursed_at).toBeInstanceOf(Date);
    expect(lineData.disbursed_by).toBe('u-now');
    expect(tx.upsert.mock.calls[0][0].update).toEqual(expect.objectContaining({ settled_by: 'u-now' }));
    expect(svc.auditLogs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'SETTLED' }));
    expect(svc.payrollNotice).toHaveBeenCalledWith('settled', 9, 'emp-user', expect.any(String), 7);
  });

  it('on a line paid by Disburse All, keeps its paid date and records the settlement on that date', async () => {
    const { svc, tx } = build({ ...baseLine, disbursed_at: PAID_ON, disbursed_by: 'u-old', payroll_settlements: null });
    await svc.settleLine(7, 9, { disbursed_at: '2026-12-10', overtime: { rate_type: 'PER_HOUR', rate_amount: 100 } }, user);
    const lineData = tx.lineUpdate.mock.calls[0][0].data;
    expect(lineData).not.toHaveProperty('disbursed_at');
    expect(lineData).not.toHaveProperty('disbursed_by');
    expect(lineData.disbursement_notes).toBe('first');
    // A Disburse All line has no settlement yet: it's created, dated when the line was paid.
    expect(tx.upsert.mock.calls[0][0].create).toEqual(expect.objectContaining({ settled_at: PAID_ON }));
    expect(svc.auditLogs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'SETTLEMENT_EDITED' }));
    expect(svc.payrollNotice).not.toHaveBeenCalled();
  });

  it('editing a settled line changes the amounts but not who settled it or when', async () => {
    const { svc, tx } = build({
      ...baseLine,
      disbursed_at: PAID_ON,
      disbursed_by: 'u-old',
      payroll_settlements: { settled_at: SETTLED_ON },
    });
    await svc.settleLine(7, 9, { cash_bonus_amount: 500, notes: 'fixed bonus' }, user);
    const update = tx.upsert.mock.calls[0][0].update;
    expect(update).not.toHaveProperty('settled_at');
    expect(update).not.toHaveProperty('settled_by');
    expect(Number(update.cash_bonus_amount)).toBe(500);
    expect(update.settlement_notes).toBe('fixed bonus');
    expect(tx.lineUpdate.mock.calls[0][0].data).toEqual({ disbursement_notes: 'fixed bonus' });
    expect(svc.payrollNotice).not.toHaveBeenCalled();
  });
});
