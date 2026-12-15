import { Prisma } from '@prisma/client';
import { PayrollService } from './payroll.service';
import { PayrollAdjustmentsService } from './payroll-adjustments.service';
import { componentsOf, correctionDifference, describeCorrection, parseCorrection } from './line-correction.util';

// TAFSD-745: correct a finalized (or paid) line's attendance deductions as an
// adjustment, without un-finalizing it. Finalized: absence 6,451.61 and break
// 65.65; letting the break off and one absent day off is worked out again.

jest.mock('../../../common/auth/super-admin', () => ({
  assertMayChangeEmployee: jest.fn(async () => undefined),
  isSuperAdmin: (u: any) => u?.role === 'SUPER_ADMIN',
}));

const user = { sub: 'u1', username: 'admin', role: 'SUPER_ADMIN' } as any;
const D = (n: number) => new Prisma.Decimal(n);
const RUN = { id: 101, campus_id: 1, period_start: new Date('2026-10-26'), period_end: new Date('2026-11-25'), is_test: false };
const NO_WAIVERS = { types: [], days: {}, reasons: {} };

const finalizedLine = (extra: Record<string, any> = {}) => ({
  id: 5882,
  payroll_run_id: 101,
  employee_id: 424,
  finalized_at: new Date('2026-12-14'),
  disbursed_at: new Date('2026-12-14'),
  full_pay_override: false,
  eobi_waived: false,
  sessi_waived: false,
  income_tax_waived: false,
  deduction_waivers: NO_WAIVERS,
  absence_deduction: D(6451.61),
  half_day_deduction: D(0),
  late_deduction: D(946.24),
  early_leave_deduction: D(1749.86),
  break_deduction: D(65.65),
  ...extra,
});

/** What attendance gives today for the waivers asked: break and one absent day off when both are let off. */
function computeFor(waivers: any) {
  const breakOff = waivers?.types?.includes('BREAK');
  const dayOff = waivers?.days?.['2026-11-03']?.includes('ABSENCE');
  return {
    employee_id: 424,
    daily_breakdown: [],
    scheduled_working_days: 26,
    present_days: 21,
    late_days: 6,
    half_days: 0,
    absent_days: 5,
    excused_days: 0,
    unpaid_leave_days: 0,
    unresolved_days: 0,
    total_break_minutes: 29,
    total_late_minutes: 0,
    total_early_leave_minutes: 0,
    absence_deduction: D(dayOff ? 5161.29 : 6451.61),
    half_day_deduction: D(0),
    late_deduction: D(946.24),
    early_leave_deduction: D(1749.86),
    break_deduction: D(breakOff ? 0 : 65.65),
  };
}

function build(opts: { line?: Record<string, any>; latest?: Record<string, any> | null } = {}) {
  const line = finalizedLine(opts.line);
  const created: any[] = [];
  let latest: any = opts.latest ?? null;
  const svc = Object.create(PayrollService.prototype) as any;
  const db: any = {
    payroll_runs: { findUnique: jest.fn(async () => RUN) },
    payroll_run_lines: { findUnique: jest.fn(async () => line) },
    employee_profiles: { findFirst: jest.fn(async () => ({ id: 424 })) },
    $queryRaw: jest.fn(async () => []),
  };
  db.$transaction = jest.fn(async (fn: any) => fn(db));
  svc.prisma = db;
  svc.employeeLineSelect = {};
  svc.canSeeRun = () => true;
  svc.getRun = jest.fn(async () => ({ id: 101 }));
  svc.regeneratePayslip = jest.fn(async () => undefined);
  svc.auditLogs = { log: jest.fn() };
  svc.computeEmployeeLinesForRange = jest.fn(async (_e: any, _c: any, _s: any, _en: any, _fp: any, waivers: Map<number, any>) => [
    computeFor(waivers.get(424)?.deductions),
  ]);
  svc.adjustments = {
    latestCorrection: jest.fn(async () => latest),
    countCorrections: jest.fn(async () => (latest ? 1 : 0)),
    create: jest.fn(async (_run: any, _emp: number, dto: any, _u: any, o: any) => {
      const row = { id: 50 + created.length, ...dto, correction: o.correction };
      created.push(row);
      latest = row;
      return row;
    }),
  };
  return { svc, created, db };
}

