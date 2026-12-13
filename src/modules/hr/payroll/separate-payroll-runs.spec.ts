import { BadRequestException } from '@nestjs/common';
import { PayrollService } from './payroll.service';

// TAFSD-641: picked employees can be generated as a separate, named run
// (e.g. "Pre Primary") with its own card, instead of being added to the
// campus run. Generating without a name works exactly as before.

const user = { sub: 'u1', role: 'SUPER_ADMIN' } as any;
const emp = (id: number) => ({ id, campus_id: 10 });

function build(opts: { roster: any[]; existing?: any; overlapping?: any[] }) {
  const svc = Object.create(PayrollService.prototype) as any;
  svc.prisma = {
    employee_profiles: { findMany: jest.fn(async () => opts.roster) },
    payroll_run_exclusions: { findMany: jest.fn(async () => []) },
    payroll_runs: {
      findUnique: jest.fn(async () => opts.existing ?? null),
      create: jest.fn(async ({ data }: any) => ({ id: 200, ...data })),
      update: jest.fn(async ({ where }: any) => ({ id: where.id, ...opts.existing })),
    },
    payroll_run_lines: { createMany: jest.fn(async () => ({})), findMany: jest.fn(async () => []) },
  };
  svc.auditLogs = { log: jest.fn() };
  svc.assertCampusAccess = jest.fn();
  svc.findOverlappingLines = jest.fn(async () => opts.overlapping ?? []);
  svc.computeEmployeeLinesForRange = jest.fn(async (emps: any[]) => emps.map((e) => ({ employee_id: e.id })));
  svc.detectFlagsForLine = jest.fn(() => []);
  svc.syncPayrollFlagsForEmployee = jest.fn();
  svc.upsertOpenLines = jest.fn(async (_r: number, _c: number, group: any[]) => ({ touched: group.length, finalized: 0, excluded: 0 }));
  svc.getRun = jest.fn(async (id: number) => ({ id }));
  return svc;
}

const slotOf = (svc: any) => svc.prisma.payroll_runs.findUnique.mock.calls[0][0].where.run_slot;

describe('generateRun with group_name (separate run)', () => {
  it('looks up and creates the run under its own name, not the campus run', async () => {
    const svc = build({ roster: [emp(1), emp(2)] });
    await svc.generateRun({ campus_id: 10, year: 2026, month: 11, only_employee_ids: [2], group_name: 'Junior Cambridge' }, user);
    expect(slotOf(svc)).toEqual(expect.objectContaining({ campus_id: 10, is_test: false, kind: 'REGULAR', group_name: 'Junior Cambridge' }));
    expect(svc.prisma.payroll_runs.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ group_name: 'Junior Cambridge', is_test: false }),
    );
    expect(svc.computeEmployeeLinesForRange.mock.calls[0][0].map((e: any) => e.id)).toEqual([2]);
  });

  it('generating the same name again recomputes that run in place', async () => {
    const svc = build({ roster: [emp(1), emp(2)], existing: { id: 55, is_test: false, status: 'DRAFT', group_name: 'Pre Primary' } });
    await svc.generateRun({ campus_id: 10, year: 2026, month: 11, only_employee_ids: [1], group_name: 'Pre Primary' }, user);
    expect(svc.prisma.payroll_runs.create).not.toHaveBeenCalled();
    expect(svc.upsertOpenLines.mock.calls[0][0]).toBe(55);
    // Only this run's own line is ignored by the overlap check, so anyone on
    // the campus run or another separate run is never paid twice.
    expect(svc.findOverlappingLines.mock.calls[0][3]).toEqual([55]);
  });

  it('skips a pick already on another run for the cycle, naming that run', async () => {
    const svc = build({
      roster: [emp(1), emp(2)],
      overlapping: [
        {
          employee_id: 1,
          employee_profiles: { full_name: 'Already Paid', employee_code: 'GEJ-9' },
          payroll_runs: {
            id: 40,
            kind: 'REGULAR',
            group_name: 'Pre Primary',
            period_start: new Date('2026-10-26'),
            period_end: new Date('2026-11-25'),
            campuses: { campus_name: 'Johar' },
          },
        },
      ],
    });
    const res = await svc.generateRun(
      { campus_id: 10, year: 2026, month: 11, only_employee_ids: [1, 2], group_name: 'Junior Cambridge' },
      user,
    );
    expect(svc.computeEmployeeLinesForRange.mock.calls[0][0].map((e: any) => e.id)).toEqual([2]);
    expect(res.skipped_employees).toEqual([
      expect.objectContaining({ employee_id: 1, reason: expect.stringContaining('payroll run "Pre Primary" #40') }),
    ]);
  });

  it('without a name, picks still go to the campus run as before', async () => {
    const svc = build({ roster: [emp(1)] });
    await svc.generateRun({ campus_id: 10, year: 2026, month: 11, only_employee_ids: [1] }, user);
    expect(slotOf(svc).group_name).toBe('');
    expect(svc.prisma.payroll_runs.create.mock.calls[0][0].data.group_name).toBe('');
  });

  it('a whole-campus generate keeps targeting the campus run', async () => {
    const svc = build({ roster: [emp(1), emp(2)] });
    await svc.generateRun({ campus_id: 10, year: 2026, month: 11 }, user);
    expect(slotOf(svc).group_name).toBe('');
  });

  it('refuses a name without picked employees, and on a test run', async () => {
    const svc = build({ roster: [emp(1)] });
    await expect(svc.generateRun({ campus_id: 10, year: 2026, month: 11, group_name: 'Pre Primary' }, user)).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      svc.generateRun({ campus_id: 10, year: 2026, month: 11, employee_ids: [1], group_name: 'Pre Primary' }, user),
    ).rejects.toThrow(/test run/);
    expect(svc.prisma.payroll_runs.create).not.toHaveBeenCalled();
  });
});

