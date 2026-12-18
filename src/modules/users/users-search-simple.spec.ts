import 'reflect-metadata';
jest.mock('uuid', () => ({ v4: () => 'test-uuid' }));
import { StaffRole } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { SearchUsersQueryDto } from './dto/search-users-query.dto';
import { ScopeService } from '../../common/scope/scope.service';
import { EMPTY_SCOPE, type UserScope } from '../../common/scope/scope.types';
import { REQUIRE_ACTION_KEY } from '../../decorators/require-action.decorator';
import { CHECK_POLICIES_KEY } from '../../decorators/check-policies.decorator';

/** TAFSD-793: GET users/search-simple, the People & Access search box. */

const viewer = (
  scope: Partial<UserScope> = {},
  actions: string[] = ['system.people_access#view'],
) =>
  ({
    sub: 'v',
    role: StaffRole.CAMPUS_ADMIN,
    userType: 'STAFF',
    actions,
    scope: { ...EMPTY_SCOPE, ...scope },
  }) as any;
const SA = {
  sub: 'sa',
  role: StaffRole.SUPER_ADMIN,
  userType: 'STAFF',
  actions: [],
  scope: EMPTY_SCOPE,
} as any;

const row = {
  id: 'u1',
  full_name: 'Ali Raza',
  username: 'ali.raza',
  role: StaffRole.TEACHER,
  is_active: true,
  employee_profile: { id: 7, employee_code: '04-0050117' },
};

function setup(rows: { exact?: unknown[]; others?: unknown[] } = {}) {
  const findMany = jest
    .fn()
    .mockResolvedValueOnce(rows.exact ?? [])
    .mockResolvedValueOnce(rows.others ?? [row]);
  const svc = new UsersService(
    { users: { findMany } } as any,
    {} as any,
    new ScopeService({} as any),
    {} as any,
  );
  return { svc, findMany };
}

const query = (q: Record<string, unknown>) =>
  plainToInstance(SearchUsersQueryDto, q);
/** The AND list of the second (broad) query. */
const andOf = (findMany: jest.Mock, call = 1) =>
  findMany.mock.calls[call][0].where.AND as any[];
/** The broad query's text-match OR. */
const matchOf = (findMany: jest.Mock) =>
  andOf(findMany).find(
    (c) => Array.isArray(c.OR) && c.OR.some((o: any) => 'username' in o),
  ).OR as any[];
const profileMatchOf = (findMany: jest.Mock) =>
  matchOf(findMany).find((o) => o.employee_profile).employee_profile
    .OR as any[];

