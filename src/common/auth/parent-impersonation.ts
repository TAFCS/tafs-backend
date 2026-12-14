import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { StaffRole } from '@prisma/client';
import { Observable, tap } from 'rxjs';
import type { IJwtParentPayload } from '../../modules/auth/interfaces/jwt-payload.interface';
import { AuditLogsService } from '../../modules/audit-logs/audit-logs.service';

/**
 * TAFSD-732: a super admin can act as a family in the parent app, with full
 * control. A few things stay refused, marked with this decorator: changing
 * the parent's password or deleting their account (either would lock the
 * real parent out), signing the family out (revokes the real parent's
 * sessions), registering the staff phone for the family's pushes, and marking
 * anything read for the parent.
 */
export const BLOCK_WHILE_VIEWING_AS_PARENT = 'blockWhileViewingAsParent';
export const BlockWhileViewingAsParent = () =>
  SetMetadata(BLOCK_WHILE_VIEWING_AS_PARENT, true);

export const VIEWING_AS_PARENT_BLOCKED_MESSAGE =
  'Not available while acting as this parent.';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isViewingAsParent(
  user: unknown,
): user is IJwtParentPayload & { impersonatorId: string } {
  const u = user as Partial<IJwtParentPayload> | null | undefined;
  return (
    u?.userType === 'PARENT' &&
    typeof u.impersonatorId === 'string' &&
    u.impersonatorId.length > 0
  );
}

/** audit_logs.field on the start and end rows; new_value is the session id. */
export const VIEW_AS_PARENT_SESSION_FIELD = 'view_as_parent_session';

/**
 * A view-as-parent token is only good while the admin behind it is still an
 * active super admin, read live like every staff session, and until its
 * session is exited (an IMPERSONATION_ENDED row for its session id; the
 * audit table's (entity_type, entity_id) index keeps this one cheap lookup).
 * No-op for a real parent's token.
 */
export async function assertViewAsParentStillAllowed(
  access: {
    resolveLiveSession(
      userId: string,
    ): Promise<{ isActive: boolean; role: StaffRole } | null>;
  },
  prisma: {
    audit_logs: {
      findFirst(args: {
        where: Record<string, unknown>;
        select: { id: true };
      }): Promise<{ id: number } | null>;
    };
  },
  payload: IJwtParentPayload,
): Promise<void> {
  if (!payload.impersonatorId) return;
  const session = await access.resolveLiveSession(payload.impersonatorId);
  if (!session?.isActive || session.role !== StaffRole.SUPER_ADMIN) {
    throw new UnauthorizedException(
      'Viewing as this parent is no longer allowed',
    );
  }
  if (!payload.viewSessionId) return;
  const ended = await prisma.audit_logs.findFirst({
    where: {
      entity_type: 'FAMILY',
      entity_id: String(payload.familyId),
      action: 'IMPERSONATION_ENDED',
      field: VIEW_AS_PARENT_SESSION_FIELD,
      new_value: payload.viewSessionId,
    },
    select: { id: true },
  });
  if (ended) {
    throw new UnauthorizedException('This view as parent has ended');
  }
}

/**
 * Who sent something while acting as a parent, stored on the message
 * (media_metadata.sent_by_staff) so the school's staff see it in the webapp.
 */
export type SentByStaff = { id: string; name: string };

export function sentByStaff(user: unknown): SentByStaff | null {
  if (!isViewingAsParent(user)) return null;
  return { id: user.impersonatorId, name: user.impersonatorName || 'Staff' };
}

/** `meta` with sent_by_staff added when the caller is acting as a parent. */
export function withSentByStaff<T extends object>(
  meta: T | null | undefined,
  user: unknown,
): (T & { sent_by_staff?: SentByStaff }) | T | null | undefined {
  const tag = sentByStaff(user);
  if (!tag) return meta;
  return { ...(meta ?? ({} as T)), sent_by_staff: tag };
}

/**
 * Global: runs after the route's guards, so `request.user` is the verified
 * session. For a super admin acting as a parent: refuses the few blocked
 * handlers, and records every other change they make on the family's audit
 * trail once it succeeds.
 */
@Injectable()
export class ParentImpersonationInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditLogs: AuditLogsService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<{
      method?: string;
      user?: unknown;
      path?: string;
      route?: { path?: string };
    }>();
    const user = req.user;
    if (!isViewingAsParent(user)) return next.handle();
    const method = (req.method ?? '').toUpperCase();
    if (READ_METHODS.has(method)) return next.handle();

    const blocked = this.reflector.getAllAndOverride<boolean>(
      BLOCK_WHILE_VIEWING_AS_PARENT,
      [context.getHandler(), context.getClass()],
    );
    if (blocked)
      throw new ForbiddenException(VIEWING_AS_PARENT_BLOCKED_MESSAGE);

    const route = `${method} ${req.route?.path ?? req.path ?? ''}`;
    return next.handle().pipe(
      tap(() => {
        void this.auditLogs.log({
          entity_type: 'FAMILY',
          entity_id: String(user.familyId),
          action: 'ACTED_AS_PARENT',
          section: 'system',
          field: VIEW_AS_PARENT_SESSION_FIELD,
          new_value: user.viewSessionId ?? null,
          changed_by: user.impersonatorName || user.impersonatorId,
          note: `${user.impersonatorName ?? 'Admin'} acting as the parent: ${route}`,
        });
      }),
    );
  }
}
