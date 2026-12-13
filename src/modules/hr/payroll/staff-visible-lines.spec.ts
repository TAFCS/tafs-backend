import { NotFoundException } from '@nestjs/common';
import { PayrollService } from './payroll.service';
import {
  STAFF_VISIBLE_LINE,
  STAFF_VISIBLE_RUN,
  isStaffVisibleLine,
} from './staff-visibility.util';

// TAFSD-642: releasing a run shows staff only their finalized pay. A line
// still pending on a released run (new hire, regenerated or un-finalized
// line, picks added after release) stays out of the staff app until it is
// finalized.

const D = (iso: string) => new Date(`${iso}T00:00:00Z`);
const RELEASED = { is_test: false, released_to_staff_at: D('2026-11-02') };

function line(extra: any = {}) {
  return {
    payroll_run_id: 79,
    employee_id: 7,
    finalized_at: D('2026-11-01'),
    disbursed_at: null,
    disbursement_notes: null,
    monthly_pay: 50000,
    daily_rate: 1666,
    per_minute_rate: 3,
    total_deductions: 0,
    net_pay: 50000,
    overtime_days: 0,
    eobi_employer_cost: 0,
    sessi_employer_cost: 0,
    payroll_settlements: null,
    payroll_runs: {
      id: 79,
      period_start: D('2026-09-26'),
      period_end: D('2026-10-25'),
      status: 'DRAFT',
      ...RELEASED,
    },
    ...extra,
  };
}

function build(found: any) {
  const svc = Object.create(PayrollService.prototype) as any;
  svc.prisma = {
    employee_profiles: { findUnique: jest.fn(async () => ({ id: 7 })) },
    payroll_run_lines: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => found),
    },
    payroll_adjustments: { findMany: jest.fn(async () => []) },
  };
  return svc;
}

describe('TAFSD-642: staff see only finalized lines on released runs', () => {
  it('the staff payroll list asks only for finalized lines on released, non-test runs', async () => {
    const svc = build(null);
    await svc.listMyPayrollLines('user-a');
    const where = svc.prisma.payroll_run_lines.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      employee_id: 7,
      finalized_at: { not: null },
      payroll_runs: STAFF_VISIBLE_RUN,
    });
    expect(STAFF_VISIBLE_LINE.payroll_runs).toBe(STAFF_VISIBLE_RUN);
  });

  it('the detail of a pending line on a released run is not found', async () => {
    const svc = build(line({ finalized_at: null }));
    await expect(svc.getMyPayrollDetail('user-a', 79)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('the detail of a finalized line on a released run is returned', async () => {
    const svc = build(line());
    const res = await svc.getMyPayrollDetail('user-a', 79);
    expect(res.net_pay).toBe(50000);
    expect(res.eobi_employer_cost).toBeUndefined();
  });

  it('a finalized line on an unreleased or test run stays hidden', async () => {
    for (const runs of [
      { is_test: false, released_to_staff_at: null },
      { is_test: true, released_to_staff_at: D('2026-11-02') },
    ]) {
      const svc = build(
        line({ payroll_runs: { ...line().payroll_runs, ...runs } }),
      );
      await expect(svc.getMyPayrollDetail('user-a', 79)).rejects.toThrow(
        NotFoundException,
      );
    }
  });

  it('isStaffVisibleLine needs both a finalized line and a released, non-test run', () => {
    expect(
      isStaffVisibleLine({
        finalized_at: D('2026-11-01'),
        payroll_runs: RELEASED,
      }),
    ).toBe(true);
    expect(
      isStaffVisibleLine({ finalized_at: null, payroll_runs: RELEASED }),
    ).toBe(false);
    expect(
      isStaffVisibleLine({
        finalized_at: D('2026-11-01'),
        payroll_runs: { is_test: false, released_to_staff_at: null },
      }),
    ).toBe(false);
  });
});
