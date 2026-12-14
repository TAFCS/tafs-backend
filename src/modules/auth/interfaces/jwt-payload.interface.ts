import { StaffRole } from '@prisma/client';
import type { UserScope } from '../../../common/scope/scope.types';

export type { StaffRole };

export interface IJwtStaffPayload {
  sub: string;
  username: string;
  fullName?: string;
  role: StaffRole;
  campusId: number | null;
  allowedClassIds: number[];
  userType: 'STAFF';
  permissions: string[];
  /**
   * Tile sub-permissions the user holds, as `tileId#actionId`.
   * Absent on sessions issued before sub-permissions shipped.
   */
  actions?: string[];
  /**
   * Universal data scope. Absent on sessions issued before scope shipped,
   * which resolves to unrestricted — exactly what those sessions already had.
   */
  scope?: UserScope;
  /**
   * Set only on an impersonation token (TAFSD-361): the SUPER_ADMIN acting as
   * `sub`. Everything else in the token describes the impersonated user.
   */
  impersonatorId?: string;
  impersonatorName?: string;
}

export interface IJwtParentPayload {
  sub: number;
  familyId: number;
  userType: 'PARENT';
  /**
   * Set only when a super admin is viewing the app as this family (TAFSD-732):
   * the staff user id and name behind the session. Such a session is
   * look-only and short-lived, and never has a refresh token.
   */
  impersonatorId?: string;
  impersonatorName?: string;
  /**
   * TAFSD-732: identifies one view-as-parent session, so exiting can cancel
   * the token before it expires (an IMPERSONATION_ENDED audit row with this id).
   */
  viewSessionId?: string;
}

export type JwtPayload = IJwtStaffPayload | IJwtParentPayload;
