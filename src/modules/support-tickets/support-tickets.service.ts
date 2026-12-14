import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
  forwardRef,
} from '@nestjs/common';
import { renderNotification } from '../../utils/notification-templates.util';
import {
  ChatMessageType,
  MessageStatus,
  Prisma,
  StaffRole,
  TicketCategory,
  TicketEventType,
  TicketQueueAssignment,
  TicketStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  IJwtParentPayload,
  IJwtStaffPayload,
} from '../auth/interfaces/jwt-payload.interface';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ChatGateway } from '../chat/chat.gateway';
import { FcmService } from '../../common/fcm/fcm.service';
import {
  ORIGINATION_OPTIONS,
  canSeeClosedTicket,
  closedTicketVisibilityWhere,
  laneFor,
} from '../../common/support-ticket-routing';
import { TicketRoutingService } from './routing/ticket-routing.service';
import { CreateTicketDto } from './dto/create-ticket.dto';
import { CreateFlowTicketDto } from './flow/dto/ticket-flow.dto';
import { TicketFlowService, type FlowOrigin } from './flow/ticket-flow.service';
import { CreateTicketMessageDto } from './dto/create-ticket-message.dto';
import { ReviewTicketMessageDto } from './dto/review-ticket-message.dto';
import { EditTicketMessageDto } from './dto/edit-ticket-message.dto';
import { CloseTicketDto } from './dto/close-ticket.dto';
import { MoveTicketDto } from './dto/move-ticket.dto';
import {
  parseSentStatusFilter,
  sentReplySnippet,
  ticketTopicLabel,
} from './support-tickets-sent';

import { ScopeService } from '../../common/scope/scope.service';
import { isViewingAsParent, sentByStaff, withSentByStaff } from '../../common/auth/parent-impersonation';

const MAX_OPEN_TICKETS_PER_FAMILY = 10;