const BREAK_AND_DAY = { types: ['BREAK'], days: { '2026-11-03': ['ABSENCE'] }, reasons: { '2026-11-03': 'was on duty' } };

describe('line-correction util', () => {
  it('positive difference when deductions go down, and names only what changed', () => {
    const before = componentsOf(finalizedLine());
    const after = componentsOf(computeFor(BREAK_AND_DAY));
    expect(Number(correctionDifference(before, after))).toBe(1355.97);
    expect(describeCorrection(before, after)).toBe('Absence 6451.61 → 5161.29; Break 65.65 → 0.00');
  });

  it('reads a stored correction back, and ignores anything that is not one', () => {
    expect(parseCorrection(null)).toBeNull();
    expect(parseCorrection({ waivers: BREAK_AND_DAY })).toBeNull();
    const back = parseCorrection({ waivers: BREAK_AND_DAY, components: { break_deduction: '0', absence_deduction: 5161.29 } });
    expect(back?.components.break_deduction).toBe(0);
    expect(back?.components.absence_deduction).toBe(5161.29);
    expect(back?.waivers.types).toEqual(['BREAK']);
  });
});

describe('previewLineCorrection', () => {
  it('compares with the finalized line when nothing was corrected yet', async () => {
    const { svc } = build();
    const p = await svc.previewLineCorrection(101, 424, { waivers: BREAK_AND_DAY }, user);
    expect(p.current.correction_id).toBeNull();
    expect(p.current.total).toBe(9213.36);
    expect(p.proposed.total).toBe(7857.39);
    expect(p.difference).toBe(1355.97);
    expect(p.line_paid).toBe(true);
    expect(p.attendance.break_deduction).toBe(0);
  });

  it('measures from the latest correction, so the same let-off is not counted twice', async () => {
    const { svc } = build({
      latest: { id: 7, correction: { waivers: BREAK_AND_DAY, components: componentsOf(computeFor(BREAK_AND_DAY)) } },
    });
    const same = await svc.previewLineCorrection(101, 424, {}, user);
    expect(same.difference).toBe(0);
    // Taking the day's let-off back recovers it.
    const back = await svc.previewLineCorrection(101, 424, { waivers: { types: ['BREAK'], days: {}, reasons: {} } }, user);
    expect(back.difference).toBe(-1290.32);
  });

  it('refuses a line that is not finalized, and days outside the cycle', async () => {
    await expect(build({ line: { finalized_at: null } }).svc.previewLineCorrection(101, 424, {}, user)).rejects.toThrow(/isn't finalized/);
    await expect(
      build().svc.previewLineCorrection(101, 424, { waivers: { types: [], days: { '2026-12-01': ['ABSENCE'] } } }, user),
    ).rejects.toThrow(/not in this payroll cycle/);
  });
});

describe('recordLineCorrection', () => {
  const body = { waivers: BREAK_AND_DAY, expected_amount: 1355.97, reason: 'False break and on-duty day', apply_in: 'NEXT_RUN' as const };

  it('records the difference as a correction, with what it was worked out from, and leaves the line alone', async () => {
    const { svc, created, db } = build();
    await svc.recordLineCorrection(101, 424, body, user);
    expect(created).toHaveLength(1);
    expect(created[0]).toEqual(
      expect.objectContaining({ amount: 1355.97, kind: 'DEDUCTION_CORRECTION', apply_in: 'NEXT_RUN' }),
    );
    expect(created[0].reason).toMatch(/Absence 6451.61 → 5161.29; Break 65.65 → 0.00/);
    expect(created[0].correction.components.break_deduction).toBe(0);
    expect(created[0].correction.waivers.days['2026-11-03']).toEqual(['ABSENCE']);
    expect(db.payroll_run_lines.update).toBeUndefined();
    expect(svc.regeneratePayslip).not.toHaveBeenCalled();
  });

  it('refuses when nothing changed, or when the difference is not what was shown', async () => {
    await expect(build().svc.recordLineCorrection(101, 424, { ...body, waivers: NO_WAIVERS }, user)).rejects.toThrow(/Nothing to record/);
    await expect(build().svc.recordLineCorrection(101, 424, { ...body, expected_amount: 65.65 }, user)).rejects.toThrow(
      /difference is now 1355.97, not 65.65/,
    );
  });

  it('refuses when another correction was recorded meanwhile', async () => {
    const { svc } = build();
    let calls = 0;
    svc.adjustments.latestCorrection = jest.fn(async () => (calls++ === 0 ? null : { id: 99, correction: null }));
    await expect(svc.recordLineCorrection(101, 424, body, user)).rejects.toThrow(/meanwhile/);
  });

  it('already paid outside payroll: the payslip is redone', async () => {
    const { svc } = build();
    await svc.recordLineCorrection(
      101,
      424,
      { ...body, apply_in: 'THIS_RUN', paid_outside: { paid_on: '2026-12-10', paid_via: 'IBFT' } },
      user,
    );
    expect(svc.regeneratePayslip).toHaveBeenCalledWith(101, 424, user, true);
  });
});

describe('un-finalizing a corrected line', () => {
  it('is refused while corrections are live', async () => {
    const svc = Object.create(PayrollService.prototype) as any;
    svc.adjustments = { countCorrections: jest.fn(async () => 1) };
    svc.securityDeposits = { reverseLineDeduction: jest.fn() };
    await expect(svc.unfinalizeLineTx(101, { id: 5882, employee_id: 424 }, {})).rejects.toThrow(/corrections recorded as adjustments/);
    expect(svc.adjustments.countCorrections).toHaveBeenCalledWith(101, 424, {});
    expect(svc.securityDeposits.reverseLineDeduction).not.toHaveBeenCalled();
  });
});

describe('PayrollAdjustmentsService and corrections', () => {
  const RUN_REF = { id: 101, period_start: RUN.period_start, period_end: RUN.period_end, is_test: false };
  const correction = { waivers: NO_WAIVERS, components: componentsOf(finalizedLine()) };

  function adjustments(rows: any[]) {
    const db: any = {
      payroll_adjustments: {
        findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
        findFirst: jest.fn(async ({ where }: any) =>
          rows.find((r) => r.correction !== null && r.status !== 'CANCELLED' && r.id > (where.id?.gt ?? -1)) ?? null,
        ),
        update: jest.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data)),
      },
    };
    return new PayrollAdjustmentsService(db, { log: jest.fn() } as any);
  }
  const row = (id: number, extra: Record<string, any> = {}) => ({
    id,
    employee_id: 424,
    payroll_run_id: 101,
    created_on_run_id: 101,
    amount: D(100),
    kind: 'DEDUCTION_CORRECTION',
    reason: 'r',
    status: 'APPLIED',
    deposit_transaction_id: null,
    correction,
    ...extra,
  });

  it("a correction's amount and type can't be edited, only its reason", async () => {
    const svc = adjustments([row(1)]);
    await expect(svc.update(RUN_REF, 424, 1, { amount: 200, edit_reason: 'x' } as any, user)).rejects.toThrow(/worked out from attendance/);
    await expect(svc.update(RUN_REF, 424, 1, { kind: 'OTHER', edit_reason: 'x' } as any, user)).rejects.toThrow(/worked out from attendance/);
    await expect(svc.update(RUN_REF, 424, 1, { reason: 'better reason', edit_reason: 'x' } as any, user)).resolves.toEqual(
      expect.objectContaining({ reason: 'better reason' }),
    );
  });

  it('only the latest correction can be cancelled', async () => {
    const svc = adjustments([row(1), row(2)]);
    await expect(svc.cancel(RUN_REF, 424, 1, 'no', user)).rejects.toThrow(/later correction \(#2\)/);
    await expect(svc.cancel(RUN_REF, 424, 2, 'no', user)).resolves.toEqual(expect.objectContaining({ status: 'CANCELLED' }));
    await expect(svc.cancel(RUN_REF, 424, 1, 'no', user)).resolves.toEqual(expect.objectContaining({ status: 'CANCELLED' }));
  });
});
