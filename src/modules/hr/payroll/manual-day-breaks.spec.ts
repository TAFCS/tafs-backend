import { AttendanceSource, Prisma } from '@prisma/client';
import { PayrollService } from './payroll.service';

// TAFSD-696: a day set by hand is charged only the breaks typed on it. Before,
// an override with no breaks entered fell back to the raw punches, so a stray
// evening punch after check-out (07:23, 14:24, 19:07) was charged as a 283-min
// break the timeline never showed.

const D = (iso: string) => new Date(`${iso}T00:00:00Z`);
const T = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);
const at = (iso: string, hhmm: string) => new Date(`${iso}T${hhmm}:00Z`);

function build() {
  const svc = Object.create(PayrollService.prototype) as any;
  svc.expectedTimes = {
    resolveExpectedTimes: jest.fn(async () => ({ expectedCheckIn: T('07:30'), expectedCheckOut: T('14:00'), graceMinutes: 15 })),
  };
  svc.calendarResolver = {
    resolveStaffDayFromRows: () => ({ isWorkingDay: true, dayType: null, description: null, source: 'SCHEDULE' }),
  };
  svc.payrollRules = { findEffective: jest.fn(async () => null) };
  return svc;
}

const employee = {
  id: 9, monthly_pay: new Prisma.Decimal(50000), reporting_time: null, leaving_time: null, late_relaxation_minutes: null,
  department_id: 1, staff_category_id: 1, staff_categories: { code: 'T' }, days_per_week: 6, employee_work_schedules: [],
  check_in_source: 'FIXED', join_date: D('2020-01-01'), date_of_leaving: null,
};

const DAY = '2026-10-29';
const scan = (hhmm: string) => ({ employee_id: 9, attendance_date: D(DAY), scan_time: at(DAY, hhmm), device_sn: 'X' });
const strayPunches = [scan('07:23'), scan('14:24'), scan('19:07')];

const record = (source: AttendanceSource, manual_breaks: unknown) => ({
  employee_id: 9, date: D(DAY), status: 'PRESENT', source,
  check_in_at: at(DAY, '07:23'), check_out_at: at(DAY, '14:24'),
  manual_breaks, marked_by: null, updated_at: new Date(),
});

const run = (records: unknown[], scans = strayPunches) =>
  build().computeEmployeeLine(employee, 1, D(DAY), D(DAY), [], records, scans, true);

describe('TAFSD-696: a hand-set day is charged only its entered breaks', () => {
  it('charges no break when the override has no breaks entered (null)', async () => {
    const l = await run([record(AttendanceSource.MANUAL, null)]);
    expect(l.daily_breakdown[0].break_minutes).toBe(0);
    expect(l.total_break_minutes).toBe(0);
    expect(Number(l.break_deduction)).toBe(0);
  });

  it('charges no break when the override records "no breaks" ([])', async () => {
    const l = await run([record(AttendanceSource.MANUAL, [])]);
    expect(l.total_break_minutes).toBe(0);
  });

  it('charges exactly the breaks entered on the override', async () => {
    const l = await run([
      record(AttendanceSource.MANUAL, [{ start: at(DAY, '10:00').toISOString(), end: at(DAY, '10:20').toISOString(), reason: null }]),
    ]);
    expect(l.total_break_minutes).toBe(20);
  });

  it('still reads breaks off the punches on a day nobody overrode', async () => {
    const l = await run([], [scan('07:25'), scan('10:00'), scan('10:30'), scan('14:00')]);
    expect(l.total_break_minutes).toBe(30);
  });
});
