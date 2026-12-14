import { StudentFeesService } from './student-fees.service';

/** TAFSD-739: the parent app's month list says when a waiver cleared a month. */

function setup(fees: any[], vouchers: any[] = []) {
  const svc = Object.create(StudentFeesService.prototype) as any;
  svc.prisma = {
    students: { findFirst: jest.fn().mockResolvedValue({ cc: 10 }) },
    student_fees: { findMany: jest.fn().mockResolvedValue(fees) },
    vouchers: { findMany: jest.fn().mockResolvedValue(vouchers) },
  };
  return svc as StudentFeesService;
}

const head = (over: Record<string, unknown>) => ({
  academic_year: '2026-27',
  target_month: 9,
  month: 9,
  status: 'ISSUED',
  amount: 10000,
  amount_before_discount: 10000,
  amount_paid: 0,
  fee_date: null,
  is_discount: false,
  ...over,
});

const voucher = {
  id: 1,
  status: 'WAIVED',
  academic_year: '2026-27',
  month: 1,
  voucher_heads: [{ net_amount: 10000, student_fees: { academic_year: '2026-27', target_month: 9, month: 9 } }],
};

describe('StudentFeesService.getMonthlyStatusForParent, waived months', () => {
  it('marks a month cleared by a waiver, keeping month_status PAID for older app builds', async () => {
    const svc = setup([head({ status: 'WAIVED' })], [voucher]);
    const [m] = await svc.getMonthlyStatusForParent(10, 1);
    expect(m.month_status).toBe('PAID');
    expect(m.month_waived).toBe(true);
    expect(m.month_total_waived).toBe(10000);
    expect(m.month_total_outstanding).toBe(0);
  });

  it('counts only the unpaid part of a head that was part-paid before the waiver', async () => {
    const svc = setup([head({ status: 'WAIVED', amount_paid: 4000 })], [voucher]);
    const [m] = await svc.getMonthlyStatusForParent(10, 1);
    expect(m.month_total_waived).toBe(6000);
    expect(m.month_total_paid).toBe(4000);
    expect(m.month_waived).toBe(true);
  });

  it('does not call a month waived while something on it is still owed', async () => {
    const svc = setup(
      [head({ status: 'WAIVED', amount: 3000 }), head({ status: 'ISSUED', amount: 7000 })],
      [{ ...voucher, status: 'UNPAID' }],
    );
    const [m] = await svc.getMonthlyStatusForParent(10, 1);
    expect(m.month_waived).toBe(false);
    expect(m.month_total_waived).toBe(3000);
    expect(m.month_total_outstanding).toBe(7000);
  });

  it('a month paid in full is not waived', async () => {
    const svc = setup([head({ status: 'PAID', amount_paid: 10000 })], [{ ...voucher, status: 'PAID' }]);
    const [m] = await svc.getMonthlyStatusForParent(10, 1);
    expect(m.month_status).toBe('PAID');
    expect(m.month_waived).toBe(false);
    expect(m.month_total_waived).toBe(0);
  });
});
