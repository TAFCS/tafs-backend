import { departureFor } from '../../common/student-departure';
import { Injectable, UnauthorizedException, Inject, forwardRef, ConflictException, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { UsersService } from '../users/users.service';
import { PermissionsService } from '../users/permissions.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { OtpService } from '../otp/otp.service';
import {
  IJwtStaffPayload,
  IJwtParentPayload,
} from './interfaces/jwt-payload.interface';
import { LoginDto, RefreshTokenDto, VerifyCnicDto, RegisterParentDto } from './dto/login.dto';
import { SendSignupOtpDto, ForgotPasswordDto, ResetPasswordDto } from './dto/otp.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { otp_purpose, Prisma, StaffRole } from '@prisma/client';
import { FcmService } from '../../common/fcm/fcm.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ScopeService } from '../../common/scope/scope.service';
import { EMPTY_SCOPE } from '../../common/scope/scope.types';
import { encryptSecret } from '../../common/utils/reversible-secret.util';
import { compactActionKeys } from '../access/tiles.manifest';
import { auditActorLabel } from '../../common/utils/audit-actor.util';
import { findFamilySearchIds } from '../students/student-search-match';
import { VIEW_AS_PARENT_SESSION_FIELD } from '../../common/auth/parent-impersonation';

export const ACCESS_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

const ACCESS_TOKEN_TTL = '90d';
const REFRESH_TOKEN_TTL = '90d';

/**
 * An impersonation token is short-lived on purpose: when it lapses the webapp
 * falls back to the admin's own refresh cookie, which ends the impersonation.
 */
export const IMPERSONATION_TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const IMPERSONATION_TOKEN_TTL = '2h';

@Injectable()
export class AuthService {
  constructor(
    @Inject(forwardRef(() => UsersService))
    private usersService: UsersService,
    @Inject(forwardRef(() => PermissionsService))
    private permissionsService: PermissionsService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private prisma: PrismaService,
    private otpService: OtpService,
    private fcmService: FcmService,
    private auditLogs: AuditLogsService,
    private scopeService: ScopeService,
  ) {}

  // ─── Staff ─────────────────────────────────────────────────────────────────

  async loginStaff(dto: LoginDto) {
    const user = await this.usersService.findStaffByUsername(dto.username);

    if (!user || !user.is_active) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isMatch = await bcrypt.compare(dto.password, user.password_hash);
    if (!isMatch) throw new UnauthorizedException('Invalid credentials');

    return this.issueStaffSession(user);
  }

  /**
   * Refreshes a staff session.
   * `rawToken` comes from the `tafs_refresh` httpOnly cookie (never the request body).
   */
  async refreshStaffToken(rawToken: string | undefined) {
    if (!rawToken) {
      throw new UnauthorizedException('No refresh token provided');
    }

    const existing = await this.findValidStaffRefreshToken(rawToken);
    if (!existing) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    // Revoke the consumed token (rotation)
    await this.prisma.user_refresh_tokens.update({
      where: { id: existing.id },
      data: { revoked_at: new Date() },
    });

    const user = await this.prisma.users.findUnique({
      where: { id: existing.user_id },
      include: { campuses: true },
    });
    if (!user || !user.is_active) {
      throw new UnauthorizedException('Account is inactive');
    }

    return this.issueStaffSession(user);
  }

  /**
   * Full staff user projection for the webapp (same shape as login/refresh)
   * without rotating tokens or running bcrypt. Used by GET /auth/staff/me so
   * a page reload does not pay the refresh path when the access cookie is live.
   */
  async getStaffSessionUser(
    userId: string,
    impersonator?: { id: string; fullName: string } | null,
  ) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      include: { campuses: true },
    });
    if (!user || !user.is_active) {
      throw new UnauthorizedException('Account is inactive');
    }
    const staffUser = await this.buildStaffUserResponse(user);
    return { ...staffUser, impersonator: impersonator ?? null };
  }

  // ─── Impersonation (TAFSD-361) ─────────────────────────────────────────────
  //
  // Only the access cookie is swapped. The admin's own refresh cookie is left
  // in place, and no refresh token is ever issued for the impersonated user
  // (storeStaffRefreshToken revokes every existing one, which would sign them
  // out of the staff app). Exiting is a normal refresh on the admin's cookie.

  async impersonateStaff(actor: IJwtStaffPayload, targetUserId: string) {
    if (actor.impersonatorId) {
      throw new BadRequestException('Exit the current impersonation first.');
    }
    if (actor.role !== StaffRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only a super admin can impersonate.');
    }
    if (targetUserId === actor.sub) {
      throw new BadRequestException('You cannot impersonate yourself.');
    }

    const target = await this.prisma.users.findUnique({
      where: { id: targetUserId },
      include: { campuses: true },
    });
    if (!target) throw new NotFoundException('User not found');
    if (!target.is_active) {
      throw new BadRequestException('This account is inactive.');
    }
    if (target.role === StaffRole.SUPER_ADMIN) {
      throw new ForbiddenException('Another super admin cannot be impersonated.');
    }

    const actorName = actor.fullName?.trim() || actor.username;
    const staffUser = await this.buildStaffUserResponse(target);
    const payload: IJwtStaffPayload = {
      ...this.buildStaffAccessPayload(target, staffUser),
      impersonatorId: actor.sub,
      impersonatorName: actorName,
    };
    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('JWT_SECRET'),
      expiresIn: IMPERSONATION_TOKEN_TTL,
    });

    this.auditLogs.log({
      entity_type: 'USER',
      entity_id: target.id,
      action: 'IMPERSONATION_STARTED',
      section: 'system',
      changed_by: auditActorLabel(actor),
      note: `${actorName} started impersonating ${target.full_name} (${target.username}).`,
    });

    return {
      accessToken,
      user: { ...staffUser, impersonator: { id: actor.sub, fullName: actorName } },
    };
  }

  /**
   * Ends an impersonation by refreshing the admin's own session. The
   * (possibly expired) impersonation access token is used to check the
   * refresh cookie belongs to the impersonating admin, and for the audit row.
   */
  async exitImpersonation(
    rawRefreshToken: string | undefined,
    rawAccessToken: string | undefined,
  ) {
    let impersonation: IJwtStaffPayload | null = null;
    if (rawAccessToken) {
      try {
        // Signature still checked; an expired impersonation token can exit.
        impersonation = this.jwtService.verify<IJwtStaffPayload>(rawAccessToken, {
          secret: this.configService.get<string>('JWT_SECRET'),
          ignoreExpiration: true,
        });
      } catch {
        impersonation = null;
      }
    }

    if (impersonation?.impersonatorId && rawRefreshToken) {
      let refreshSub: string | null = null;
      try {
        refreshSub = this.jwtService.verify<{ sub: string }>(rawRefreshToken, {
          secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
        }).sub;
      } catch {
        refreshSub = null;
      }
      if (refreshSub !== impersonation.impersonatorId) {
        throw new UnauthorizedException('Session does not match the impersonating admin');
      }
    }

    const session = await this.refreshStaffToken(rawRefreshToken);

    if (impersonation?.impersonatorId) {
      this.auditLogs.log({
        entity_type: 'USER',
        entity_id: impersonation.sub,
        action: 'IMPERSONATION_ENDED',
        section: 'system',
        changed_by: impersonation.impersonatorName || impersonation.impersonatorId,
        note: `${impersonation.impersonatorName ?? 'Admin'} stopped impersonating ${impersonation.fullName ?? impersonation.username}.`,
      });
    }

    return session;
  }

  // ─── View the parent app as a family (TAFSD-732) ───────────────────────────
  //
  // A super admin gets a 2-hour parent access token for one family. No refresh
  // token is issued: storeParentRefreshToken revokes the family's existing
  // ones, which would sign the real parent out. The session has full control
  // except a few account-level actions, and every change is audited
  // (ParentImpersonationInterceptor). The staff side of the app keeps its own
  // session underneath; exiting cancels the token (exitParentImpersonation).

  private assertCanViewAsParent(actor: IJwtStaffPayload) {
    if (actor.impersonatorId) {
      throw new BadRequestException('Exit the current impersonation first.');
    }
    if (actor.role !== StaffRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only a super admin can view the app as a parent.');
    }
  }

  /** The caller's visible current students in each family, oldest CC first. */
  private async visibleStudentsByFamily(actor: IJwtStaffPayload, familyIds: number[]) {
    const byFamily = new Map<number, { cc: number; full_name: string; gr_number: string | null; class_name: string | null; campus_name: string | null }[]>();
    if (familyIds.length === 0) return byFamily;
    const rows = await this.prisma.students.findMany({
      where: {
        AND: [
          { family_id: { in: familyIds }, deleted_at: null },
          this.scopeService.whereForStudents(actor) as Prisma.studentsWhereInput,
        ],
      },
      select: {
        cc: true,
        full_name: true,
        gr_number: true,
        family_id: true,
        classes: { select: { description: true } },
        campuses: { select: { campus_name: true } },
      },
      orderBy: { cc: 'asc' },
    });
    for (const s of rows) {
      const list = byFamily.get(s.family_id!) ?? [];
      list.push({
        cc: s.cc,
        full_name: s.full_name,
        gr_number: s.gr_number,
        class_name: s.classes?.description ?? null,
        campus_name: s.campuses?.campus_name ?? null,
      });
      byFamily.set(s.family_id!, list);
    }
    return byFamily;
  }

  /**
   * Families the caller may view the app as, for the picker. Matches the
   * family number, household name or legacy id, or anything that finds one of
   * its children (name, CC, GR, B-form, guardian name, CNIC or phone). Only
   * families with a child in the caller's scope. Empty `q` returns [].
   */
  async searchFamiliesToViewAs(actor: IJwtStaffPayload, qRaw: string | undefined) {
    this.assertCanViewAsParent(actor);
    const q = (qRaw ?? '').trim();
    if (!q) return [];

    const matching = [...(await findFamilySearchIds(this.prisma, q))];
    const students = await this.visibleStudentsByFamily(actor, matching);
    const visibleIds = matching.filter((id) => students.has(id));
    if (visibleIds.length === 0) return [];

    const families = await this.prisma.families.findMany({
      where: { id: { in: visibleIds }, deleted_at: null },
      select: { id: true, household_name: true, password_hash: true },
    });
    const number = /^\d+$/.test(q) ? Number(q) : null;
    return families
      .sort((a, b) =>
        a.id === number ? -1 : b.id === number ? 1 : a.household_name.localeCompare(b.household_name),
      )
      .slice(0, 10)
      .map((f) => ({
        family_id: f.id,
        household_name: f.household_name,
        has_app_account: !!f.password_hash,
        students: (students.get(f.id) ?? []).slice(0, 4),
      }));
  }

  async impersonateParent(actor: IJwtStaffPayload, familyId: number) {
    this.assertCanViewAsParent(actor);

    const family = await this.prisma.families.findUnique({
      where: { id: familyId },
      select: { id: true, household_name: true, deleted_at: true },
    });
    // Missing, deleted and out-of-scope all read as not found.
    const visible = family && !family.deleted_at
      ? (await this.visibleStudentsByFamily(actor, [familyId])).has(familyId)
      : false;
    if (!family || !visible) throw new NotFoundException('Family not found');

    const actorName = actor.fullName?.trim() || actor.username;
    const viewSessionId = randomUUID();
    const payload: IJwtParentPayload = {
      sub: family.id,
      familyId: family.id,
      userType: 'PARENT',
      impersonatorId: actor.sub,
      impersonatorName: actorName,
      viewSessionId,
    };
    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('JWT_SECRET'),
      expiresIn: IMPERSONATION_TOKEN_TTL,
    });

    this.auditLogs.log({
      entity_type: 'FAMILY',
      entity_id: String(family.id),
      action: 'IMPERSONATION_STARTED',
      section: 'system',
      field: VIEW_AS_PARENT_SESSION_FIELD,
      new_value: viewSessionId,
      changed_by: auditActorLabel(actor),
      note: `${actorName} started viewing the parent app as family ${family.id} (${family.household_name}).`,
    });

    return {
      accessToken,
      expiresAt: new Date(Date.now() + IMPERSONATION_TOKEN_TTL_MS).toISOString(),
      impersonator: { id: actor.sub, fullName: actorName },
      ...(await this._fetchParentData(family.id)),
    };
  }

  /**
   * Ends a view-as-parent session: records it, and cancels the token on the
   * server (the parent strategy refuses a token whose session has an
   * IMPERSONATION_ENDED row). The token may already have expired; its
   * signature is still checked. Anything that is not a view-as-parent token is
   * ignored, so the app can call this unconditionally. Calling it twice writes
   * one row.
   */
  async exitParentImpersonation(rawAccessToken: string | undefined) {
    if (!rawAccessToken) return;
    let payload: IJwtParentPayload;
    try {
      payload = this.jwtService.verify<IJwtParentPayload>(rawAccessToken, {
        secret: this.configService.get<string>('JWT_SECRET'),
        ignoreExpiration: true,
      });
    } catch {
      return;
    }
    if (payload.userType !== 'PARENT' || !payload.impersonatorId) return;

    const row = {
      entity_type: 'FAMILY',
      entity_id: String(payload.familyId),
      action: 'IMPERSONATION_ENDED',
      section: 'system',
      changed_by: payload.impersonatorName || payload.impersonatorId,
      note: `${payload.impersonatorName ?? 'Admin'} stopped viewing the parent app as family ${payload.familyId}.`,
    };

    // Tokens issued before session ids existed can only be recorded.
    if (!payload.viewSessionId) {
      this.auditLogs.log(row);
      return;
    }

    // Written directly and awaited: this row is what cancels the token, so a
    // failure must surface rather than be swallowed like an ordinary audit row.
    const already = await this.prisma.audit_logs.findFirst({
      where: {
        entity_type: 'FAMILY',
        entity_id: row.entity_id,
        action: 'IMPERSONATION_ENDED',
        field: VIEW_AS_PARENT_SESSION_FIELD,
        new_value: payload.viewSessionId,
      },
      select: { id: true },
    });
    if (already) return;
    await this.prisma.audit_logs.create({
      data: { ...row, field: VIEW_AS_PARENT_SESSION_FIELD, new_value: payload.viewSessionId },
    });
  }

  private async buildStaffUserResponse(user: {
    id: string;
    username: string;
    full_name: string;
    role: IJwtStaffPayload['role'];
    campus_id: number | null;
    allowed_class_ids: number[] | null;
    campuses?: { campus_name: string } | null;
  }) {
    const [
      { capabilityKeys: permissions, tileIds: effectiveTileIds, actionIds: effectiveActions },
      scope,
    ] = await Promise.all([
      this.permissionsService.getEffectiveAccess(user.id, user.role),
      this.scopeService.resolveEffective(user.id),
    ]);

    const allowedClassIds = user.allowed_class_ids ?? [];

    const employeeProfile = await this.prisma.employee_profiles.findUnique({
      where: { user_id: user.id },
      select: { id: true, payroll_enabled: true },
    });

    return {
      id: user.id,
      username: user.username,
      fullName: user.full_name,
      role: user.role,
      campusId: user.campus_id,
      campusName: user.campuses?.campus_name ?? null,
      allowedClassIds,
      permissions,
      effectiveTileIds,
      effectiveActions,
      scope,
      payrollEnabled: employeeProfile?.payroll_enabled ?? true,
      hasEmployeeProfile: !!employeeProfile,
    };
  }

  private async issueStaffSession(user: {
    id: string;
    username: string;
    full_name: string;
    role: IJwtStaffPayload['role'];
    campus_id: number | null;
    allowed_class_ids: number[] | null;
    campuses?: { campus_name: string } | null;
  }) {
    const staffUser = await this.buildStaffUserResponse(user);
    const payload = this.buildStaffAccessPayload(user, staffUser);

    const { accessToken, refreshToken } =
      await this.generateTokenPair(payload);
    await this.storeStaffRefreshToken(user.id, refreshToken);

    return {
      accessToken,
      refreshToken,
      user: staffUser,
    };
  }

  private buildStaffAccessPayload(
    user: {
      id: string;
      username: string;
      full_name: string;
      role: IJwtStaffPayload['role'];
      campus_id: number | null;
    },
    staffUser: Awaited<ReturnType<AuthService['buildStaffUserResponse']>>,
  ): IJwtStaffPayload {
    const isSuperAdmin = user.role === StaffRole.SUPER_ADMIN;

    return {
      sub: user.id,
      username: user.username,
      fullName: user.full_name,
      role: user.role,
      campusId: user.campus_id,
      allowedClassIds: staffUser.allowedClassIds,
      userType: 'STAFF',
      // For SUPER_ADMIN, CASL grants Manage 'all' and TileActionGuard bypasses checks.
      // Omit the 60+ permission/action strings from the JWT to prevent exceeding
      // the browser 4KB cookie limit (which causes browser to silently drop tafs_access).
      permissions: isSuperAdmin ? [] : staffUser.permissions,
      // Compacted (`tile#*` for a tile the user holds in full) for the same
      // 4KB reason as the SUPER_ADMIN omission above: spelling out all 49
      // actions costs ~1.9KB and put a fully-privileged CAMPUS_ADMIN token
      // over the cookie limit. TileActionGuard and useTileAccess expand it.
      actions: isSuperAdmin ? [] : compactActionKeys(staffUser.effectiveActions),
      scope: isSuperAdmin ? EMPTY_SCOPE : staffUser.scope,
    };
  }

  async logoutStaff(userId: string, fcmToken?: string) {
    await this.prisma.user_refresh_tokens.updateMany({
      where: { user_id: userId, revoked_at: null },
      data: { revoked_at: new Date() },
    });

    if (fcmToken) {
      await this.fcmService
        .unregisterToken(fcmToken, { userId })
        .catch((e) =>
          console.error('Failed to unregister staff FCM token on logout:', e.message),
        );
    }
  }

  // ─── Parent ────────────────────────────────────────────────────────────────

  async loginParent(dto: LoginDto) {
    const family = await this.usersService.findParentByUsername(dto.username);

    if (!family || !family.password_hash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isMatch = await bcrypt.compare(dto.password, family.password_hash);
    if (!isMatch) throw new UnauthorizedException('Invalid credentials');

    const payload: IJwtParentPayload = {
      sub: family.id,
      familyId: family.id,
      userType: 'PARENT',
    };

    const { accessToken, refreshToken } =
      await this.generateTokenPair(payload);
    await this.storeParentRefreshToken(family.id, refreshToken);

    // If FCM token provided on login, save it immediately
    if (dto.fcmToken) {
      await this.prisma.fcm_device_tokens.upsert({
        where: { device_token: dto.fcmToken },
        update: {
          family_id: family.id,
          device_os: dto.deviceType,
          last_active_at: new Date(),
        },
        create: {
          family_id: family.id,
          device_token: dto.fcmToken,
          device_os: dto.deviceType,
        },
      }).catch(e => console.error('Failed to save FCM token on login:', e.message));
    }

    return {
      accessToken,
      refreshToken,
      ...(await this._fetchParentData(family.id)),
    };
  }

  async getParentProfile(familyId: number) {
    return this._fetchParentData(familyId);
  }

  private async _fetchParentData(familyId: number) {
    const family = await this.prisma.families.findUnique({
      where: { id: familyId },
    });
    if (!family) throw new UnauthorizedException('Account not found');

    const students = await this.prisma.students.findMany({
      where: { family_id: familyId },
      select: {
        cc: true,
        full_name: true,
        gr_number: true,
        photograph_url: true,
        academic_year: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        status: true,
        graduated_from_class_id: true,
        graduated_at: true,
        campuses: { select: { campus_name: true, campus_code: true } },
        classes: { select: { description: true, class_code: true } },
        sections: { select: { description: true } },
        graduated_from_class: { select: { description: true, class_code: true } },
      },
    });

    // TAFSD-758: left, expelled and graduated children, with the alumni lock.
    const departures = await departureFor(
      this.prisma,
      students.map((s) => s.cc),
    );

    const familyGuardians = await this.prisma.student_guardians.findMany({
      where: {
        students: { family_id: familyId },
      },
      include: { guardians: true },
    });

    const pendingRequests = await this.prisma.parent_change_requests.findMany({
      where: {
        family_id: familyId,
        status: 'PENDING',
      },
    });

    // Unique by guardian ID
    const uniqueGuardians = Array.from(
      new Map(familyGuardians.map((g) => [g.guardian_id, g])).values(),
    );

    const primaryGuardian = uniqueGuardians.find((g: any) => g.is_primary_contact);

    return {
      family: {
        id: family.id,
        email: family.email ?? '',
        householdName: family.household_name,
        homePhone: family.home_phone || null,
        photographUrl: primaryGuardian?.guardians?.photo_url ?? null,
        guardians: uniqueGuardians.map((g: any) => {
          const guardian = g.guardians;

          const guardianPendingRequests = pendingRequests.filter(
            (r) => r.guardian_id === guardian.id && !((r.requested_data as any)?.request_type === 'STUDENT_UPDATE')
          );
          const pendingFields: string[] = [];
          for (const req of guardianPendingRequests) {
            const data = req.requested_data as Record<string, any>;
            if (data) {
              Object.keys(data).forEach((key) => {
                if (key !== 'request_type' && key !== 'student_cc') {
                  pendingFields.push(key);
                }
              });
            }
          }
          const phoneCode = guardian.primary_phone_country_code ?? '+92';
          const whatsappCode = guardian.whatsapp_country_code ?? '+92';
          const phoneNum = guardian.primary_phone ?? '';
          const whatsappNum = guardian.whatsapp_number ?? '';

          return {
            id: guardian.id,
            name: guardian.full_name ? guardian.full_name.toUpperCase() : '',
            relationship: g.relationship ? g.relationship.toUpperCase() : '',
            phone: phoneNum || null,
            phoneCountryCode: phoneCode,
            photographUrl: guardian.photo_url,
            email: guardian.email_address || null,
            occupation: guardian.occupation || null,
            organization: guardian.organization || null,
            education: guardian.education_level || null,
            cnic: guardian.cnic || null,
            whatsapp: whatsappNum || null,
            whatsappCountryCode: whatsappCode,
            address: guardian.mailing_address || null,
            houseApptName: guardian.house_appt_name || null,
            areaBlock: guardian.area_block || null,
            city: guardian.city || null,
            province: guardian.province || null,
            country: guardian.country || null,
            postalCode: guardian.postal_code || null,
            jobPosition: guardian.job_position || null,
            isEmergencyContact: g.is_emergency_contact ?? false,
            pendingFields: pendingFields,
          };
        }),
      },
      students: students.map((student) => {
        const studentPendingRequests = pendingRequests.filter(
          (r) =>
            (r.requested_data as any)?.request_type === 'STUDENT_UPDATE' &&
            Number((r.requested_data as any)?.student_cc) === student.cc,
        );
        const studentPendingFields: string[] = [];
        for (const req of studentPendingRequests) {
          const data = req.requested_data as Record<string, any>;
          if (data?.changes && typeof data.changes === 'object') {
            Object.keys(data.changes).forEach((key) => {
              if (!studentPendingFields.includes(key)) {
                studentPendingFields.push(key);
              }
            });
          }
        }

        return {
          cc: student.cc,
          fullName: student.full_name,
          grNumber: student.gr_number,
          photographUrl: student.photograph_url,
          campus: student.campuses?.campus_name ?? null,
          campusCode: student.campuses?.campus_code ?? null,
          className: student.classes?.description ?? null,
          classCode: student.classes?.class_code ?? null,
          section: student.sections?.description ?? null,
          academicYear: student.academic_year,
          campusId: student.campus_id,
          classId: student.class_id,
          sectionId: student.section_id,
          enrollmentStatus: student.status,
          graduatedFromClass: student.graduated_from_class?.description ?? null,
          graduatedAt: student.graduated_at,
          pendingFields: studentPendingFields,
          departure: departures.get(student.cc) ?? null,
        };
      }),
    };
  }

  async refreshParentToken(dto: RefreshTokenDto) {
    if (!dto.refreshToken?.trim()) {
      throw new UnauthorizedException('No refresh token provided');
    }

    const existing = await this.findValidParentRefreshToken(dto.refreshToken);
    if (!existing) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    await this.prisma.family_refresh_tokens.update({
      where: { id: existing.id },
      data: { revoked_at: new Date() },
    });

    const family = await this.prisma.families.findUnique({
      where: { id: existing.family_id },
      select: {
        id: true,
        deleted_at: true,
      },
    });
    if (!family || family.deleted_at) throw new UnauthorizedException('Account not found');

    const payload: IJwtParentPayload = {
      sub: family.id,
      familyId: family.id,
      userType: 'PARENT',
    };

    const { accessToken, refreshToken } =
      await this.generateTokenPair(payload);
    await this.storeParentRefreshToken(family.id, refreshToken);

    return { accessToken, refreshToken };
  }

  async logoutParent(familyId: number, fcmToken?: string) {
    await this.prisma.family_refresh_tokens.updateMany({
      where: { family_id: familyId, revoked_at: null },
      data: { revoked_at: new Date() },
    });

    if (fcmToken) {
      await this.fcmService
        .unregisterToken(fcmToken, { familyId })
        .catch((e) =>
          console.error('Failed to unregister parent FCM token on logout:', e.message),
        );
    }
  }

  /**
   * Permanently deletes the *app account* for a parent.
   *
   * Notes:
   * - We cannot hard-delete `families` because it is linked to school records.
   * - We "delete" the account by revoking sessions and removing login capability
   *   (nulling credentials) while keeping required institutional records intact.
   */
  async deleteParentAccount(familyId: number) {
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // Revoke all refresh tokens immediately
      await tx.family_refresh_tokens.updateMany({
        where: { family_id: familyId, revoked_at: null },
        data: { revoked_at: now },
      });

      // Remove push notification tokens
      await tx.fcm_device_tokens.deleteMany({
        where: { family_id: familyId },
      });

      // Detach chat conversation from the family account (if present)
      await tx.chat_conversations.updateMany({
        where: { family_id: familyId },
        data: {
          family_id: null,
          unread_by_parent: 0,
          last_message_snippet: null,
        },
      });

      // Disable further logins + mark deleted. Keep household name (non-sensitive),
      // but remove email/password so the account cannot be accessed again.
      await tx.families.update({
        where: { id: familyId },
        data: {
          deleted_at: now,
          password_hash: null,
          email: null,
        },
      });
    });

    await this.auditLogs.log({
      entity_type: 'USER',
      entity_id: String(familyId),
      action: 'DELETED',
      changed_by: `family:${familyId}`,
      note: `Parent account deleted for family #${familyId} (credentials cleared, tokens revoked).`,
    });
  }

  // ─── Signup/Registration ───────────────────────────────────────────────────

  /**
   * Verify if a guardian with the given CNIC exists in the system
   */
  async verifyCnic(dto: VerifyCnicDto) {
    const guardian = await this.prisma.guardians.findUnique({
      where: { cnic: dto.cnic },
      select: { id: true, full_name: true },
    });

    if (!guardian) {
      return {
        exists: false,
        message: 'CNIC not found in system',
      };
    }

    return {
      exists: true,
      message: 'CNIC verified successfully',
      guardianId: guardian.id,
      guardianName: guardian.full_name ? guardian.full_name.toUpperCase() : '',
    };
  }

  /**
   * Register a parent account using a verified CNIC.
   * Attaches login credentials to the guardian's existing institutional family.
   */
  async registerParent(dto: RegisterParentDto) {
    const normalizedEmail = dto.email.toLowerCase().trim();

    // Verify OTP before any DB mutations
    const otpResult = await this.otpService.verify({
      purpose: otp_purpose.PARENT_SIGNUP,
      email: normalizedEmail,
      code: dto.otp,
    });

    const guardian = await this.prisma.guardians.findUnique({
      where: { cnic: dto.cnic },
      select: { id: true, full_name: true },
    });

    if (!guardian) {
      throw new BadRequestException('CNIC not found in system');
    }

    const resolvedFamilyId = await this._resolveFamilyIdByGuardianId(guardian.id);
    if (!resolvedFamilyId) {
      throw new BadRequestException(
        'No students linked to this CNIC. Please contact the school office.',
      );
    }

    // Defensive check: OTP's familyId must match freshly-resolved one
    if (otpResult.familyId && otpResult.familyId !== resolvedFamilyId) {
      throw new BadRequestException(
        'Verification mismatch. Please restart the signup process.',
      );
    }

    const institutionalFamily = await this.prisma.families.findUnique({
      where: { id: resolvedFamilyId },
    });

    if (!institutionalFamily) {
      throw new BadRequestException(
        'No students linked to this CNIC. Please contact the school office.',
      );
    }

    // Only block re-registration if the account is ACTIVE (not deleted) and already has credentials.
    // A soft-deleted account (deleted_at set) must always be allowed to re-register.
    if (!institutionalFamily.deleted_at && (institutionalFamily.email || institutionalFamily.password_hash)) {
      throw new ConflictException(
        this.familyAlreadyHasEmailMessage(institutionalFamily.email),
      );
    }

    const emailTakenElsewhere = await this.prisma.families.findFirst({
      where: {
        email: normalizedEmail,
        id: { not: resolvedFamilyId },
      },
    });

    if (emailTakenElsewhere) {
      throw new ConflictException('Email already in use');
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const family = await this.prisma.families.update({
      where: { id: resolvedFamilyId },
      data: {
        email: normalizedEmail,
        password_hash: passwordHash,
        household_name: guardian.full_name || institutionalFamily.household_name,
        deleted_at: null, // Clear soft-delete flag in case the account was previously deleted and is being re-registered
      },
    });

    // Generate tokens
    const payload: IJwtParentPayload = {
      sub: family.id,
      familyId: family.id,
      userType: 'PARENT',
    };

    const { accessToken, refreshToken } =
      await this.generateTokenPair(payload);
    await this.storeParentRefreshToken(family.id, refreshToken);

    // If FCM token provided on registration, save it immediately
    if (dto.fcmToken) {
      await this.prisma.fcm_device_tokens.upsert({
        where: { device_token: dto.fcmToken },
        update: {
          family_id: family.id,
          device_os: dto.deviceType,
          last_active_at: new Date(),
        },
        create: {
          family_id: family.id,
          device_token: dto.fcmToken,
          device_os: dto.deviceType,
        },
      }).catch(e => console.error('Failed to save FCM token on registration:', e.message));
    }

    await this.auditLogs.log({
      entity_type: 'USER',
      entity_id: String(family.id),
      action: 'CREATED',
      changed_by: `family:${family.id}`,
      note: `Parent account registered for family #${family.id} (email ${normalizedEmail}, guardian ${guardian.full_name || guardian.id}, CNIC verified).`,
    });

    return {
      accessToken,
      refreshToken,
      ...(await this._fetchParentData(family.id)),
    };
  }

  // ─── Signup OTP ────────────────────────────────────────────────────────────

  async sendSignupOtp(dto: SendSignupOtpDto) {
    const guardian = await this.prisma.guardians.findUnique({
      where: { cnic: dto.cnic },
      select: { id: true },
    });

    if (!guardian) {
      throw new BadRequestException('CNIC not found in system');
    }

    const resolvedFamilyId = await this._resolveFamilyIdByGuardianId(guardian.id);
    if (!resolvedFamilyId) {
      throw new BadRequestException(
        'No students linked to this CNIC. Please contact the school office.',
      );
    }

    const institutionalFamily = await this.prisma.families.findUnique({
      where: { id: resolvedFamilyId },
    });

    if (!institutionalFamily) {
      throw new BadRequestException(
        'No students linked to this CNIC. Please contact the school office.',
      );
    }

    // Only block re-registration if the account is ACTIVE (not deleted) and already has credentials.
    // A soft-deleted account (deleted_at set) must always be allowed to re-register.
    if (!institutionalFamily.deleted_at && (institutionalFamily.email || institutionalFamily.password_hash)) {
      throw new ConflictException(
        this.familyAlreadyHasEmailMessage(institutionalFamily.email),
      );
    }

    const normalizedEmail = dto.email.toLowerCase().trim();
    const emailTakenElsewhere = await this.prisma.families.findFirst({
      where: {
        email: normalizedEmail,
        id: { not: resolvedFamilyId },
      },
    });

    if (emailTakenElsewhere) {
      throw new ConflictException('Email already in use');
    }

    await this.otpService.issue({
      purpose: otp_purpose.PARENT_SIGNUP,
      email: normalizedEmail,
      familyId: resolvedFamilyId,
      cnic: dto.cnic,
    });
  }

  // ─── Forgot / Reset Password ─────────────────────────────────────────────

  async forgotPasswordParent(dto: ForgotPasswordDto) {
    const normalizedEmail = dto.email.toLowerCase().trim();

    const family = await this.prisma.families.findFirst({
      where: {
        email: normalizedEmail,
        deleted_at: null,
        password_hash: { not: null },
      },
      orderBy: { created_at: 'desc' },
    });

    if (!family) {
      throw new NotFoundException('Your mail is not linked to any family');
    }

    await this.otpService.issue({
      purpose: otp_purpose.PARENT_FORGOT_PASSWORD,
      email: normalizedEmail,
      familyId: family.id,
    });
  }

  async forgotPasswordStaff(dto: ForgotPasswordDto) {
    const normalizedEmail = dto.email.toLowerCase().trim();

    const user = await this.prisma.users.findUnique({
      where: { email: normalizedEmail },
    });

    if (user && user.is_active && !user.deleted_at) {
      await this.otpService.issue({
        purpose: otp_purpose.STAFF_FORGOT_PASSWORD,
        email: normalizedEmail,
        userId: user.id,
      });
    }
    // Always return success to prevent email enumeration
  }

  async resetPasswordParent(dto: ResetPasswordDto) {
    const otpResult = await this.otpService.verify({
      purpose: otp_purpose.PARENT_FORGOT_PASSWORD,
      email: dto.email,
      code: dto.code,
    });

    if (!otpResult.familyId) {
      throw new BadRequestException('Invalid or expired code');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.families.update({
      where: { id: otpResult.familyId },
      data: { password_hash: passwordHash },
    });

    // Revoke all existing refresh tokens, forcing re-login on all devices
    await this.logoutParent(otpResult.familyId);
    await this.prisma.fcm_device_tokens.deleteMany({
      where: { family_id: otpResult.familyId },
    });

    await this.auditLogs.log({
      entity_type: 'USER',
      entity_id: String(otpResult.familyId),
      action: 'UPDATED',
      field: 'password',
      changed_by: `family:${otpResult.familyId}`,
      note: `Parent password reset via OTP for family #${otpResult.familyId} (email ${dto.email.toLowerCase().trim()}); sessions revoked.`,
    });
  }

  async resetPasswordStaff(dto: ResetPasswordDto) {
    const otpResult = await this.otpService.verify({
      purpose: otp_purpose.STAFF_FORGOT_PASSWORD,
      email: dto.email,
      code: dto.code,
    });

    if (!otpResult.userId) {
      throw new BadRequestException('Invalid or expired code');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.users.update({
      where: { id: otpResult.userId },
      data: { password_hash: passwordHash, password_reveal: encryptSecret(dto.newPassword) },
    });

    // Revoke all existing refresh tokens, forcing re-login on all devices
    await this.logoutStaff(otpResult.userId);
    await this.prisma.fcm_device_tokens.deleteMany({
      where: { user_id: otpResult.userId },
    });

    await this.auditLogs.log({
      entity_type: 'USER',
      entity_id: otpResult.userId,
      action: 'UPDATED',
      field: 'password',
      changed_by: otpResult.userId,
      note: `Staff password reset via OTP for user ${otpResult.userId} (email ${dto.email.toLowerCase().trim()}); sessions revoked.`,
    });
  }

  async changePasswordParent(familyId: number, dto: ChangePasswordDto) {
    const family = await this.prisma.families.findUnique({
      where: { id: familyId },
      select: { password_hash: true },
    });

    if (!family?.password_hash) {
      throw new UnauthorizedException('Account not found');
    }

    const isMatch = await bcrypt.compare(dto.currentPassword, family.password_hash);
    if (!isMatch) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 10);
    await this.prisma.families.update({
      where: { id: familyId },
      data: { password_hash: passwordHash },
    });

    await this.auditLogs.log({
      entity_type: 'USER',
      entity_id: String(familyId),
      action: 'UPDATED',
      field: 'password',
      changed_by: `family:${familyId}`,
      note: `Parent changed password for family #${familyId}.`,
    });
  }

  async changePasswordStaff(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: { password_hash: true, is_active: true },
    });

    if (!user?.password_hash || !user.is_active) {
      throw new UnauthorizedException('Account not found');
    }

    const isMatch = await bcrypt.compare(dto.currentPassword, user.password_hash);
    if (!isMatch) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 10);
    await this.prisma.users.update({
      where: { id: userId },
      data: { password_hash: passwordHash, password_reveal: encryptSecret(dto.newPassword) },
    });

    await this.auditLogs.log({
      entity_type: 'USER',
      entity_id: userId,
      action: 'UPDATED',
      field: 'password',
      changed_by: userId,
      note: `Staff changed password for user ${userId}.`,
    });
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  /**
   * Resolve the institutional family for a guardian via student_guardians → students.family_id.
   */
  private async _resolveFamilyIdByGuardianId(
    guardianId: number,
  ): Promise<number | null> {
    const links = await this.prisma.student_guardians.findMany({
      where: { guardian_id: guardianId },
      include: {
        students: {
          select: { family_id: true, deleted_at: true },
        },
      },
    });

    const familyIds = new Set<number>();
    for (const link of links) {
      const student = link.students;
      if (student && !student.deleted_at && student.family_id) {
        familyIds.add(student.family_id);
      }
    }

    if (familyIds.size === 0) {
      return null;
    }

    if (familyIds.size > 1) {
      throw new BadRequestException(
        'Multiple households found for this CNIC. Please contact the school office.',
      );
    }

    return [...familyIds][0];
  }

  private async generateTokenPair(
    payload: IJwtStaffPayload | IJwtParentPayload,
  ) {
    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('JWT_SECRET'),
      expiresIn: ACCESS_TOKEN_TTL,
    });

    // Refresh token carries minimal data — just sub + userType
    const refreshToken = this.jwtService.sign(
      { sub: payload.sub, userType: payload.userType },
      {
        secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: REFRESH_TOKEN_TTL,
      },
    );

    return { accessToken, refreshToken };
  }

  private async storeStaffRefreshToken(userId: string, rawToken: string) {
    const tokenHash = await bcrypt.hash(rawToken, 10);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
    // Revoke all existing tokens before inserting so the table stays lean
    // and validation only ever needs one bcrypt.compare.
    await this.prisma.user_refresh_tokens.updateMany({
      where: { user_id: userId, revoked_at: null },
      data: { revoked_at: new Date() },
    });
    await this.prisma.user_refresh_tokens.create({
      data: { user_id: userId, token_hash: tokenHash, expires_at: expiresAt },
    });
  }

  private async storeParentRefreshToken(familyId: number, rawToken: string) {
    const tokenHash = await bcrypt.hash(rawToken, 10);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
    // Same cleanup as staff tokens.
    await this.prisma.family_refresh_tokens.updateMany({
      where: { family_id: familyId, revoked_at: null },
      data: { revoked_at: new Date() },
    });
    await this.prisma.family_refresh_tokens.create({
      data: {
        family_id: familyId,
        token_hash: tokenHash,
        expires_at: expiresAt,
      },
    });
  }

  private async findValidStaffRefreshToken(rawToken: string) {
    // 1. Verify signature + expiry to safely extract the subject
    let decoded: { sub: string; userType: string };
    try {
      decoded = this.jwtService.verify<{ sub: string; userType: string }>(
        rawToken,
        { secret: this.configService.get<string>('JWT_REFRESH_SECRET') },
      );
    } catch {
      return null;
    }
    if (decoded.userType !== 'STAFF') {
      return null;
    }

    // 2. Narrow DB lookup to this user's active, non-expired tokens
    const tokens = await this.prisma.user_refresh_tokens.findMany({
      where: {
        user_id: decoded.sub,
        revoked_at: null,
        expires_at: { gt: new Date() },
      },
    });

    // 3. Bcrypt compare to find the matching token record
    for (const token of tokens) {
      const isMatch = await bcrypt.compare(rawToken, token.token_hash);
      if (isMatch) return token;
    }
    return null;
  }

  private async findValidParentRefreshToken(rawToken: string) {
    let decoded: { sub: number; userType: string };
    try {
      decoded = this.jwtService.verify<{ sub: number; userType: string }>(
        rawToken,
        { secret: this.configService.get<string>('JWT_REFRESH_SECRET') },
      );
    } catch {
      return null;
    }
    if (decoded.userType !== 'PARENT') {
      return null;
    }

    const tokens = await this.prisma.family_refresh_tokens.findMany({
      where: {
        family_id: Number(decoded.sub),
        revoked_at: null,
        expires_at: { gt: new Date() },
      },
    });

    for (const token of tokens) {
      const isMatch = await bcrypt.compare(rawToken, token.token_hash);
      if (isMatch) return token;
    }
    return null;
  }

  /** Message when family already completed portal signup with an email. */
  private familyAlreadyHasEmailMessage(email: string | null | undefined): string {
    const registered = email?.trim();
    if (registered) {
      return `Your family already has a registered email, the email is: ${registered}`;
    }
    return 'Your family already has a registered account. Please log in.';
  }
}