describe('UsersService.searchSimple', () => {
  it('returns [] for an empty query without touching the table', async () => {
    const { svc, findMany } = setup();
    expect(await svc.searchSimple(query({ q: '   ' }), SA)).toEqual([]);
    expect(await svc.searchSimple(query({}), SA)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('returns a small identifying projection, capped at 20', async () => {
    const { svc, findMany } = setup();
    const out = await svc.searchSimple(query({ q: 'ali' }), SA);
    expect(out).toEqual([
      {
        id: 'u1',
        full_name: 'Ali Raza',
        username: 'ali.raza',
        role: StaffRole.TEACHER,
        is_active: true,
        employee_id: 7,
        employee_code: '04-0050117',
      },
    ]);
    const args = findMany.mock.calls[1][0];
    expect(Object.keys(args.select).sort()).toEqual([
      'employee_profile',
      'full_name',
      'id',
      'is_active',
      'role',
      'username',
    ]);
    expect(args.take).toBeLessThanOrEqual(20);
  });

  it('matches name, username, email, and the linked employee name, code and CNIC', async () => {
    const { svc, findMany } = setup();
    await svc.searchSimple(query({ q: 'ali' }), SA);
    expect(matchOf(findMany).map((c) => Object.keys(c)[0])).toEqual(
      expect.arrayContaining([
        'full_name',
        'username',
        'email',
        'employee_profile',
      ]),
    );
    expect(profileMatchOf(findMany).map((c) => Object.keys(c)[0])).toEqual(
      expect.arrayContaining(['full_name', 'employee_code', 'cnic']),
    );
  });

  it('matches email and CNIC only for a caller who can read them in the Employee Directory', async () => {
    const plain = setup();
    await plain.svc.searchSimple(query({ q: '4210112345671' }), viewer());
    expect(matchOf(plain.findMany).map((c) => Object.keys(c)[0])).not.toContain(
      'email',
    );
    expect(
      profileMatchOf(plain.findMany).map((c) => Object.keys(c)[0]),
    ).not.toContain('cnic');

    const hr = setup();
    await hr.svc.searchSimple(
      query({ q: '4210112345671' }),
      viewer({}, ['system.people_access#view', 'hr.employee_directory#view']),
    );
    expect(matchOf(hr.findMany).map((c) => Object.keys(c)[0])).toContain(
      'email',
    );
    expect(profileMatchOf(hr.findMany)).toContainEqual({
      cnic: { contains: '42101-1234567-1', mode: 'insensitive' },
    });
  });

  it('turns device PIN digits into employee code patterns', async () => {
    const { svc, findMany } = setup();
    await svc.searchSimple(query({ q: '40050117' }), SA);
    expect(profileMatchOf(findMany)).toContainEqual({
      employee_code: { contains: '04-0050117', mode: 'insensitive' },
    });
  });

  it('finds a CNIC typed as 13 digits', async () => {
    const { svc, findMany } = setup();
    await svc.searchSimple(query({ q: '4210112345671' }), SA);
    expect(profileMatchOf(findMany)).toContainEqual({
      cnic: { contains: '42101-1234567-1', mode: 'insensitive' },
    });
  });

  it('puts an exact username or code first and does not repeat it', async () => {
    const exact = { ...row, id: 'u0', username: 'ali' };
    const { svc, findMany } = setup({ exact: [exact], others: [row] });
    const out = await svc.searchSimple(query({ q: 'ali' }), SA);
    expect(out.map((u) => u.id)).toEqual(['u0', 'u1']);
    expect(andOf(findMany)).toContainEqual({ id: { notIn: ['u0'] } });
  });

  it("merges the caller's scope the way the list does", async () => {
    const { svc, findMany } = setup();
    await svc.searchSimple(
      query({ q: 'ali' }),
      viewer({ campuses: [1], departments: [3] }),
    );
    const scopeWhere = (svc as any).whereForUsers(
      viewer({ campuses: [1], departments: [3] }),
    );
    expect(scopeWhere).not.toEqual({});
    expect(andOf(findMany, 0)).toContainEqual(scopeWhere);
    expect(andOf(findMany, 1)).toContainEqual(scopeWhere);
  });

  it('narrows by the page filters', async () => {
    const { svc, findMany } = setup();
    await svc.searchSimple(
      query({
        q: 'ali',
        role: 'TEACHER,PRINCIPAL',
        status: 'inactive',
        campus_id: '1,2',
        department_id: '3',
      }),
      SA,
    );
    const and = andOf(findMany);
    expect(and).toContainEqual({ role: { in: ['TEACHER', 'PRINCIPAL'] } });
    expect(and).toContainEqual({ is_active: false });
    expect(and).toContainEqual({
      OR: [
        { employee_profile: { campus_id: { in: [1, 2] } } },
        { employee_profile: null, campus_id: { in: [1, 2] } },
      ],
    });
    expect(and).toContainEqual({
      employee_profile: { department_id: { in: [3] } },
    });
  });

  it('treats both statuses as all', async () => {
    const { svc, findMany } = setup();
    await svc.searchSimple(query({ q: 'ali', status: 'active,inactive' }), SA);
    expect(andOf(findMany).some((c) => 'is_active' in c)).toBe(false);
  });

  it('applies the payroll filter only for a caller who may see pay', async () => {
    const paid = setup();
    await paid.svc.searchSimple(
      query({ q: 'ali', payroll: 'on' }),
      viewer({}, ['hr.employee_directory#schedule_pay.view']),
    );
    expect(andOf(paid.findMany)).toContainEqual({
      employee_profile: { payroll_enabled: true },
    });

    const blind = setup();
    await blind.svc.searchSimple(query({ q: 'ali', payroll: 'on' }), viewer());
    expect(JSON.stringify(andOf(blind.findMany))).not.toContain(
      'payroll_enabled',
    );
  });
});

describe('SearchUsersQueryDto', () => {
  it('accepts comma-joined multi-select filters', () => {
    const dto = query({
      q: 'a',
      role: 'TEACHER,EMPLOYEE',
      status: 'active',
      campus_id: '1,2',
      payroll: 'off',
    });
    expect(validateSync(dto)).toEqual([]);
    expect(dto.campus_id).toEqual([1, 2]);
    expect(dto.role).toEqual(['TEACHER', 'EMPLOYEE']);
  });

  it('refuses an id past int4 instead of letting Prisma throw', () => {
    expect(validateSync(query({ campus_id: '99999999999' }))).not.toEqual([]);
    expect(validateSync(query({ department_id: '0' }))).not.toEqual([]);
  });

  it('refuses an unknown role or status', () => {
    expect(validateSync(query({ role: 'KING' }))).not.toEqual([]);
    expect(validateSync(query({ status: 'gone' }))).not.toEqual([]);
  });
});

describe('UsersController.searchSimple', () => {
  const meta = (key: string, handler: string) =>
    Reflect.getMetadata(key, (UsersController.prototype as any)[handler]);

  it('is guarded exactly like the list it serves', () => {
    expect(meta(REQUIRE_ACTION_KEY, 'searchSimple')).toEqual(
      meta(REQUIRE_ACTION_KEY, 'listUsers'),
    );
    expect(meta(REQUIRE_ACTION_KEY, 'searchSimple')?.actionKeys).toEqual([
      'system.people_access#view',
    ]);
    expect(meta(CHECK_POLICIES_KEY, 'searchSimple')).toHaveLength(1);
  });
});