/** Optional ?lane= filter on ticket lists: one or more comma-separated lane keys (TAFSD-447). */
function laneWhere(laneKeys?: string): Prisma.support_ticketsWhereInput {
  const keys = (laneKeys ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  return keys.length ? { lane: { key: { in: keys } } } : {};
}

const ticketInclude = {
  families: {
    select: {
      id: true,
      household_name: true,
      students: {
        where: { deleted_at: null },
        select: {
          cc: true,
          campus_id: true,
          class_id: true,
          section_id: true,
          classes: { select: { segment_id: true } },
        },
      },
    },
  },
  students: {
    select: {
      cc: true,
      full_name: true,
      photograph_url: true,
      photo_blue_bg_url: true,
      gr_number: true,
      primary_phone: true,
      whatsapp_number: true,
      whatsapp_country_code: true,
      campus_id: true,
      class_id: true,
      section_id: true,
      classes: { select: { description: true, segment_id: true } },
      sections: { select: { description: true } },
      campuses: { select: { campus_name: true } },
    },
  },
  current_assignee: {
    select: { id: true, full_name: true, username: true, role: true },
  },
  lane: {
    select: { id: true, key: true, name: true, name_ur: true, icon: true, color: true, is_active: true },
  },
} satisfies Prisma.support_ticketsInclude;

@Injectable()
export class SupportTicketsService {
  private readonly logger = new Logger(SupportTicketsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcmService: FcmService,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
    private readonly auditLogs: AuditLogsService,
    private readonly scope: ScopeService,
    private readonly routing: TicketRoutingService,
    private readonly flow: TicketFlowService,
  ) {}

  private studentScopeWhere(staff?: IJwtStaffPayload) {
    if (!staff) return {};
    const studentScope = this.scope.whereForStudents(staff);
    const hasScope = Object.keys(studentScope).length > 0;
    if (!hasScope) return {};
    return {
      OR: [
        { students: { deleted_at: null, ...studentScope } },
        {
          student_id: null,
          families: {
            students: {
              some: {
                deleted_at: null,
                ...studentScope,
              },
            },
          },
        },
      ],
    };
  }

  getOriginationOptions() {
    return ORIGINATION_OPTIONS;
  }

  async listParentTickets(
    parent: IJwtParentPayload,
    status?: 'open' | 'closed',
    take = 50,
    skip = 0,
    laneKey?: string,
  ) {
    const statusFilter =
      status === 'closed'
        ? { status: TicketStatus.CLOSED }
        : status === 'open'
          ? { status: { in: [TicketStatus.OPEN, TicketStatus.ASSIGNED] } }
          : {};

    const [items, total] = await Promise.all([
      this.prisma.support_tickets.findMany({
        where: { family_id: parent.familyId, ...statusFilter, ...laneWhere(laneKey) },
        include: ticketInclude,
        orderBy: { last_message_at: 'desc' },
        take,
        skip,
      }),
      this.prisma.support_tickets.count({
        where: { family_id: parent.familyId, ...statusFilter, ...laneWhere(laneKey) },
      }),
    ]);

    return { items, total, take, skip };
  }

  async listMyQueue(staff: IJwtStaffPayload, take = 50, skip = 0, laneKey?: string) {
    const where = {
      status: { in: [TicketStatus.OPEN, TicketStatus.ASSIGNED] },
      current_assignee_id: staff.sub,
      ...laneWhere(laneKey),
    };

    const [items, total] = await Promise.all([
      this.prisma.support_tickets.findMany({
        where,
        include: ticketInclude,
        orderBy: { last_message_at: 'desc' },
        take,
        skip,
      }),
      this.prisma.support_tickets.count({ where }),
    ]);

    return { items, total, take, skip };
  }

  /**
   * Open tickets waiting in the queues the caller belongs to (claimed or not).
   * Kept at /finance-queue for app compatibility; super admins see every queue.
   */
  async listFinanceQueue(staff: IJwtStaffPayload, take = 50, skip = 0, laneKey?: string) {
    const queueIds =
      staff.role === 'SUPER_ADMIN' ? null : await this.routing.queueIdsFor(staff.sub);
    if (queueIds && queueIds.length === 0) return { items: [], total: 0, take, skip };

    const where = {
      routed_queue_id: queueIds ? { in: queueIds } : { not: null },
      status: { in: [TicketStatus.OPEN, TicketStatus.ASSIGNED] },
      ...this.studentScopeWhere(staff),
      ...laneWhere(laneKey),
    };

    const [items, total] = await Promise.all([
      this.prisma.support_tickets.findMany({
        where,
        include: ticketInclude,
        orderBy: { last_message_at: 'desc' },
        take,
        skip,
      }),
      this.prisma.support_tickets.count({ where }),
    ]);

    return { items, total, take, skip };
  }

  /** The caller's ticket queues, so clients know whether to show a queue tab. */
  listMyQueues(staff: IJwtStaffPayload) {
    return this.routing.queuesFor(staff.sub);
  }

  /** Who the current assignee can transfer this ticket to: the other active members of its queue. */
  async listTransferTargets(ticketId: string, staff: IJwtStaffPayload) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
      select: { routed_queue_id: true, current_assignee_id: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (!ticket.routed_queue_id) return [];
    const members = await this.routing.activeMembers(ticket.routed_queue_id);
    return members.filter((m) => m.id !== staff.sub);
  }

  async listOversightQueue(staff: IJwtStaffPayload, take = 50, skip = 0, laneKey?: string) {
    if (staff.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Super Admin access required');
    }

    const where = {
      status: { in: [TicketStatus.OPEN, TicketStatus.ASSIGNED] },
      ...this.studentScopeWhere(staff),
      ...laneWhere(laneKey),
    };

    const [items, total] = await Promise.all([
      this.prisma.support_tickets.findMany({
        where,
        include: ticketInclude,
        orderBy: { last_message_at: 'desc' },
        take,
        skip,
      }),
      this.prisma.support_tickets.count({ where }),
    ]);

    return { items, total, take, skip };
  }

  async listClosedTickets(staff: IJwtStaffPayload, take = 50, skip = 0, laneKey?: string) {
    const queueIds = await this.routing.queueIdsFor(staff.sub);
    const where = {
      AND: [closedTicketVisibilityWhere(staff, queueIds), this.studentScopeWhere(staff), laneWhere(laneKey)],
    };

    const [items, total] = await Promise.all([
      this.prisma.support_tickets.findMany({
        where,
        include: {
          ...ticketInclude,
          events: {
            where: {
              event_type: {
                in: [
                  TicketEventType.CLOSED_BY_STAFF,
                  TicketEventType.CLOSED_BY_PARENT,
                ],
              },
            },
            orderBy: { created_at: 'desc' },
            take: 1,
            select: { note: true, event_type: true, created_at: true },
          },
        },
        orderBy: { closed_at: 'desc' },
        take,
        skip,
      }),
      this.prisma.support_tickets.count({ where }),
    ]);

    return {
      items: items.map(({ events, ...ticket }) => ({
        ...ticket,
        closing_note: events[0]?.note?.trim() || null,
      })),
      total,
      take,
      skip,
    };
  }

  async listPendingApprovals(staff: IJwtStaffPayload, take = 50, skip = 0) {
    if (staff.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Super Admin access required');
    }

    const scopeWhere = this.studentScopeWhere(staff);
    const where = {
      status: MessageStatus.PENDING,
      sender_type: 'STAFF' as const,
      deleted_at: null,
      ...(Object.keys(scopeWhere).length > 0 ? { ticket: scopeWhere } : {}),
    };

    return this.prisma.ticket_messages.findMany({
      where,
      orderBy: { created_at: 'asc' },
      take,
      skip,
      include: {
        sender_user: { select: { id: true, full_name: true, role: true } },
        ticket: {
          include: {
            families: { select: { id: true, household_name: true } },
            students: { select: { cc: true, full_name: true } },
          },
        },
      },
    });
  }

  /**
   * The caller's own ticket replies, newest first, with the review status a
   * super admin gave each (TAFSD-536 "Sent" view). Always pinned to
   * sender_user_id = caller: nobody, super admin included, reads another
   * person's replies through this list. `counts` ignores the status filter so
   * every chip shows its total.
   */
  async listSentReplies(
    staff: IJwtStaffPayload,
    statusFilter?: string,
    take = 50,
    skip = 0,
  ) {
    const statuses = parseSentStatusFilter(statusFilter);
    const own: Prisma.ticket_messagesWhereInput = {
      sender_type: 'STAFF',
      sender_user_id: staff.sub,
      deleted_at: null,
    };
    const where: Prisma.ticket_messagesWhereInput = statuses
      ? { ...own, status: { in: statuses } }
      : own;

    const [rows, total, grouped] = await Promise.all([
      this.prisma.ticket_messages.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take,
        skip,
        select: {
          id: true,
          message_type: true,
          content: true,
          status: true,
          created_at: true,
          reviewed_at: true,
          review_comment: true,
          reviewer: { select: { id: true, full_name: true } },
          ticket: {
            select: {
              id: true,
              status: true,
              category: true,
              subtopic: true,
              flow_path: true,
              lane: { select: { key: true, name: true, name_ur: true, icon: true, color: true, is_active: true } },
              families: { select: { id: true, household_name: true } },
              students: { select: { cc: true, full_name: true } },
            },
          },
        },
      }),
      this.prisma.ticket_messages.count({ where }),
      this.prisma.ticket_messages.groupBy({
        by: ['status'],
        where: own,
        _count: { _all: true },
      }),
    ]);

    const byStatus = new Map(grouped.map((g) => [g.status, g._count._all]));
    const pending = byStatus.get(MessageStatus.PENDING) ?? 0;
    const approved = byStatus.get(MessageStatus.APPROVED) ?? 0;
    const rejected = byStatus.get(MessageStatus.REJECTED) ?? 0;

    const items = rows.map(({ content, ticket, ...message }) => ({
      ...message,
      snippet: sentReplySnippet(message.message_type, content),
      ticket: {
        id: ticket.id,
        status: ticket.status,
        category: ticket.category,
        subtopic: ticket.subtopic,
        flow_path: ticket.flow_path,
        topic: ticketTopicLabel(ticket),
        lane: ticket.lane,
        lane_name: ticket.lane?.name ?? null,
        families: ticket.families,
        students: ticket.students,
      },
    }));

    return {
      items,
      total,
      take,
      skip,
      counts: { all: pending + approved + rejected, pending, approved, rejected },
    };
  }

  async getTicketById(
    id: string,
    actor: IJwtStaffPayload | IJwtParentPayload,
    take = 100,
    skip = 0,
  ) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id },
      include: ticketInclude,
    });
    if (!ticket) throw new NotFoundException('Ticket not found');

    const queueIds = await this.assertCanViewTicket(ticket, actor);

    const messageWhere = this.messageVisibilityWhere(actor, ticket);

    const [messages, messageTotal] = await Promise.all([
      this.prisma.ticket_messages.findMany({
        where: { ticket_id: id, ...messageWhere },
        orderBy: { created_at: 'desc' },
        take,
        skip,
        include: {
          sender_user: { select: { id: true, full_name: true, role: true } },
          sender_guardian: { select: { id: true, full_name: true } },
          reviewer: { select: { id: true, full_name: true } },
        },
      }),
      this.prisma.ticket_messages.count({
        where: { ticket_id: id, ...messageWhere },
      }),
    ]);

    const eventWhere = this.eventVisibilityWhere(actor);

    const events = await this.prisma.ticket_events.findMany({
      where: { ticket_id: id, ...eventWhere },
      orderBy: { created_at: 'asc' },
      include: {
        actor_user: { select: { id: true, full_name: true } },
        from_user: { select: { id: true, full_name: true } },
        to_user: { select: { id: true, full_name: true } },
      },
    });

    const parentLastRead = ticket.parent_last_read_at;
    const staffLastRead = ticket.staff_last_read_at;

    return {
      ...ticket,
      messages: messages.map((m) => {
        const isReadByRecipient =
          m.sender_type === 'STAFF'
            ? m.is_read ||
              (!!parentLastRead && m.created_at <= parentLastRead)
            : m.is_read ||
              (!!staffLastRead && m.created_at <= staffLastRead);
        return {
          ...this.presentTicketMessage(m),
          is_read: isReadByRecipient,
        };
      }),
      messageTotal,
      events,
      viewer_actions:
        actor.userType === 'PARENT'
          ? null
          : await this.viewerActions(ticket, actor as IJwtStaffPayload, queueIds),
    };
  }

  /**
   * What the staff viewer may do on this ticket. Clients render actions from
   * this instead of re-deriving them from role names, so routing changes made
   * on the dashboard reach the apps without a release.
   */
  private async viewerActions(
    ticket: {
      status: TicketStatus;
      current_assignee_id: string | null;
      routed_queue_id: number | null;
      routed_role: StaffRole;
    },
    staff: IJwtStaffPayload,
    queueIds: number[],
  ) {
    const open = ticket.status !== TicketStatus.CLOSED;
    const isAssignee = ticket.current_assignee_id === staff.sub;
    const inQueue = ticket.routed_queue_id != null && queueIds.includes(ticket.routed_queue_id);
    const queue =
      inQueue && ticket.routed_queue_id != null
        ? await this.prisma.ticket_queues.findUnique({
            where: { id: ticket.routed_queue_id },
            select: { allow_forward: true },
          })
        : null;
    return {
      claim: open && inQueue && ticket.current_assignee_id === null,
      transfer: open && inQueue && isAssignee,
      forward: open && isAssignee && this.canForward(staff, ticket, queue?.allow_forward ?? false),
      reply: open && (isAssignee || staff.role === 'SUPER_ADMIN'),
      move: open && this.canMove(staff, ticket, queueIds),
    };
  }

  private canForward(
    staff: IJwtStaffPayload,
    ticket: { routed_queue_id: number | null },
    queueAllowsForward: boolean,
  ) {
    // Tickets routed before queues existed still forward the old way.
    if (ticket.routed_queue_id == null) return staff.role === 'GENERAL_RESPONDENT';
    return queueAllowsForward;
  }

  /** Old-app ticket: category + subtopic text from the fixed wizard. */
  async createTicket(parent: IJwtParentPayload, dto: CreateTicketDto) {
    const origin = await this.flow.legacyOrigin(dto.category, dto.subtopic, dto.studentId != null);
    return this.openTicket(parent, origin, dto.studentId ?? null, dto.description, dto.mediaMetadata);
  }

  /** The published ticket flow for the parent app to walk (TAFSD-447). */
  getParentFlow(parent: IJwtParentPayload) {
    return this.flow.parentFlow(parent.familyId);
  }

  listLanes() {
    return this.flow.lanes();
  }

  /** New-app ticket: the server re-walks the submitted path before anything is stored. */
  async createFlowTicket(parent: IJwtParentPayload, dto: CreateFlowTicketDto) {
    const student = dto.studentId != null ? await this.studentPlacement(dto.studentId, parent.familyId) : null;
    const origin = await this.flow.resolvePath(parent.familyId, dto.flowVersion, dto.path, student);
    const description = dto.description.trim();
    if (description.length < origin.min_length) {
      throw new BadRequestException(`Please describe the issue in at least ${origin.min_length} characters`);
    }
    return this.openTicket(parent, origin, dto.studentId ?? null, description, dto.mediaMetadata);
  }

  private async openTicket(
    parent: IJwtParentPayload,
    origin: FlowOrigin,
    studentId: number | null,
    description: string,
    mediaMetadata?: Record<string, unknown>,
  ) {
    const dto = { category: origin.category, subtopic: origin.subtopic, studentId, description, mediaMetadata };
    // TAFSD-732: a super admin acting as the parent; staff see who really opened it.
    const staffTag = sentByStaff(parent);
    const openCount = await this.prisma.support_tickets.count({
      where: {
        family_id: parent.familyId,
        status: { in: [TicketStatus.OPEN, TicketStatus.ASSIGNED] },
      },
    });
    if (openCount >= MAX_OPEN_TICKETS_PER_FAMILY) {
      throw new BadRequestException(
        `Maximum of ${MAX_OPEN_TICKETS_PER_FAMILY} open tickets allowed`,
      );
    }

    const routing = await this.resolveRouting(parent.familyId, origin, studentId);
    if (routing.note) {
      this.logger.warn(`Ticket for family ${parent.familyId} routed with fallback: ${routing.note}`);
    }

    const guardian = await this.prisma.guardians.findFirst({
      where: {
        student_guardians: {
          some: { students: { family_id: parent.familyId, deleted_at: null } },
        },
        deleted_at: null,
      },
      orderBy: { id: 'asc' },
    });

    const ticket = await this.prisma.$transaction(async (tx) => {
      const created = await tx.support_tickets.create({
        data: {
          family_id: parent.familyId,
          category: dto.category,
          subtopic: dto.subtopic,
          student_id: dto.studentId ?? null,
          description: dto.description,
          status: routing.status,
          current_assignee_id: routing.assigneeId,
          routed_role: routing.routedRole,
          routed_queue_id: routing.queueId,
          routed_rule_id: routing.ruleId,
          routing_note: routing.note,
          lane_id: origin.lane_id,
          flow_version: origin.flow_version,
          leaf_node_key: origin.leaf_node_key,
          flow_path: origin.flow_path ? (origin.flow_path as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
          opened_by_guardian_id: guardian?.id ?? null,
          last_message_snippet: dto.description.slice(0, 50),
        },
        include: ticketInclude,
      });

      if (dto.mediaMetadata) {
        await tx.ticket_messages.create({
          data: {
            ticket_id: created.id,
            sender_type: 'GUARDIAN',
            sender_guardian_id: guardian?.id ?? null,
            message_type: ChatMessageType.DOCUMENT,
            content: dto.description,
            media_metadata: withSentByStaff(dto.mediaMetadata, parent) as object,
            status: MessageStatus.APPROVED,
          },
        });
      } else {
        await tx.ticket_messages.create({
          data: {
            ticket_id: created.id,
            sender_type: 'GUARDIAN',
            sender_guardian_id: guardian?.id ?? null,
            message_type: ChatMessageType.TEXT,
            content: dto.description,
            ...(staffTag ? { media_metadata: { sent_by_staff: staffTag } } : {}),
            status: MessageStatus.APPROVED,
          },
        });
      }

      await tx.ticket_events.create({
        data: {
          ticket_id: created.id,
          event_type: TicketEventType.CREATED,
          actor_guardian_id: guardian?.id ?? null,
          ...(staffTag ? { note: `Opened by ${staffTag.name} acting as the parent` } : {}),
        },
      });

      return created;
    });

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticket.id,
      action: TicketEventType.CREATED,
      changed_by: staffTag
        ? `${staffTag.name} (acting as family:${parent.familyId})`
        : `family:${parent.familyId}`,
      student_id: dto.studentId ?? null,
      note: [
        this.ticketContextLabel(ticket),
        `status ${ticket.status}`,
        dto.description ? `description: ${dto.description.slice(0, 120)}${dto.description.length > 120 ? '…' : ''}` : null,
      ].filter(Boolean).join(' — '),
    });

    await this.chatGateway.broadcastTicketCreated(ticket);
    await this.notifyStaffTicketCreated(ticket);
    return ticket;
  }

  async claimTicket(ticketId: string, staff: IJwtStaffPayload) {
    const queueIds = await this.routing.queueIdsFor(staff.sub);
    if (queueIds.length === 0) {
      throw new ForbiddenException('Only members of a ticket queue can claim tickets');
    }

    const result = await this.prisma.support_tickets.updateMany({
      where: {
        id: ticketId,
        routed_queue_id: { in: queueIds },
        status: TicketStatus.OPEN,
        current_assignee_id: null,
      },
      data: {
        current_assignee_id: staff.sub,
        status: TicketStatus.ASSIGNED,
      },
    });

    if (result.count === 0) {
      throw new ConflictException('Ticket already claimed or unavailable');
    }

    const ticket = await this.prisma.support_tickets.findUniqueOrThrow({
      where: { id: ticketId },
      include: ticketInclude,
    });

    await this.prisma.ticket_events.create({
      data: {
        ticket_id: ticketId,
        event_type: TicketEventType.CLAIMED,
        actor_user_id: staff.sub,
        to_user_id: staff.sub,
      },
    });

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: TicketEventType.CLAIMED,
      changed_by: staff.username,
      note: this.ticketContextLabel(ticket),
    });

    await this.chatGateway.broadcastTicketClaimed(ticket);
    return ticket;
  }

  async transferTicket(
    ticketId: string,
    targetUserId: string,
    staff: IJwtStaffPayload,
  ) {
    const current = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
      select: { routed_queue_id: true },
    });
    if (!current) throw new NotFoundException('Ticket not found');
    const queueId = current.routed_queue_id;
    if (queueId == null || !(await this.routing.queueIdsFor(staff.sub)).includes(queueId)) {
      throw new ForbiddenException('Only members of this ticket\'s queue can transfer it');
    }
    if (targetUserId === staff.sub) {
      throw new BadRequestException('Cannot transfer to yourself');
    }
    const target = (await this.routing.activeMembers(queueId)).find((m) => m.id === targetUserId);
    if (!target) {
      throw new BadRequestException('Target must be an active member of this ticket\'s queue');
    }

    const result = await this.prisma.support_tickets.updateMany({
      where: {
        id: ticketId,
        routed_queue_id: queueId,
        current_assignee_id: staff.sub,
        status: { in: [TicketStatus.OPEN, TicketStatus.ASSIGNED] },
      },
      data: { current_assignee_id: targetUserId },
    });

    if (result.count === 0) {
      throw new ConflictException('Transfer failed — you are not the current assignee');
    }

    const ticket = await this.prisma.support_tickets.findUniqueOrThrow({
      where: { id: ticketId },
      include: ticketInclude,
    });

    await this.prisma.ticket_events.create({
      data: {
        ticket_id: ticketId,
        event_type: TicketEventType.TRANSFERRED,
        actor_user_id: staff.sub,
        from_user_id: staff.sub,
        to_user_id: targetUserId,
      },
    });

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: TicketEventType.TRANSFERRED,
      field: 'current_assignee_id',
      old_value: staff.username,
      new_value: target.username,
      changed_by: staff.username,
      note: this.ticketContextLabel(ticket),
    });

    await this.chatGateway.broadcastTicketTransferred(ticket, staff.sub, targetUserId);
    return ticket;
  }

  async forwardTicket(
    ticketId: string,
    targetUserId: string,
    staff: IJwtStaffPayload,
  ) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
      include: { routed_queue: { select: { allow_forward: true } } },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (!this.canForward(staff, ticket, ticket.routed_queue?.allow_forward ?? false)) {
      throw new ForbiddenException('Tickets in this queue cannot be forwarded');
    }
    if (ticket.current_assignee_id !== staff.sub) {
      throw new ForbiddenException('You are not the current assignee');
    }
    if (ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException('Cannot forward a closed ticket');
    }

    const target = await this.prisma.users.findFirst({
      where: { id: targetUserId, is_active: true, deleted_at: null },
    });
    if (!target) {
      throw new BadRequestException('Target staff member not found');
    }

    const result = await this.prisma.support_tickets.updateMany({
      where: {
        id: ticketId,
        current_assignee_id: staff.sub,
        status: { not: TicketStatus.CLOSED },
      },
      data: { current_assignee_id: targetUserId, status: TicketStatus.ASSIGNED },
    });

    if (result.count === 0) {
      throw new ConflictException('Ticket no longer assigned to you');
    }

    const updated = await this.prisma.support_tickets.findUniqueOrThrow({
      where: { id: ticketId },
      include: ticketInclude,
    });

    await this.prisma.ticket_events.create({
      data: {
        ticket_id: ticketId,
        event_type: TicketEventType.FORWARDED,
        actor_user_id: staff.sub,
        from_user_id: staff.sub,
        to_user_id: targetUserId,
      },
    });

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: TicketEventType.FORWARDED,
      field: 'current_assignee_id',
      old_value: staff.username,
      new_value: target.username,
      changed_by: staff.username,
      note: this.ticketContextLabel(updated),
    });

    await this.chatGateway.broadcastTicketForwarded(updated, staff.sub, targetUserId);
    return updated;
  }

  // ─── Moving a ticket (TAFSD-448) ───────────────────────────────────────────

  /**
   * Loads an open ticket the caller may move: its assignee, a member of its
   * desk, or a super admin. Scope is checked by assertCanViewTicket first.
   */
  private async loadMovableTicket(ticketId: string, staff: IJwtStaffPayload) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
      include: { ...ticketInclude, routed_queue: { select: { id: true, name: true } } },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    const queueIds = await this.assertCanViewTicket(ticket, staff);
    if (ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException('A closed ticket cannot be moved');
    }
    if (!this.canMove(staff, ticket, queueIds)) {
      throw new ForbiddenException('Only the assignee, members of this ticket\'s desk or a super admin can move it');
    }
    return ticket;
  }

  private canMove(
    staff: IJwtStaffPayload,
    ticket: { current_assignee_id: string | null; routed_queue_id: number | null },
    queueIds: number[],
  ) {
    return (
      staff.role === 'SUPER_ADMIN' ||
      ticket.current_assignee_id === staff.sub ||
      (ticket.routed_queue_id != null && queueIds.includes(ticket.routed_queue_id))
    );
  }

  /** The ticket's child, as routing and the flow see it; null for family-level tickets. */
  private ticketPlacement(ticket: {
    student_id: number | null;
    students: { campus_id: number | null; class_id: number | null; classes: { segment_id: number | null } | null } | null;
  }) {
    if (ticket.student_id == null || !ticket.students) return null;
    return {
      campus_id: ticket.students.campus_id,
      class_id: ticket.students.class_id,
      segment_id: ticket.students.classes?.segment_id ?? null,
    };
  }

  /**
   * Where the caller can move this ticket: flow topics (routed as if the parent
   * had picked them) and desks with their people. Only destinations whose scope
   * covers the ticket's child are offered; super admins also get the rest,
   * flagged `in_scope: false`, to override with.
   */
  async listMoveOptions(ticketId: string, staff: IJwtStaffPayload) {
    const ticket = await this.loadMovableTicket(ticketId, staff);
    const student = this.ticketPlacement(ticket);
    const isAdmin = staff.role === 'SUPER_ADMIN';
    const [topics, desks] = await Promise.all([
      this.flow.moveTopics(ticket.family_id, student),
      this.routing.deskOptions(student),
    ]);
    return {
      current: {
        category: ticket.category,
        lane_id: ticket.lane_id,
        leaf_node_key: ticket.leaf_node_key,
        routed_queue_id: ticket.routed_queue_id,
        current_assignee_id: ticket.current_assignee_id,
      },
      has_student: student != null,
      can_override_scope: isAdmin,
      flow_version: topics.version,
      lanes: topics.lanes,
      desks: isAdmin
        ? desks
        : desks
            .filter((d) => d.in_scope)
            .map((d) => ({ ...d, members: d.members.filter((m) => m.in_scope) })),
    };
  }

  async moveTicket(ticketId: string, dto: MoveTicketDto, staff: IJwtStaffPayload) {
    const reason = (dto.reason ?? '').trim();
    if (reason.length < 3) throw new BadRequestException('Give a reason for the move');
    if ((dto.leafKey ? 1 : 0) + (dto.queueId != null ? 1 : 0) !== 1) {
      throw new BadRequestException('Choose either a topic or a desk');
    }
    if (dto.targetUserId && dto.queueId == null) {
      throw new BadRequestException('A person is chosen within a desk');
    }

    const ticket = await this.loadMovableTicket(ticketId, staff);
    const student = this.ticketPlacement(ticket);
    const isAdmin = staff.role === 'SUPER_ADMIN';

    // Work out the destination without writing anything.
    let dest: {
      category: TicketCategory;
      subtopic: string | null;
      lane_id: number | null;
      flow_version: number | null;
      leaf_node_key: string | null;
      flow_path: Prisma.InputJsonValue | typeof Prisma.JsonNull;
      queueId: number | null;
      queueName: string | null;
      assigneeId: string | null;
      status: TicketStatus;
      routedRole: StaffRole;
      ruleId: number | null;
      routingNote: string | null;
      inScope: boolean;
    };

    if (dto.leafKey) {
      const origin = await this.flow.originForLeaf(ticket.family_id, dto.leafKey, student);
      const decision = await this.routing.resolve({
        category: origin.category,
        subtopic: origin.subtopic,
        student,
        path_keys: origin.path_keys,
        leaf_queue_id: origin.leaf_queue_id,
        lane_fallback_queue_id: origin.lane_fallback_queue_id,
      });
      // Routing only hands a ticket to people who can see the child; it lands
      // out of scope only when it fell through to a desk nobody there can see.
      let inScope = student == null;
      if (!inScope && decision.assigneeId) inScope = true;
      else if (!inScope && decision.queueId != null) {
        inScope = (await this.routing.deskOptions(student, decision.queueId))[0]?.in_scope ?? false;
      }
      const queueName =
        decision.queueId != null
          ? (await this.prisma.ticket_queues.findUnique({ where: { id: decision.queueId }, select: { name: true } }))?.name ?? null
          : null;
      dest = {
        category: origin.category,
        subtopic: origin.subtopic,
        lane_id: origin.lane_id,
        flow_version: origin.flow_version,
        leaf_node_key: origin.leaf_node_key,
        flow_path: origin.flow_path ? (origin.flow_path as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        queueId: decision.queueId,
        queueName,
        assigneeId: decision.assigneeId,
        status: decision.status,
        routedRole: decision.routedRole,
        ruleId: decision.ruleId,
        routingNote: decision.note,
        inScope,
      };
    } else {
      const desk = (await this.routing.deskOptions(student, dto.queueId))[0];
      if (!desk) throw new BadRequestException('That desk does not exist or is switched off');
      let assignee: { id: string; in_scope: boolean } | null = null;
      if (dto.targetUserId) {
        assignee = desk.members.find((m) => m.id === dto.targetUserId) ?? null;
        if (!assignee) throw new BadRequestException('That person is not an active member of the desk');
      } else if (desk.assignment === TicketQueueAssignment.AUTO) {
        assignee = desk.members.find((m) => m.in_scope) ?? null;
      }
      const sameCategory = desk.category === ticket.category;
      dest = {
        category: desk.category,
        subtopic: ticket.subtopic,
        // Same category keeps the lane and topic; crossing over lands in that
        // category's first lane with no topic, since a desk is not a topic.
        lane_id: sameCategory ? ticket.lane_id : await this.flow.defaultLaneId(desk.category),
        flow_version: sameCategory ? ticket.flow_version : null,
        leaf_node_key: sameCategory ? ticket.leaf_node_key : null,
        flow_path: sameCategory && ticket.flow_path != null ? (ticket.flow_path as Prisma.InputJsonValue) : Prisma.JsonNull,
        queueId: desk.id,
        queueName: desk.name,
        assigneeId: assignee?.id ?? null,
        status: assignee ? TicketStatus.ASSIGNED : TicketStatus.OPEN,
        routedRole: laneFor(desk.category, 'queue'),
        ruleId: null,
        routingNote: `Moved by hand to ${desk.name}`,
        inScope: assignee ? assignee.in_scope : desk.in_scope,
      };
    }

    if (!dest.inScope) {
      if (!isAdmin) {
        throw new ForbiddenException('Nobody at that destination can see this student. Ask a super admin to move it.');
      }
      if (!dto.overrideScope) {
        throw new ConflictException({
          code: 'SCOPE_OVERRIDE_REQUIRED',
          message: 'Nobody at that destination can see this student. Confirm to move it anyway.',
        });
      }
    }
    const overridden = !dest.inScope;

    if (
      dest.queueId === ticket.routed_queue_id &&
      dest.assigneeId === ticket.current_assignee_id &&
      dest.category === ticket.category &&
      dest.leaf_node_key === ticket.leaf_node_key &&
      dest.lane_id === ticket.lane_id
    ) {
      throw new BadRequestException('The ticket is already there');
    }

    const newAssignee = dest.assigneeId
      ? await this.prisma.users.findUnique({ where: { id: dest.assigneeId }, select: { full_name: true, username: true } })
      : null;
    const fromLabel =
      ticket.routed_queue?.name ?? ticket.current_assignee?.full_name ?? ticket.lane?.name ?? 'no desk';
    const toLabel = dest.queueName
      ? `${dest.queueName}${newAssignee ? ` (${newAssignee.full_name})` : ''}`
      : newAssignee?.full_name ?? 'no desk (unassigned)';
    const topicLabel = dto.leafKey && dest.subtopic ? ` as "${dest.subtopic}"` : '';
    const note = [
      `From ${fromLabel} to ${toLabel}${topicLabel}.`,
      overridden ? 'Outside the destination\'s scope (super admin override).' : null,
      `Reason: ${reason}`,
    ]
      .filter(Boolean)
      .join(' ');

    const updated = await this.prisma.$transaction(async (tx) => {
      // Guard against a claim, transfer or close landing in between.
      const result = await tx.support_tickets.updateMany({
        where: {
          id: ticketId,
          status: { in: [TicketStatus.OPEN, TicketStatus.ASSIGNED] },
          routed_queue_id: ticket.routed_queue_id,
          current_assignee_id: ticket.current_assignee_id,
        },
        data: {
          category: dest.category,
          subtopic: dest.subtopic,
          lane_id: dest.lane_id,
          flow_version: dest.flow_version,
          leaf_node_key: dest.leaf_node_key,
          flow_path: dest.flow_path,
          routed_queue_id: dest.queueId,
          routed_role: dest.routedRole,
          routed_rule_id: dest.ruleId,
          routing_note: dest.routingNote?.slice(0, 500) ?? null,
          current_assignee_id: dest.assigneeId,
          status: dest.status,
        },
      });
      if (result.count === 0) {
        throw new ConflictException('The ticket changed while you were moving it. Reload and try again.');
      }
      await tx.ticket_events.create({
        data: {
          ticket_id: ticketId,
          event_type: TicketEventType.MOVED,
          actor_user_id: staff.sub,
          from_user_id: ticket.current_assignee_id,
          to_user_id: dest.assigneeId,
          note,
        },
      });
      return tx.support_tickets.findUniqueOrThrow({ where: { id: ticketId }, include: ticketInclude });
    });

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: TicketEventType.MOVED,
      field: 'routed_queue_id',
      old_value: fromLabel,
      new_value: toLabel,
      changed_by: staff.username,
      student_id: ticket.student_id,
      note: `${this.ticketContextLabel(updated)} — ${note}`,
    });

    await this.chatGateway.broadcastTicketMoved(updated, {
      routed_queue_id: ticket.routed_queue_id,
      routed_role: ticket.routed_role,
      current_assignee_id: ticket.current_assignee_id,
    });
    await this.notifyStaffTicketMoved(updated, staff, toLabel, reason);
    // Moving a ticket off your own desk can take it out of your sight; clients
    // close the thread instead of reloading into "Access denied".
    const viewerCanView = await this.assertCanViewTicket(updated, staff).then(
      () => true,
      () => false,
    );
    return { ...updated, viewer_can_view: viewerCanView };
  }

  /** Tell the new holder, or the whole new desk when nobody holds it yet. */
  private async notifyStaffTicketMoved(
    ticket: {
      id: string;
      current_assignee_id: string | null;
      routed_queue_id: number | null;
      subtopic?: string | null;
      families?: { household_name?: string | null } | null;
      students?: { full_name?: string | null } | null;
    },
    mover: IJwtStaffPayload,
    toLabel: string,
    reason: string,
  ) {
    const recipients = new Set<string>();
    if (ticket.current_assignee_id) recipients.add(ticket.current_assignee_id);
    else if (ticket.routed_queue_id != null) {
      for (const m of await this.routing.activeMembers(ticket.routed_queue_id)) recipients.add(m.id);
    }
    recipients.delete(mover.sub);
    if (recipients.size === 0) return;
    const requester = ticket.students?.full_name?.trim() || ticket.families?.household_name?.trim() || null;
    const summary = [requester, ticket.subtopic?.trim(), reason.slice(0, 80)].filter(Boolean).join(' · ');
    // TAFSD-514: fixed text from the Notification Templates page; {summary} is the parent's words.
    const text = await renderNotification(
      this.prisma,
      ticket.current_assignee_id ? 'notif_staff_ticket_moved_to_you' : 'notif_staff_ticket_moved_to_desk',
      ticket.current_assignee_id
        ? { title: 'Support ticket moved to you', body: '{summary}' }
        : { title: 'Support ticket moved to {desk}', body: '{summary}' },
      { desk: toLabel, summary: summary || 'A support ticket was moved to you' },
    );
    if (!text) return;
    await this.fcmService.sendToUsers([...recipients], text.title, text.body, {
      type: 'SUPPORT_TICKET_MOVED',
      ticketId: ticket.id,
    });
  }

  async createStaffMessage(
    ticketId: string,
    staff: IJwtStaffPayload,
    dto: CreateTicketMessageDto,
  ) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    this.assertCanPostToTicket(ticket, staff);

    if (staff.role === 'SUPER_ADMIN') {
      const snippet = this.messageSnippet(dto.messageType, dto.content);
      const now = new Date();

      const message = await this.prisma.$transaction(async (tx) => {
        const created = await tx.ticket_messages.create({
          data: {
            ticket_id: ticketId,
            sender_type: 'STAFF',
            sender_user_id: staff.sub,
            message_type: dto.messageType,
            content: dto.content,
            media_metadata: (dto.mediaMetadata ?? undefined) as object | undefined,
            status: MessageStatus.APPROVED,
            reviewed_by: staff.sub,
            reviewed_at: now,
          },
          include: {
            sender_user: { select: { id: true, full_name: true, role: true } },
            reviewer: { select: { id: true, full_name: true } },
          },
        });

        await tx.support_tickets.update({
          where: { id: ticketId },
          data: {
            last_message_at: now,
            last_message_snippet: snippet,
            last_staff_snippet: snippet,
            last_staff_sender_id: staff.sub,
            last_staff_sender_name: created.sender_user?.full_name ?? null,
            unread_by_parent: { increment: 1 },
          },
        });

        await tx.ticket_events.create({
          data: {
            ticket_id: ticketId,
            event_type: TicketEventType.REPLY_APPROVED,
            actor_user_id: staff.sub,
          },
        });

        return created;
      });

      const readImmediately = await this.deliverApprovedStaffMessage(ticket, message);

      void this.auditLogs.log({
        entity_type: 'SUPPORT_TICKET',
        entity_id: ticketId,
        action: TicketEventType.REPLY_APPROVED,
        changed_by: staff.username,
        note: `Staff message #${message.id} auto-approved on ticket "${ticket.subtopic ?? 'No subtopic'}" (${ticket.category}): ${snippet}`,
      });

      return readImmediately ? { ...message, is_read: true } : message;
    }

    const message = await this.prisma.$transaction(async (tx) => {
      const created = await tx.ticket_messages.create({
        data: {
          ticket_id: ticketId,
          sender_type: 'STAFF',
          sender_user_id: staff.sub,
          message_type: dto.messageType,
          content: dto.content,
          media_metadata: (dto.mediaMetadata ?? undefined) as object | undefined,
          status: MessageStatus.PENDING,
        },
        include: {
          sender_user: { select: { id: true, full_name: true, role: true } },
        },
      });

      await tx.ticket_events.create({
        data: {
          ticket_id: ticketId,
          event_type: TicketEventType.REPLY_SUBMITTED,
          actor_user_id: staff.sub,
        },
      });

      return created;
    });

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: TicketEventType.REPLY_SUBMITTED,
      changed_by: staff.username,
      note: [
        `"${ticket.subtopic ?? 'No subtopic'}" (${ticket.category})`,
        `Staff message #${message.id} submitted for approval (${dto.messageType}): ${this.messageSnippet(dto.messageType, dto.content)}`,
      ].join(' — '),
    });

    await this.chatGateway.broadcastReplyPendingApproval(message, ticket);
    return message;
  }

  async createParentMessage(
    ticketId: string,
    parent: IJwtParentPayload,
    dto: CreateTicketMessageDto,
  ) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (ticket.family_id !== parent.familyId) {
      throw new ForbiddenException('Access denied');
    }
    if (ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException('Cannot message a closed ticket');
    }

    const guardian = await this.prisma.guardians.findFirst({
      where: {
        student_guardians: {
          some: { students: { family_id: parent.familyId, deleted_at: null } },
        },
        deleted_at: null,
      },
      orderBy: { id: 'asc' },
    });

    const snippet =
      dto.messageType === ChatMessageType.TEXT
        ? dto.content.slice(0, 50)
        : `[${dto.messageType}]`;

    const result = await this.prisma.$transaction(async (tx) => {
      const message = await tx.ticket_messages.create({
        data: {
          ticket_id: ticketId,
          sender_type: 'GUARDIAN',
          sender_guardian_id: guardian?.id ?? null,
          message_type: dto.messageType,
          content: dto.content,
          media_metadata: (withSentByStaff(dto.mediaMetadata, parent) ?? undefined) as object | undefined,
          status: MessageStatus.APPROVED,
        },
        include: {
          sender_guardian: { select: { id: true, full_name: true } },
        },
      });

      const updatedTicket = await tx.support_tickets.update({
        where: { id: ticketId },
        data: {
          last_message_at: new Date(),
          last_message_snippet: snippet,
          last_family_snippet: snippet,
          last_family_sender_name: guardian?.full_name ?? null,
          unread_by_staff: { increment: 1 },
        },
        include: ticketInclude,
      });

      return { message, ticket: updatedTicket };
    });

    await this.chatGateway.broadcastTicketMessageToStaff(
      result.ticket,
      result.message,
    );

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: 'MESSAGE_CREATED',
      changed_by: isViewingAsParent(parent)
        ? `${parent.impersonatorName ?? 'Admin'} (acting as family:${parent.familyId})`
        : `family:${parent.familyId}`,
      student_id: ticket.student_id,
      note: [
        this.ticketContextLabel(result.ticket),
        `Parent message #${result.message.id} (${dto.messageType}): ${snippet}`,
      ].join(' — '),
    });

    // Staff already viewing → mark parent messages read so Flutter shows blue ticks
    // without racing send-confirm vs ticketMessagesRead.
    if (await this.chatGateway.isStaffInTicketRoom(ticketId)) {
      await this.prisma.ticket_messages.updateMany({
        where: {
          ticket_id: ticketId,
          sender_type: 'GUARDIAN',
          is_read: false,
        },
        data: { is_read: true },
      });
      await this.prisma.support_tickets.update({
        where: { id: ticketId },
        data: {
          unread_by_staff: 0,
          staff_last_read_at: new Date(),
        },
      });
      this.chatGateway.broadcastTicketMessagesRead(
        ticketId,
        ticket.family_id,
        'STAFF',
        ticket.current_assignee_id,
      );
      return { ...result.message, is_read: true };
    }

    return result.message;
  }

  async reviewReply(
    messageId: string,
    dto: ReviewTicketMessageDto,
    superAdmin: IJwtStaffPayload,
  ) {
    if (superAdmin.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Super Admin access required');
    }
    if (dto.status !== 'APPROVED' && dto.status !== 'REJECTED') {
      throw new BadRequestException('Status must be APPROVED or REJECTED');
    }
    if (dto.status === MessageStatus.REJECTED && !dto.comment?.trim()) {
      throw new BadRequestException('Rejection reason is required');
    }

    const message = await this.prisma.ticket_messages.findUnique({
      where: { id: messageId },
      include: {
        ticket: { include: { families: { select: { household_name: true } } } },
        sender_user: true,
      },
    });
    if (!message) throw new NotFoundException('Message not found');
    if (message.status !== MessageStatus.PENDING) {
      throw new BadRequestException('Reply has already been reviewed');
    }

    const snippet = this.messageSnippet(message.message_type, message.content);

    const updated = await this.prisma.$transaction(async (tx) => {
      const updateResult = await tx.ticket_messages.updateMany({
        where: { id: messageId, status: MessageStatus.PENDING },
        data: {
          status: dto.status,
          review_comment:
            dto.status === MessageStatus.REJECTED
              ? dto.comment!.trim()
              : dto.comment,
          reviewed_by: superAdmin.sub,
          reviewed_at: new Date(),
        },
      });
      if (updateResult.count === 0) {
        throw new ConflictException('Reply has already been reviewed');
      }

      const reviewed = await tx.ticket_messages.findUniqueOrThrow({
        where: { id: messageId },
        include: {
          sender_user: { select: { id: true, full_name: true, role: true } },
          reviewer: { select: { id: true, full_name: true } },
        },
      });

      if (dto.status === MessageStatus.APPROVED) {
        await tx.support_tickets.update({
          where: { id: message.ticket_id },
          data: {
            last_message_at: new Date(),
            last_message_snippet: snippet,
            last_staff_snippet: snippet,
            last_staff_sender_id: message.sender_user_id,
            last_staff_sender_name: message.sender_user?.full_name ?? null,
            unread_by_parent: { increment: 1 },
          },
        });
      }

      await tx.ticket_events.create({
        data: {
          ticket_id: message.ticket_id,
          event_type:
            dto.status === MessageStatus.APPROVED
              ? TicketEventType.REPLY_APPROVED
              : TicketEventType.REPLY_REJECTED,
          actor_user_id: superAdmin.sub,
          note: dto.comment,
        },
      });

      return reviewed;
    });

    const senderLabel = message.sender_user?.full_name
      ? `${message.sender_user.full_name} (@${message.sender_user.username})`
      : 'Unknown staff';

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: message.ticket_id,
      action:
        dto.status === MessageStatus.APPROVED
          ? TicketEventType.REPLY_APPROVED
          : TicketEventType.REPLY_REJECTED,
      changed_by: superAdmin.username,
      note: [
        this.ticketContextLabel(message.ticket),
        `Reply submitted by ${senderLabel}: "${this.messageSnippet(message.message_type, message.content)}".`,
        dto.comment?.trim() ? `Decision: ${dto.comment.trim()}` : null,
      ]
        .filter(Boolean)
        .join(' '),
    });

    if (dto.status === MessageStatus.APPROVED) {
      const readImmediately = await this.deliverApprovedStaffMessage(
        message.ticket,
        updated,
      );
      if (readImmediately) {
        return { ...updated, is_read: true };
      }
    } else {
      await this.chatGateway.broadcastReplyRejected(
        message.ticket_id,
        message.sender_user_id!,
        dto.comment,
        updated,
      );
    }

    return updated;
  }

  async closeByStaff(ticketId: string, staff: IJwtStaffPayload, dto: CloseTicketDto) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (
      ticket.current_assignee_id !== staff.sub &&
      staff.role !== 'SUPER_ADMIN'
    ) {
      throw new ForbiddenException('You are not the assigned responder');
    }
    this.assertCanPostToTicket(ticket, staff);

    const updated = await this.closeTicket(
      ticketId,
      TicketEventType.CLOSED_BY_STAFF,
      { userId: staff.sub },
      dto.note,
    );

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: TicketEventType.CLOSED_BY_STAFF,
      changed_by: staff.username,
      note: [this.ticketContextLabel(updated), dto.note].filter(Boolean).join(' — '),
    });

    await this.chatGateway.broadcastTicketClosed(updated);
    await this.notifyParentTicketClosed(updated, dto.note);
    return updated;
  }

  async closeByParent(
    ticketId: string,
    parent: IJwtParentPayload,
    dto: CloseTicketDto,
  ) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (ticket.family_id !== parent.familyId) {
      throw new ForbiddenException('Access denied');
    }

    const guardian = await this.prisma.guardians.findFirst({
      where: {
        student_guardians: {
          some: { students: { family_id: parent.familyId, deleted_at: null } },
        },
        deleted_at: null,
      },
      orderBy: { id: 'asc' },
    });

    const staffTag = sentByStaff(parent);
    const note = staffTag
      ? [`Closed by ${staffTag.name} acting as the parent`, dto.note].filter(Boolean).join(' — ')
      : dto.note;
    const updated = await this.closeTicket(
      ticketId,
      TicketEventType.CLOSED_BY_PARENT,
      { guardianId: guardian?.id ?? null },
      note,
    );

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: ticketId,
      action: TicketEventType.CLOSED_BY_PARENT,
      changed_by: staffTag
        ? `${staffTag.name} (acting as family:${parent.familyId})`
        : guardian?.full_name ?? `Guardian (Family #${parent.familyId})`,
      note: [this.ticketContextLabel(updated), note].filter(Boolean).join(' — '),
    });

    await this.chatGateway.broadcastTicketClosed(updated);
    return updated;
  }

  async markRead(
    ticketId: string,
    actor: IJwtStaffPayload | IJwtParentPayload,
  ) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    await this.assertCanViewTicket(ticket, actor);

    if (actor.userType === 'PARENT') {
      const updated = await this.prisma.support_tickets.update({
        where: { id: ticketId },
        data: {
          unread_by_parent: 0,
          parent_last_read_at: new Date(),
        },
      });
      // Parent read staff messages → blue ticks on staff side
      await this.prisma.ticket_messages.updateMany({
        where: {
          ticket_id: ticketId,
          sender_type: 'STAFF',
          status: 'APPROVED',
          is_read: false,
        },
        data: { is_read: true },
      });
      this.chatGateway.broadcastTicketMessagesRead(
        ticketId,
        ticket.family_id,
        'PARENT',
        ticket.current_assignee_id,
      );
      return updated;
    }

    const updated = await this.prisma.support_tickets.update({
      where: { id: ticketId },
      data: {
        unread_by_staff: 0,
        staff_last_read_at: new Date(),
      },
    });
    // Staff read parent messages → blue ticks on parent side
    await this.prisma.ticket_messages.updateMany({
      where: {
        ticket_id: ticketId,
        sender_type: 'GUARDIAN',
        is_read: false,
      },
      data: { is_read: true },
    });
    this.chatGateway.broadcastTicketMessagesRead(
      ticketId,
      ticket.family_id,
      'STAFF',
      ticket.current_assignee_id,
    );
    return updated;
  }

  /** Used by ChatGateway for socket sends. */
  async sendTicketMessageFromSocket(
    ticketId: string,
    payload: IJwtStaffPayload | IJwtParentPayload,
    dto: CreateTicketMessageDto,
  ) {
    if (payload.userType === 'STAFF') {
      return this.createStaffMessage(ticketId, payload, dto);
    }
    return this.createParentMessage(ticketId, payload, dto);
  }

  /** Super Admin soft-delete of own ticket message. Clients show a tombstone. */
  async deleteOwnStaffMessage(messageId: string, staff: IJwtStaffPayload) {
    if (staff.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only Super Admin can delete messages');
    }

    const message = await this.prisma.ticket_messages.findUnique({
      where: { id: messageId },
      include: {
        ticket: { include: { families: { select: { household_name: true } } } },
        sender_user: { select: { id: true, full_name: true, role: true } },
      },
    });
    if (!message) throw new NotFoundException('Message not found');
    if (message.ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException('Cannot delete messages on a closed ticket');
    }
    if (message.deleted_at) {
      throw new BadRequestException('Message already deleted');
    }
    if (
      message.sender_type !== 'STAFF' ||
      message.sender_user_id !== staff.sub
    ) {
      throw new ForbiddenException('You can only delete your own messages');
    }

    const wasApprovedUnread =
      message.status === MessageStatus.APPROVED && !message.is_read;
    const snippetBefore = this.messageSnippet(
      message.message_type,
      message.content,
    );

    const updatedTicket = await this.prisma.$transaction(async (tx) => {
      const softDeleted = await tx.ticket_messages.updateMany({
        where: {
          id: messageId,
          sender_user_id: staff.sub,
          deleted_at: null,
        },
        data: { deleted_at: new Date() },
      });
      if (softDeleted.count === 0) {
        throw new ConflictException('Message already deleted');
      }

      const snippetFields = await this.recalculateTicketSnippetFields(
        tx,
        message.ticket_id,
      );

      let unreadByParent: number | undefined;
      if (wasApprovedUnread) {
        const current = await tx.support_tickets.findUnique({
          where: { id: message.ticket_id },
          select: { unread_by_parent: true },
        });
        unreadByParent = Math.max(0, (current?.unread_by_parent ?? 0) - 1);
      }

      return tx.support_tickets.update({
        where: { id: message.ticket_id },
        data: {
          ...snippetFields,
          ...(unreadByParent !== undefined
            ? { unread_by_parent: unreadByParent }
            : {}),
        },
        include: ticketInclude,
      });
    });

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: message.ticket_id,
      action: 'MESSAGE_DELETED',
      changed_by: staff.username,
      note: [
        this.ticketContextLabel(message.ticket),
        `Staff soft-deleted own message #${messageId} (${message.message_type}): ${snippetBefore}`,
      ].join(' — '),
    });

    const tombstone = this.presentTicketMessage({
      id: message.id,
      ticket_id: message.ticket_id,
      sender_type: message.sender_type,
      sender_user_id: message.sender_user_id,
      sender_guardian_id: message.sender_guardian_id,
      message_type: message.message_type,
      content: message.content,
      media_metadata: message.media_metadata,
      status: message.status,
      is_read: message.is_read,
      created_at: message.created_at,
      sender_user: message.sender_user,
      deleted_at: new Date(),
    });

    await this.chatGateway.broadcastTicketMessageDeleted(
      updatedTicket,
      messageId,
      tombstone,
    );

    return {
      success: true,
      messageId,
      ticket: updatedTicket,
      message: tombstone,
    };
  }

  /** Super Admin edit of any staff message (whether pending approval or already sent). */
  async editStaffMessage(
    messageId: string,
    dto: EditTicketMessageDto,
    superAdmin: IJwtStaffPayload,
  ) {
    if (superAdmin.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only Super Admin can edit employee messages');
    }

    const newContent = dto.content?.trim();
    if (!newContent) {
      throw new BadRequestException('Message content cannot be empty');
    }

    const message = await this.prisma.ticket_messages.findUnique({
      where: { id: messageId },
      include: {
        ticket: {
          include: {
            families: { select: { id: true, household_name: true } },
            current_assignee: { select: { id: true, full_name: true, role: true } },
          },
        },
        sender_user: { select: { id: true, full_name: true, username: true, role: true } },
      },
    });

    if (!message) throw new NotFoundException('Message not found');
    if (message.deleted_at) {
      throw new BadRequestException('Cannot edit a deleted message');
    }
    if (message.ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException('Cannot edit messages on a closed ticket');
    }
    if (message.sender_type !== 'STAFF') {
      throw new BadRequestException('Only employee messages can be edited');
    }

    const oldContent = message.content;
    const newSnippet = this.messageSnippet(message.message_type, newContent);

    const updated = await this.prisma.$transaction(async (tx) => {
      const updatedMsg = await tx.ticket_messages.update({
        where: { id: messageId },
        data: {
          content: newContent,
        },
        include: {
          sender_user: { select: { id: true, full_name: true, role: true } },
          reviewer: { select: { id: true, full_name: true } },
        },
      });

      // If this message was the latest approved message on the ticket, update ticket snippets
      if (message.status === MessageStatus.APPROVED) {
        const latestApproved = await tx.ticket_messages.findFirst({
          where: { ticket_id: message.ticket_id, status: MessageStatus.APPROVED, deleted_at: null },
          orderBy: { created_at: 'desc' },
          select: { id: true },
        });

        if (latestApproved?.id === message.id) {
          await tx.support_tickets.update({
            where: { id: message.ticket_id },
            data: {
              last_message_snippet: newSnippet,
              last_staff_snippet: newSnippet,
            },
          });
        }
      }

      return updatedMsg;
    });

    const senderLabel = message.sender_user?.full_name
      ? `${message.sender_user.full_name} (@${message.sender_user.username})`
      : 'Staff';

    void this.auditLogs.log({
      entity_type: 'SUPPORT_TICKET',
      entity_id: message.ticket_id,
      action: 'MESSAGE_EDITED',
      changed_by: superAdmin.username,
      note: [
        this.ticketContextLabel(message.ticket),
        `Super Admin edited employee message (${senderLabel}):`,
        `Old: "${this.messageSnippet(message.message_type, oldContent)}"`,
        `New: "${newSnippet}"`,
      ].join(' | '),
    });

    const fullTicket = await this.prisma.support_tickets.findUnique({
      where: { id: message.ticket_id },
      include: {
        families: { select: { id: true, household_name: true } },
        current_assignee: { select: { id: true, full_name: true, role: true } },
      },
    });

    await this.chatGateway.broadcastTicketMessageUpdated(
      fullTicket ?? message.ticket,
      updated,
    );

    return {
      success: true,
      messageId,
      ticket: fullTicket ?? message.ticket,
      message: updated,
    };
  }

  private async closeTicket(
    ticketId: string,
    eventType: TicketEventType,
    actor: { userId?: string; guardianId?: number | null },
    note?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.support_tickets.update({
        where: { id: ticketId },
        data: {
          status: TicketStatus.CLOSED,
          closed_at: new Date(),
          closed_by_user_id: actor.userId ?? null,
          closed_by_guardian_id: actor.guardianId ?? null,
        },
        include: ticketInclude,
      });

      await tx.ticket_events.create({
        data: {
          ticket_id: ticketId,
          event_type: eventType,
          actor_user_id: actor.userId ?? null,
          actor_guardian_id: actor.guardianId ?? null,
          note,
        },
      });

      return updated;
    });
  }

  private async resolveRouting(familyId: number, origin: FlowOrigin, studentId: number | null) {
    const student = studentId != null ? await this.studentPlacement(studentId, familyId, origin.category) : null;
    return this.routing.resolve({
      category: origin.category,
      subtopic: origin.subtopic,
      student,
      path_keys: origin.path_keys,
      leaf_queue_id: origin.leaf_queue_id,
      lane_fallback_queue_id: origin.lane_fallback_queue_id,
    });
  }

  /** The child's placement for routing; general tickets need a campus and class. */
  private async studentPlacement(studentId: number, familyId: number, category?: TicketCategory) {
    const row = await this.assertStudentInFamily(studentId, familyId);
    if (category !== undefined && category !== TicketCategory.FINANCIAL && (!row.campus_id || !row.class_id)) {
      throw new UnprocessableEntityException('Student is missing campus or class assignment');
    }
    const cls = row.class_id
      ? await this.prisma.classes.findUnique({
          where: { id: row.class_id },
          select: { segment_id: true },
        })
      : null;
    return { campus_id: row.campus_id, class_id: row.class_id, segment_id: cls?.segment_id ?? null };
  }

  private async assertStudentInFamily(studentId: number, familyId: number) {
    const student = await this.prisma.students.findFirst({
      where: { cc: studentId, family_id: familyId, deleted_at: null },
    });
    if (!student) {
      throw new ForbiddenException('Student not found in your family');
    }
    return student;
  }

  private eventVisibilityWhere(
    actor: IJwtStaffPayload | IJwtParentPayload,
  ): Prisma.ticket_eventsWhereInput {
    if (actor.userType !== 'PARENT') {
      return {};
    }

    return {
      event_type: {
        in: [
          TicketEventType.CREATED,
          TicketEventType.CLOSED_BY_STAFF,
          TicketEventType.CLOSED_BY_PARENT,
        ],
      },
    };
  }

  /**
   * Approved deleted staff messages stay in the thread as tombstones.
   * Pending/rejected deletes (never shown to the parent) remain hidden.
   * Original content is stripped in presentTicketMessage().
   */
  private messageVisibilityWhere(
    actor: IJwtStaffPayload | IJwtParentPayload,
    _ticket: { id: string },
  ): Prisma.ticket_messagesWhereInput {
    if (actor.userType === 'PARENT') {
      return {
        OR: [
          { sender_type: 'GUARDIAN', deleted_at: null },
          { sender_type: 'STAFF', status: MessageStatus.APPROVED },
        ],
      };
    }

    const staff = actor as IJwtStaffPayload;
    if (staff.role === 'SUPER_ADMIN') {
      return {};
    }

    return {
      OR: [
        { sender_type: 'GUARDIAN', deleted_at: null },
        { sender_type: 'STAFF', status: MessageStatus.APPROVED },
        {
          sender_type: 'STAFF',
          sender_user_id: staff.sub,
          deleted_at: null,
        },
      ],
    };
  }

  /** Strip original body/media for deleted rows so clients can only show a placeholder. */
  private presentTicketMessage<
    T extends {
      content: string;
      deleted_at?: Date | string | null;
      media_metadata?: unknown;
    },
  >(message: T): T & { is_deleted: boolean } {
    const isDeleted =
      message.deleted_at != null && message.deleted_at !== '';
    if (!isDeleted) {
      return { ...message, is_deleted: false };
    }
    return {
      ...message,
      content: '',
      media_metadata: null,
      is_deleted: true,
    };
  }

  private async recalculateTicketSnippetFields(
    tx: Prisma.TransactionClient,
    ticketId: string,
  ): Promise<{
    last_message_at: Date;
    last_message_snippet: string | null;
    last_staff_snippet: string | null;
    last_staff_sender_id: string | null;
    last_staff_sender_name: string | null;
    last_family_snippet: string | null;
    last_family_sender_name: string | null;
  }> {
    const ticket = await tx.support_tickets.findUniqueOrThrow({
      where: { id: ticketId },
      select: { created_at: true, description: true },
    });

    const visibleWhere: Prisma.ticket_messagesWhereInput = {
      ticket_id: ticketId,
      deleted_at: null,
      OR: [
        { sender_type: 'GUARDIAN' },
        { sender_type: 'STAFF', status: MessageStatus.APPROVED },
      ],
    };

    const [latest, latestStaff, latestFamily] = await Promise.all([
      tx.ticket_messages.findFirst({
        where: visibleWhere,
        orderBy: { created_at: 'desc' },
      }),
      tx.ticket_messages.findFirst({
        where: {
          ticket_id: ticketId,
          deleted_at: null,
          sender_type: 'STAFF',
          status: MessageStatus.APPROVED,
        },
        orderBy: { created_at: 'desc' },
        include: {
          sender_user: { select: { id: true, full_name: true } },
        },
      }),
      tx.ticket_messages.findFirst({
        where: {
          ticket_id: ticketId,
          deleted_at: null,
          sender_type: 'GUARDIAN',
        },
        orderBy: { created_at: 'desc' },
        include: {
          sender_guardian: { select: { full_name: true } },
        },
      }),
    ]);

    return {
      last_message_at: latest?.created_at ?? ticket.created_at,
      last_message_snippet: latest
        ? this.messageSnippet(latest.message_type, latest.content)
        : ticket.description.slice(0, 50),
      last_staff_snippet: latestStaff
        ? this.messageSnippet(latestStaff.message_type, latestStaff.content)
        : null,
      last_staff_sender_id: latestStaff?.sender_user_id ?? null,
      last_staff_sender_name: latestStaff?.sender_user?.full_name ?? null,
      last_family_snippet: latestFamily
        ? this.messageSnippet(latestFamily.message_type, latestFamily.content)
        : null,
      last_family_sender_name: latestFamily?.sender_guardian?.full_name ?? null,
    };
  }

  async assertCanEnterTicketRoom(
    ticketId: string,
    actor: IJwtStaffPayload | IJwtParentPayload,
  ) {
    const ticket = await this.prisma.support_tickets.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    await this.assertCanViewTicket(ticket, actor);
  }

  /** Throws unless the actor may see the ticket; returns the staff caller's queue ids. */
  private async assertCanViewTicket(
    ticket: {
      family_id: number;
      status: TicketStatus;
      current_assignee_id: string | null;
      category: TicketCategory;
      routed_role: StaffRole;
      routed_queue_id: number | null;
      students?: any;
      families?: any;
    },
    actor: IJwtStaffPayload | IJwtParentPayload,
  ): Promise<number[]> {
    if (actor.userType === 'PARENT') {
      if (ticket.family_id !== actor.familyId) {
        throw new ForbiddenException('Access denied');
      }
      return [];
    }

    const staff = actor as IJwtStaffPayload;
    if (!this.scope.isExempt(staff)) {
      const student = ticket.students;
      let canSee = false;
      if (student) {
        canSee = this.scope.canSeeStudent(staff, {
          campus_id: student.campus_id,
          class_id: student.class_id,
          section_id: student.section_id,
          segment_id: student.classes?.segment_id,
        });
      } else if (ticket.families?.students?.length) {
        canSee = ticket.families.students.some((s: any) =>
          this.scope.canSeeStudent(staff, {
            campus_id: s.campus_id,
            class_id: s.class_id,
            section_id: s.section_id,
            segment_id: s.classes?.segment_id,
          }),
        );
      }
      if (!canSee) {
        throw new NotFoundException('Ticket not found');
      }
    }

    const queueIds = await this.routing.queueIdsFor(staff.sub);
    if (staff.role === 'SUPER_ADMIN') return queueIds;

    const inQueue = ticket.routed_queue_id != null && queueIds.includes(ticket.routed_queue_id);

    if (ticket.status === TicketStatus.CLOSED) {
      if (!canSeeClosedTicket(staff, ticket, queueIds)) {
        throw new ForbiddenException('Access denied');
      }
      return queueIds;
    }

    if (ticket.current_assignee_id === staff.sub || inQueue) return queueIds;

    throw new ForbiddenException('Access denied');
  }

  private messageSnippet(messageType: ChatMessageType, content: string): string {
    return messageType === ChatMessageType.TEXT
      ? content.slice(0, 50)
      : `[${messageType}]`;
  }

  private ticketContextLabel(ticket: {
    subtopic: string | null;
    category: TicketCategory;
    created_at: Date;
    families: { household_name: string } | null;
  }): string {
    const opened = ticket.created_at.toISOString().slice(0, 10);
    const family = ticket.families?.household_name ?? 'Unknown family';
    return `"${ticket.subtopic ?? 'No subtopic'}" (${ticket.category}) opened by ${family} on ${opened}`;
  }

  /**
   * @returns true when the parent was already in the ticket room and the
   * message was marked read immediately (so the sender can show blue ticks).
   */
  private async deliverApprovedStaffMessage(
    ticket: { id: string; family_id: number; current_assignee_id?: string | null },
    message: {
      id: string;
      message_type: ChatMessageType;
      content: string;
    },
  ): Promise<boolean> {
    const fullTicket = await this.prisma.support_tickets.findUniqueOrThrow({
      where: { id: ticket.id },
      include: ticketInclude,
    });

    await this.chatGateway.broadcastApprovedTicketMessage(fullTicket, message);
    const parentInTicket = this.chatGateway.isParentInTicketRoom(ticket.id);
    if (!parentInTicket) {
      await this.fcmService.sendToFamily(
        ticket.family_id,
        'New reply on your query',
        message.message_type === ChatMessageType.TEXT
          ? message.content
          : `New ${message.message_type.toLowerCase()} received`,
        {
          type: 'SUPPORT_TICKET_MESSAGE',
          ticketId: ticket.id,
          messageId: message.id,
        },
      );
      return false;
    }

    // Parent already viewing → mark staff messages read + notify sender for ticks
    await this.prisma.ticket_messages.updateMany({
      where: {
        ticket_id: ticket.id,
        sender_type: 'STAFF',
        status: 'APPROVED',
        is_read: false,
      },
      data: { is_read: true },
    });
    await this.prisma.support_tickets.update({
      where: { id: ticket.id },
      data: {
        unread_by_parent: 0,
        parent_last_read_at: new Date(),
      },
    });
    this.chatGateway.broadcastTicketMessagesRead(
      ticket.id,
      ticket.family_id,
      'PARENT',
      ticket.current_assignee_id ?? fullTicket.current_assignee_id,
    );
    return true;
  }

  private async notifyParentTicketClosed(
    ticket: { id: string; family_id: number; subtopic?: string | null },
    note?: string,
  ) {
    if (this.chatGateway.isParentInTicketRoom(ticket.id)) return;

    // TAFSD-514: text from the Notification Templates page. A closing note the
    // staff member wrote replaces the body, as before.
    const text = await renderNotification(
      this.prisma,
      'notif_ticket_closed',
      { title: 'Query closed', body: 'Your support query{topic_clause} has been closed.' },
      { topic: ticket.subtopic?.trim() ?? '', topic_clause: ticket.subtopic?.trim() ? ` “${ticket.subtopic.trim()}”` : '' },
    );
    if (!text) return;
    const body = note?.trim() || text.body;

    await this.fcmService.sendToFamily(ticket.family_id, text.title, body, {
      type: 'SUPPORT_TICKET_CLOSED',
      ticketId: ticket.id,
    });
  }

  private async notifyStaffTicketCreated(ticket: {
    id: string;
    current_assignee_id: string | null;
    routed_role: StaffRole;
    routed_queue_id: number | null;
    subtopic?: string | null;
    description: string;
    families?: { household_name?: string | null } | null;
    students?: { full_name?: string | null } | null;
  }) {
    const superAdmins = await this.prisma.users.findMany({
      where: {
        role: StaffRole.SUPER_ADMIN,
        is_active: true,
        deleted_at: null,
      },
      select: { id: true },
    });

    const recipientIds = new Set(superAdmins.map((u) => u.id));

    if (ticket.current_assignee_id) {
      recipientIds.add(ticket.current_assignee_id);
    } else if (ticket.routed_queue_id != null) {
      // Unclaimed pool tickets have no assignee — notify the whole queue.
      const members = await this.routing.activeMembers(ticket.routed_queue_id);
      for (const m of members) recipientIds.add(m.id);
    }

    if (recipientIds.size === 0) return;

    const studentName = ticket.students?.full_name?.trim();
    const household = ticket.families?.household_name?.trim();
    const requester =
      studentName ||
      (household
        ? `FAMILY OF ${household.replace(/^family\s+of\s+/i, '').toUpperCase()}`
        : null);
    const topic = ticket.subtopic?.trim();
    const bodyParts = [requester, topic, ticket.description.slice(0, 80)].filter(
      Boolean,
    );

    // TAFSD-514: fixed text from the Notification Templates page; {summary} is the parent's words.
    const text = await renderNotification(
      this.prisma,
      'notif_staff_ticket_new',
      { title: 'New support ticket', body: '{summary}' },
      { summary: bodyParts.join(' · ') || 'A parent opened a new support ticket' },
    );
    if (!text) return;
    await this.fcmService.sendToUsers([...recipientIds], text.title, text.body, {
      type: 'SUPPORT_TICKET_CREATED',
      ticketId: ticket.id,
    });
  }

  private assertCanPostToTicket(
    ticket: {
      status: TicketStatus;
      current_assignee_id: string | null;
      category: TicketCategory;
    },
    staff: IJwtStaffPayload,
  ) {
    if (ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException('Ticket is closed');
    }
    if (ticket.current_assignee_id !== staff.sub && staff.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('You are not the assigned responder');
    }
  }
}
