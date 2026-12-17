import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { StaffRole } from '@prisma/client';
import { of } from 'rxjs';
import { AuthService } from './auth.service';
import { JwtParentStrategy } from './strategies/jwt-parent.strategy';
import {
  BLOCK_WHILE_VIEWING_AS_PARENT,
  ParentImpersonationInterceptor,
  withSentByStaff,
} from '../../common/auth/parent-impersonation';

jest.mock('uuid', () => ({ v4: () => 'uuid' }));
jest.mock('../students/student-search-match', () => ({
  findFamilySearchIds: jest.fn(async () => new Set([7, 8])),
}));

/** TAFSD-732: a super admin views the parent app as a family, look-only. */
describe('view the parent app as a family', () => {
  const config = {
    get: (k: string) => (k === 'JWT_REFRESH_SECRET' ? 'refresh' : 'access'),
  } as ConfigService;
  const jwt = new JwtService({});

  const admin = {
    sub: 'admin-1',
    username: 'admin',
    fullName: 'Admin One',
    role: StaffRole.SUPER_ADMIN,
    campusId: null,
    allowedClassIds: [] as number[],
    userType: 'STAFF' as const,
    permissions: [] as string[],
  };
  const family = {
    id: 7,
    household_name: 'Khan',
    deleted_at: null,
    password_hash: 'h',
    email: 'x@y.z',
    home_phone: null,
  };
  const child = {
    cc: 101,
    full_name: 'Ali Khan',
    gr_number: 'G1',
    family_id: 7,
    classes: { description: 'II' },
    campuses: { campus_name: 'GEJ' },
  };

  function service(opts: { family?: any; visible?: any[] } = {}) {
    const auditLogs = { log: jest.fn() };
    const prisma = {
      // TAFSD-758: departureFor; every child here is enrolled.
      $queryRaw: jest.fn().mockResolvedValue([]),
      families: {
        findUnique: jest
          .fn()
          .mockResolvedValue(opts.family === undefined ? family : opts.family),
        findMany: jest.fn(async ({ where }: any) =>
          [
            family,
            { ...family, id: 8, household_name: 'Ahmed', password_hash: null },
          ].filter((f) => where.id.in.includes(f.id)),
        ),
      },
      students: {
        findMany: jest.fn().mockResolvedValue(opts.visible ?? [child]),
      },
      student_guardians: { findMany: jest.fn().mockResolvedValue([]) },
      parent_change_requests: { findMany: jest.fn().mockResolvedValue([]) },
      family_refresh_tokens: { create: jest.fn(), updateMany: jest.fn() },
      fcm_device_tokens: { upsert: jest.fn() },
      audit_logs: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
    };
    const scope = {
      whereForStudents: jest.fn().mockReturnValue({ campus_id: { in: [1] } }),
    };
    const svc = new AuthService(
      {} as any,
      {} as any,
      jwt,
      config,
      prisma as any,
      {} as any,
      {} as any,
      auditLogs as any,
      scope as any,
    );
    return { svc, prisma, auditLogs, scope };
  }

  describe('starting', () => {
    it('issues a 2-hour parent token carrying the admin, with no refresh token and no push registration', async () => {
      const { svc, prisma, auditLogs } = service();
      const result = await svc.impersonateParent(admin, 7);
      const decoded = jwt.verify(result.accessToken, { secret: 'access' });
      expect(decoded).toMatchObject({
        sub: 7,
        familyId: 7,
        userType: 'PARENT',
        impersonatorId: 'admin-1',
        impersonatorName: 'Admin One',
      });
      expect(decoded.exp - decoded.iat).toBe(2 * 60 * 60);
      expect(typeof decoded.viewSessionId).toBe('string');
      expect(result).not.toHaveProperty('refreshToken');
      expect(result.impersonator).toEqual({
        id: 'admin-1',
        fullName: 'Admin One',
      });
      expect(prisma.family_refresh_tokens.updateMany).not.toHaveBeenCalled();
      expect(prisma.family_refresh_tokens.create).not.toHaveBeenCalled();
      expect(prisma.fcm_device_tokens.upsert).not.toHaveBeenCalled();
      expect(auditLogs.log).toHaveBeenCalledWith(
        expect.objectContaining({
          entity_type: 'FAMILY',
          entity_id: '7',
          action: 'IMPERSONATION_STARTED',
          field: 'view_as_parent_session',
          new_value: decoded.viewSessionId,
        }),
      );
    });

    it('is super admin only, and not from inside a staff impersonation', async () => {
      await expect(
        service().svc.impersonateParent(
          { ...admin, role: StaffRole.CAMPUS_ADMIN },
          7,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service().svc.impersonateParent({ ...admin, impersonatorId: 'x' }, 7),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('treats a missing, deleted or out-of-scope family as not found', async () => {
      await expect(
        service({ family: null }).svc.impersonateParent(admin, 7),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service({
          family: { ...family, deleted_at: new Date() },
        }).svc.impersonateParent(admin, 7),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service({ visible: [] }).svc.impersonateParent(admin, 7),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('narrows the family to the caller scope', async () => {
      const { svc, prisma, scope } = service();
      await svc.impersonateParent(admin, 7);
      expect(scope.whereForStudents).toHaveBeenCalledWith(admin);
      expect(
        prisma.students.findMany.mock.calls[0][0].where.AND,
      ).toContainEqual({ campus_id: { in: [1] } });
    });
  });

  describe('search', () => {
    it('returns [] for an empty query without touching the database', async () => {
      const { svc, prisma } = service();
      expect(await svc.searchFamiliesToViewAs(admin, '  ')).toEqual([]);
      expect(prisma.students.findMany).not.toHaveBeenCalled();
    });

    it('returns only families with a visible child, as a small projection', async () => {
      const { svc } = service();
      const rows = await svc.searchFamiliesToViewAs(admin, 'khan');
      expect(rows).toEqual([
        {
          family_id: 7,
          household_name: 'Khan',
          has_app_account: true,
          students: [
            {
              cc: 101,
              full_name: 'Ali Khan',
              gr_number: 'G1',
              class_name: 'II',
              campus_name: 'GEJ',
            },
          ],
        },
      ]);
    });

    it('is super admin only', async () => {
      await expect(
        service().svc.searchFamiliesToViewAs(
          { ...admin, role: StaffRole.EMPLOYEE },
          'khan',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('exiting', () => {
    const viewToken = (extra: object = {}, opts: object = {}) =>
      jwt.sign(
        {
          sub: 7,
          familyId: 7,
          userType: 'PARENT',
          impersonatorId: 'admin-1',
          impersonatorName: 'Admin One',
          viewSessionId: 'sess-1',
          ...extra,
        },
        { secret: 'access', ...opts },
      );

    it('cancels the session with an awaited end row, even when the token has expired', async () => {
      const { svc, prisma, auditLogs } = service();
      await svc.exitParentImpersonation(viewToken({}, { expiresIn: -10 }));
      expect(prisma.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          entity_type: 'FAMILY',
          entity_id: '7',
          action: 'IMPERSONATION_ENDED',
          field: 'view_as_parent_session',
          new_value: 'sess-1',
        }),
      });
      expect(auditLogs.log).not.toHaveBeenCalled();
    });

    it('writes one end row however many times it is called', async () => {
      const { svc, prisma } = service();
      prisma.audit_logs.findFirst.mockResolvedValue({ id: 99 });
      await svc.exitParentImpersonation(viewToken());
      expect(prisma.audit_logs.create).not.toHaveBeenCalled();
    });

    it('only records the end for a token from before session ids', async () => {
      const { svc, prisma, auditLogs } = service();
      await svc.exitParentImpersonation(
        viewToken({ viewSessionId: undefined }),
      );
      expect(prisma.audit_logs.create).not.toHaveBeenCalled();
      expect(auditLogs.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'IMPERSONATION_ENDED',
          entity_id: '7',
        }),
      );
    });

    it('ignores a real parent token, a forged token and no token', async () => {
      const { svc, prisma, auditLogs } = service();
      await svc.exitParentImpersonation(
        jwt.sign(
          { sub: 7, familyId: 7, userType: 'PARENT' },
          { secret: 'access' },
        ),
      );
      await svc.exitParentImpersonation(viewToken({}, { secret: 'wrong' }));
      await svc.exitParentImpersonation(undefined);
      expect(auditLogs.log).not.toHaveBeenCalled();
      expect(prisma.audit_logs.create).not.toHaveBeenCalled();
    });
  });

  describe('parent token check', () => {
    function strategy(
      opts: { family?: any; session?: any; ended?: boolean } = {},
    ) {
      const prisma = {
        families: {
          findUnique: jest
            .fn()
            .mockResolvedValue(
              opts.family === undefined ? family : opts.family,
            ),
        },
        audit_logs: {
          findFirst: jest.fn().mockResolvedValue(opts.ended ? { id: 5 } : null),
        },
      };
      const access = {
        resolveLiveSession: jest
          .fn()
          .mockResolvedValue(
            opts.session === undefined
              ? { isActive: true, role: StaffRole.SUPER_ADMIN }
              : opts.session,
          ),
      };
      return new JwtParentStrategy(config, prisma as any, access as any);
    }
    const viewing = {
      sub: 7,
      familyId: 7,
      userType: 'PARENT' as const,
      impersonatorId: 'admin-1',
    };

    it('lets a live super admin view a family, even one that never signed up', async () => {
      await expect(
        strategy({ family: { ...family, password_hash: null } }).validate(
          viewing,
        ),
      ).resolves.toEqual(viewing);
    });

    it('stops the session once the admin is demoted or deactivated', async () => {
      await expect(
        strategy({
          session: { isActive: true, role: StaffRole.CAMPUS_ADMIN },
        }).validate(viewing),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(
        strategy({
          session: { isActive: false, role: StaffRole.SUPER_ADMIN },
        }).validate(viewing),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(
        strategy({ session: null }).validate(viewing),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a session that has been exited, before its 2 hours are up', async () => {
      const withSession = { ...viewing, viewSessionId: 'sess-1' };
      await expect(strategy().validate(withSession)).resolves.toEqual(
        withSession,
      );
      await expect(
        strategy({ ended: true }).validate(withSession),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('still refuses a real parent whose app account was deleted', async () => {
      await expect(
        strategy({ family: { ...family, password_hash: null } }).validate({
          sub: 7,
          familyId: 7,
          userType: 'PARENT',
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('full control, with a few actions refused', () => {
    function run(method: string, user: any, blocked = false) {
      const reflector = {
        getAllAndOverride: jest.fn().mockReturnValue(blocked),
      } as unknown as Reflector;
      const auditLogs = { log: jest.fn() };
      const interceptor = new ParentImpersonationInterceptor(
        reflector,
        auditLogs as any,
      );
      const context = {
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({
            method,
            user,
            route: { path: '/api/v1/chat/messages' },
          }),
        }),
        getHandler: () => () => undefined,
        getClass: () => class {},
      } as any;
      const next = { handle: jest.fn(() => of('ok')) };
      const result = interceptor.intercept(context, next);
      result.subscribe();
      return { next, reflector, auditLogs };
    }
    const acting = {
      sub: 7,
      familyId: 7,
      userType: 'PARENT',
      impersonatorId: 'admin-1',
      impersonatorName: 'Admin One',
      viewSessionId: 'sess-1',
    };

    it('lets reads through without an audit row', () => {
      const { next, auditLogs } = run('GET', acting);
      expect(next.handle).toHaveBeenCalled();
      expect(auditLogs.log).not.toHaveBeenCalled();
    });

    it('lets changes through and records each one on the family', () => {
      for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
        const { next, auditLogs } = run(method, acting);
        expect(next.handle).toHaveBeenCalled();
        expect(auditLogs.log).toHaveBeenCalledWith(
          expect.objectContaining({
            entity_type: 'FAMILY',
            entity_id: '7',
            action: 'ACTED_AS_PARENT',
            new_value: 'sess-1',
            note: `Admin One acting as the parent: ${method} /api/v1/chat/messages`,
          }),
        );
      }
    });

    it('refuses the blocked actions', () => {
      expect(() => run('POST', acting, true)).toThrow(ForbiddenException);
    });

    it('checks the block marker on the handler', () => {
      const { reflector } = run('POST', acting);
      expect(reflector.getAllAndOverride).toHaveBeenCalledWith(
        BLOCK_WHILE_VIEWING_AS_PARENT,
        expect.any(Array),
      );
    });

    it('leaves real parents and staff alone', () => {
      for (const user of [
        { sub: 7, familyId: 7, userType: 'PARENT' },
        { ...admin, impersonatorId: 'x' },
        undefined,
      ]) {
        const { next, auditLogs } = run('POST', user, true);
        expect(next.handle).toHaveBeenCalled();
        expect(auditLogs.log).not.toHaveBeenCalled();
      }
    });
  });

  describe('sent-by-staff tag', () => {
    const acting = {
      sub: 7,
      familyId: 7,
      userType: 'PARENT',
      impersonatorId: 'admin-1',
      impersonatorName: 'Admin One',
    };

    it('adds who really sent it, keeping what was there', () => {
      expect(withSentByStaff({ tempId: 't1' }, acting)).toEqual({
        tempId: 't1',
        sent_by_staff: { id: 'admin-1', name: 'Admin One' },
      });
      expect(withSentByStaff(undefined, acting)).toEqual({
        sent_by_staff: { id: 'admin-1', name: 'Admin One' },
      });
    });

    it('leaves a real parent message untouched', () => {
      const meta = { tempId: 't1' };
      expect(
        withSentByStaff(meta, { sub: 7, familyId: 7, userType: 'PARENT' }),
      ).toBe(meta);
      expect(
        withSentByStaff(undefined, { sub: 7, familyId: 7, userType: 'PARENT' }),
      ).toBeUndefined();
    });
  });
});