function buildList(scopedCampuses: number[] = []) {
  const svc = Object.create(PayrollService.prototype) as any;
  svc.prisma = {
    payroll_runs: { findMany: jest.fn(async () => []) },
    payroll_run_lines: { groupBy: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    payroll_adjustments: { findMany: jest.fn(async () => []) },
  };
  svc.scope = { scopeOf: () => ({ campuses: scopedCampuses }), assertCampus: jest.fn() };
  svc.assertCampusAccess = jest.fn();
  return svc;
}

describe('listRuns filters (multi-select, empty = all)', () => {
  it('with no filters, only the caller scope narrows the list', async () => {
    const svc = buildList([3, 4]);
    await svc.listRuns({}, user);
    expect(svc.prisma.payroll_runs.findMany.mock.calls[0][0].where).toEqual({ AND: [{ campus_id: { in: [3, 4] } }] });
  });

  it('asserts each picked campus and ORs types and cycles', async () => {
    const svc = buildList();
    await svc.listRuns({ campus_id: [1, 2], status: ['DRAFT'], type: ['SEPARATE', 'CAMPUS'], cycle: ['2026-11', '2026-10'] }, user);
    expect(svc.assertCampusAccess.mock.calls.map((c: any[]) => c[1])).toEqual([1, 2]);
    const [campus, status, types, cycles] = svc.prisma.payroll_runs.findMany.mock.calls[0][0].where.AND;
    expect(campus).toEqual({ campus_id: { in: [1, 2] } });
    expect(status).toEqual({ status: { in: ['DRAFT'] } });
    expect(types.OR).toEqual([
      { is_test: false, kind: 'REGULAR', NOT: { group_name: '' } },
      { is_test: false, kind: 'REGULAR', group_name: '' },
    ]);
    expect(cycles.OR[0]).toEqual({ period_end: { gte: new Date('2026-11-01T00:00:00Z'), lt: new Date('2026-12-01T00:00:00Z') } });
  });
});

describe('listRuns payment progress (TAFSD-720)', () => {
  it('counts each run\'s lines, finalized lines and paid lines', async () => {
    const svc = buildList();
    svc.prisma.payroll_runs.findMany = jest.fn(async () => [{ id: 100 }, { id: 101 }]);
    svc.prisma.payroll_run_lines.groupBy = jest.fn(async () => [
      {
        payroll_run_id: 100,
        _sum: { net_pay: 1000, total_deductions: 50, unresolved_days: 0 },
        _count: { _all: 32, finalized_at: 32, disbursed_at: 12 },
      },
    ]);
    const [withLines, empty] = await svc.listRuns({}, user);
    expect(svc.prisma.payroll_run_lines.groupBy.mock.calls[0][0]._count).toEqual({ _all: true, finalized_at: true, disbursed_at: true });
    expect(withLines.progress).toEqual({ lines: 32, finalized: 32, paid: 12, adjustments_due: 0 });
    expect(withLines.totals).toEqual({ net_pay: 1000, total_deductions: 50, unresolved_days: 0 });
    expect(empty.progress).toEqual({ lines: 0, finalized: 0, paid: 0, adjustments_due: 0 });
  });

  it('TAFSD-726: a paid line with an adjustment still to pay is not counted as paid', async () => {
    const svc = buildList();
    svc.prisma.payroll_runs.findMany = jest.fn(async () => [{ id: 100 }]);
    svc.prisma.payroll_run_lines.groupBy = jest.fn(async () => [
      { payroll_run_id: 100, _sum: {}, _count: { _all: 5, finalized_at: 5, disbursed_at: 5 } },
    ]);
    svc.prisma.payroll_adjustments.findMany = jest.fn(async () => [{ payroll_run_id: 100, employee_id: 9 }]);
    svc.prisma.payroll_run_lines.findMany = jest.fn(async () => [{ payroll_run_id: 100 }]);
    const [run] = await svc.listRuns({}, user);
    expect(run.progress).toEqual({ lines: 5, finalized: 5, paid: 4, adjustments_due: 1 });
  });
});

describe('searchSimple', () => {
  it('returns [] for an empty query without touching the database', async () => {
    const svc = buildList();
    expect(await svc.searchSimple({ q: '  ' }, user)).toEqual([]);
    expect(svc.prisma.payroll_runs.findMany).not.toHaveBeenCalled();
  });

  it('is scoped to the caller campuses and matches a run number', async () => {
    const svc = buildList([7]);
    await svc.searchSimple({ q: '#12' }, user);
    const args = svc.prisma.payroll_runs.findMany.mock.calls[0][0];
    expect(args.where.AND[0]).toEqual({ campus_id: { in: [7] } });
    expect(args.where.AND[1].OR[0]).toEqual({ id: 12 });
    expect(args.take).toBe(20);
    expect(args.select.payroll_run_lines).toBeUndefined();
  });
});

describe('staff filters (segment, department, category, subtype)', () => {
  const staffWhere = (svc: any) => svc.prisma.payroll_runs.findMany.mock.calls[0][0].where.AND[1];

  it('lists runs with at least one employee from the picked segments', async () => {
    const svc = buildList();
    await svc.listRuns({ segment_id: [4, 5] }, user);
    expect(staffWhere(svc)).toEqual({
      payroll_run_lines: { some: { employee_profiles: { AND: [{ segment_id: { in: [4, 5] } }] } } },
    });
  });

  it('one employee must fit every staff filter picked, not one employee per filter', async () => {
    const svc = buildList();
    await svc.listRuns({ segment_id: [2], department_id: [3], staff_category_id: [9], subtype: ['PERMANENT'] }, user);
    expect(staffWhere(svc)).toEqual({
      payroll_run_lines: {
        some: {
          employee_profiles: {
            AND: [
              { segment_id: { in: [2] } },
              { department_id: { in: [3] } },
              { staff_category_id: { in: [9] } },
              { OR: [{ employment_subtype: { in: ['PERMANENT'] } }] },
            ],
          },
        },
      },
    });
  });

  it('unclassified subtype means an ACTIVE employee with none set, as on the Employee Directory', async () => {
    const svc = buildList();
    await svc.listRuns({ subtype: ['CONTRACTUAL', 'UNCLASSIFIED'] }, user);
    expect(staffWhere(svc).payroll_run_lines.some.employee_profiles.AND).toEqual([
      { OR: [{ employment_subtype: { in: ['CONTRACTUAL'] } }, { employment_subtype: null, employment_status: 'ACTIVE' }] },
    ]);
  });

  it('with no staff filter, runs are not narrowed by staff at all', async () => {
    const svc = buildList();
    await svc.listRuns({ status: ['DRAFT'] }, user);
    const and = svc.prisma.payroll_runs.findMany.mock.calls[0][0].where.AND;
    expect(and.some((w: any) => 'payroll_run_lines' in w)).toBe(false);
  });

  it('narrows search the same way, after the campus scope', async () => {
    const svc = buildList([7]);
    await svc.searchSimple({ q: 'pre', department_id: [3] }, user);
    const and = svc.prisma.payroll_runs.findMany.mock.calls[0][0].where.AND;
    expect(and[0]).toEqual({ campus_id: { in: [7] } });
    expect(and[1]).toEqual({ payroll_run_lines: { some: { employee_profiles: { AND: [{ department_id: { in: [3] } }] } } } });
  });
});

// TAFSD-719: a run can be named, renamed or un-named after it's generated.
function buildRename(run: any, occupant: any = null) {
  const svc = Object.create(PayrollService.prototype) as any;
  svc.prisma = {
    payroll_runs: {
      findUnique: jest.fn(async ({ where }: any) => (where.id !== undefined ? run : occupant)),
      update: jest.fn(async () => ({})),
    },
  };
  svc.auditLogs = { log: jest.fn() };
  svc.canSeeRun = jest.fn(() => true);
  svc.getRun = jest.fn(async (id: number) => ({ id }));
  return svc;
}

const campusRun = {
  id: 93,
  campus_id: 10,
  period_start: new Date('2026-10-26'),
  period_end: new Date('2026-11-25'),
  is_test: false,
  kind: 'REGULAR',
  group_name: '',
};

describe('renameRun', () => {
  it('names the unnamed campus run, making it a separate run', async () => {
    const svc = buildRename(campusRun);
    await svc.renameRun(93, '  Pre   Primary ', user);
    const slot = svc.prisma.payroll_runs.findUnique.mock.calls[1][0].where.run_slot;
    expect(slot).toEqual(expect.objectContaining({ campus_id: 10, kind: 'REGULAR', is_test: false, group_name: 'Pre Primary' }));
    expect(svc.prisma.payroll_runs.update).toHaveBeenCalledWith({ where: { id: 93 }, data: { group_name: 'Pre Primary' } });
    expect(svc.auditLogs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'RENAMED', entity_id: '93' }));
  });

  it('refuses a name another run on the campus already has this cycle', async () => {
    const svc = buildRename(campusRun, { id: 99 });
    await expect(svc.renameRun(93, 'Support Staff', user)).rejects.toThrow(/#99 .*"Support Staff"/);
    expect(svc.prisma.payroll_runs.update).not.toHaveBeenCalled();
  });

  it('clearing a name is refused while the campus already has an unnamed run', async () => {
    const svc = buildRename({ ...campusRun, id: 100, group_name: 'Administration' }, { id: 93 });
    await expect(svc.renameRun(100, '', user)).rejects.toThrow(/unnamed run .*#93/);
  });

  it('the same name again changes nothing', async () => {
    const svc = buildRename({ ...campusRun, group_name: 'Pre Primary' });
    await svc.renameRun(93, 'Pre Primary', user);
    expect(svc.prisma.payroll_runs.update).not.toHaveBeenCalled();
    expect(svc.auditLogs.log).not.toHaveBeenCalled();
  });

  it('refuses test and custom runs, and hides runs outside scope', async () => {
    await expect(buildRename({ ...campusRun, is_test: true }).renameRun(93, 'X', user)).rejects.toThrow(/Test runs/);
    await expect(buildRename({ ...campusRun, kind: 'CUSTOM' }).renameRun(93, 'X', user)).rejects.toThrow(/Custom/);
    const hidden = buildRename(campusRun);
    hidden.canSeeRun = jest.fn(() => false);
    await expect(hidden.renameRun(93, 'X', user)).rejects.toThrow(/not found/);
  });
});
