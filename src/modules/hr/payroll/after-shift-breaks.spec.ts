import { Prisma } from '@prisma/client';
import { PayrollService } from './payroll.service';
import {
  clipGapToShift,
  shiftBreakMinutes,
} from '../../attendance/shift-breaks.util';

// TAFSD-699: on a normal punch day only the part of an OUT -> IN gap inside
// the shift is a break. A stray punch after the shift ended used to turn the
// evening into a break (07:23 / 14:24 / 19:07 charged 283 minutes).

const D = (iso: string) => new Date(`${iso}T00:00:00Z`);
const T = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);
const DAY = '2026-10-29';
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00Z`);
const scan = (hhmm: string) => ({
  employee_id: 9,
  attendance_date: D(DAY),
  scan_time: at(hhmm),
  device_sn: 'X',
});

function build(shiftEnd = '14:20') {
  const svc = Object.create(PayrollService.prototype);
  svc.expectedTimes = {
    resolveExpectedTimes: jest.fn(async () => ({
      expectedCheckIn: T('07:30'),
      expectedCheckOut: T(shiftEnd),
      graceMinutes: 15,
    })),
  };
  svc.calendarResolver = {
    resolveStaffDayFromRows: () => ({
      isWorkingDay: true,
      dayType: null,
      description: null,
      source: 'SCHEDULE',
    }),
  };
  svc.payrollRules = { findEffective: jest.fn(async () => null) };
  return svc;
}

const employee = {
  id: 9,
  monthly_pay: new Prisma.Decimal(50000),
  reporting_time: null,
  leaving_time: null,
  late_relaxation_minutes: null,
  department_id: 1,
  staff_category_id: 1,
  staff_categories: { code: 'T' },
  days_per_week: 6,
  employee_work_schedules: [],
  check_in_source: 'FIXED',
  join_date: D('2020-01-01'),
  date_of_leaving: null,
};

const run = (
  scans: ReturnType<typeof scan>[],
  shiftOverrides?: Map<string, { start: Date | null; end: Date | null }>,
) =>
  build().computeEmployeeLine(
    employee,
    1,
    D(DAY),
    D(DAY),
    [],
    [],
    scans,
    true,
    undefined,
    shiftOverrides,
  );

describe('TAFSD-699: breaks are clipped to the shift', () => {
  it('charges no break for a stray punch after the shift ended (07:23 / 14:24 / 19:07)', async () => {
    const l = await run([scan('07:23'), scan('14:24'), scan('19:07')]);
    expect(l.daily_breakdown[0].break_minutes).toBe(0);
    expect(l.total_break_minutes).toBe(0);
    expect(Number(l.break_deduction)).toBe(0);
    expect(
      l.daily_breakdown[0].segments.some((s: any) => s.type === 'BREAK'),
    ).toBe(false);
  });

  it('charges only the in-shift part of a gap that runs past shift end (13:50 out, 14:40 in, 14:20 end)', async () => {
    const l = await run([
      scan('07:25'),
      scan('13:50'),
      scan('14:40'),
      scan('15:00'),
    ]);
    expect(l.total_break_minutes).toBe(30);
    const br = l.daily_breakdown[0].segments.filter(
      (s: any) => s.type === 'BREAK',
    );
    expect(br).toEqual([
      {
        type: 'BREAK',
        start: at('13:50').toISOString(),
        end: at('14:20').toISOString(),
      },
    ]);
  });

  it('charges a break wholly inside the shift unchanged', async () => {
    const l = await run([
      scan('07:25'),
      scan('10:00'),
      scan('10:30'),
      scan('14:20'),
    ]);
    expect(l.total_break_minutes).toBe(30);
  });

  it("clips to the date's shift override, not the weekly timing", async () => {
    const l = await run(
      [scan('07:25'), scan('11:30'), scan('13:00'), scan('13:10')],
      new Map([[DAY, { start: null, end: T('12:00') }]]),
    );
    expect(l.total_break_minutes).toBe(30);
  });

  it('still counts early leave from the clock-out', async () => {
    const l = await run([scan('07:23'), scan('13:50'), scan('19:07')]);
    expect(l.daily_breakdown[0].early_leave_minutes).toBe(0); // odd punches: UNRESOLVED day, no early-leave judgment
    const even = await run([scan('07:23'), scan('13:50')]);
    expect(even.daily_breakdown[0].early_leave_minutes).toBe(30);
  });
});

describe('clipGapToShift / shiftBreakMinutes', () => {
  it('clips the start of a gap to reporting time', () => {
    expect(
      shiftBreakMinutes(
        [scan('06:50'), scan('07:00'), scan('07:40'), scan('14:20')],
        T('07:30'),
        T('14:20'),
      ),
    ).toBe(10);
  });
  it('leaves a gap unclipped when no shift is known', () => {
    expect(
      shiftBreakMinutes(
        [scan('07:23'), scan('14:24'), scan('19:07')],
        null,
        null,
      ),
    ).toBe(283);
  });
  it('clips nothing when the shift end is not after its start', () => {
    const g = clipGapToShift(at('14:24'), at('19:07'), T('20:00'), T('06:00'));
    expect(g && (g.end.getTime() - g.start.getTime()) / 60000).toBe(283);
  });
  it('returns null for a gap wholly outside the shift', () => {
    expect(
      clipGapToShift(at('15:00'), at('16:00'), T('07:30'), T('14:20')),
    ).toBeNull();
  });
});
