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
import type { Observable } from 'rxjs';
import type { IJwtParentPayload } from '../../modules/auth/interfaces/jwt-payload.interface';

/**
 * TAFSD-732: a super admin can view the parent app as a family. That session
 * is look-only. Every request it makes that is not a read is refused, except
 * handlers marked with this decorator: ones that only hand back a document
 * the parent could open (a voucher PDF rendered on first request).
 */
export const ALLOW_WHILE_VIEWING_AS_PARENT = 'allowWhileViewingAsParent';
export const AllowWhileViewingAsParent = () =>
  SetMetadata(ALLOW_WHILE_VIEWING_AS_PARENT, true);

export const VIEWING_AS_PARENT_READ_ONLY_MESSAGE =
  'You are viewing the app as this parent. Changes are turned off.';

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
 * Global: runs after the route's guards, so `request.user` is the verified
 * session. Refuses every non-read request from a view-as-parent session.
 */
@Injectable()
export class ParentImpersonationReadOnlyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context
      .switchToHttp()
      .getRequest<{ method?: string; user?: unknown }>();
    if (!isViewingAsParent(req.user)) return next.handle();
    if (READ_METHODS.has((req.method ?? '').toUpperCase()))
      return next.handle();
    const allowed = this.reflector.getAllAndOverride<boolean>(
      ALLOW_WHILE_VIEWING_AS_PARENT,
      [context.getHandler(), context.getClass()],
    );
    if (allowed) return next.handle();
    throw new ForbiddenException(VIEWING_AS_PARENT_READ_ONLY_MESSAGE);
  }
}
