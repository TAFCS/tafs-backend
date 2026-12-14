import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PayrollService } from './payroll.service';
import { employeeCodePatternsFromDigits } from '../employees/employee-code.util';

/** TAFSD-738: the payroll run page searches employees on that run only. */

describe('employeeCodePatternsFromDigits', () => {
  it('rebuilds codes from device PIN digits, as the employee search always did', () => {
    expect(employeeCodePatternsFromDigits('40050117')).toEqual(
      expect.arrayContaining(['04-0050117']),
    );
    expect(employeeCodePatternsFromDigits('300648')).toEqual(expect.arrayContaining(['03-00648']));
    expect(employeeCodePatternsFromDigits('30049')).toEqual(expect.arrayContaining(['03-0049']));
  });
  it('gives nothing for text or short numbers', () => {
    expect(employeeCodePatternsFromDigits('ali')).toEqual([]);
    expect(employeeCodePatternsFromDigits('123')).toEqual([]);
  });
});

function setup(opts: { visible?: boolean } = {}) {
  const svc = Object.create(PayrollService.prototype) as any;
  svc.prisma = {
    payroll_runs: { findUnique: jest.fn().mockResolvedValue({ id: 7, campus_id: 1 }) },
    payroll_run_lines: {
      findMany: jest.fn().mockResolvedValue([
        { employee_id: 3, employee_profiles: { full_name: 'ALI RAZA', employee_code: '04-0050117' } },
      ]),
    },
  };
  svc.assertCampusAccess = jest.fn(() => {
    if (opts.visible === false) throw new ForbiddenException();
  });
  return svc;
}

const user = { sub: 'u1', role: 'HR_ADMIN' } as any;
const whereOf = (svc: any) => svc.prisma.payroll_run_lines.findMany.mock.calls[0][0].where;
const orOf = (svc: any) => whereOf(svc).employee_profiles.OR as any[];

describe('PayrollService.searchRunLines', () => {
  it('searches only the lines of that run and returns a small projection', async () => {
    const svc = setup();
    const res = await svc.searchRunLines(7, 'ali', user);
    expect(whereOf(svc).payroll_run_id).toBe(7);
    expect(res).toEqual([{ employee_id: 3, full_name: 'ALI RAZA', employee_code: '04-0050117' }]);
  });

  it('matches name, code and CNIC', async () => {
    const svc = setup();
    await svc.searchRunLines(7, 'ali', user);
    const fields = orOf(svc).map((c) => Object.keys(c)[0]);
    expect(fields).toEqual(expect.arrayContaining(['full_name', 'employee_code', 'cnic']));
  });

  it('turns device PIN digits into code patterns', async () => {
    const svc = setup();
    await svc.searchRunLines(7, '40050117', user);
    expect(orOf(svc)).toContainEqual({ employee_code: { contains: '04-0050117', mode: 'insensitive' } });
  });

  it('finds a CNIC typed as 13 digits or with dashes', async () => {
    const svc = setup();
    await svc.searchRunLines(7, '4210112345671', user);
    expect(orOf(svc)).toContainEqual({ cnic: { contains: '42101-1234567-1', mode: 'insensitive' } });

    const dashed = setup();
    await dashed.searchRunLines(7, '42101-1234567-1', user);
    expect(orOf(dashed)).toContainEqual({ cnic: { contains: '42101-1234567-1', mode: 'insensitive' } });
  });

  it('returns [] for an empty query without touching the lines', async () => {
    const svc = setup();
    expect(await svc.searchRunLines(7, '   ', user)).toEqual([]);
    expect(svc.prisma.payroll_run_lines.findMany).not.toHaveBeenCalled();
  });

  it("404s a run the caller can't open, so the search can't read it", async () => {
    const svc = setup({ visible: false });
    await expect(svc.searchRunLines(7, 'ali', user)).rejects.toBeInstanceOf(NotFoundException);
    expect(svc.prisma.payroll_run_lines.findMany).not.toHaveBeenCalled();
  });

  it('404s a run that does not exist', async () => {
    const svc = setup();
    svc.prisma.payroll_runs.findUnique.mockResolvedValue(null);
    await expect(svc.searchRunLines(99, 'ali', user)).rejects.toBeInstanceOf(NotFoundException);
  });
});
