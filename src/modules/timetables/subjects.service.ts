import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import {
  CreateSubjectDto,
  ListSubjectsQueryDto,
  UpdateSubjectDto,
} from './dto/timetables.dto';

@Injectable()
export class SubjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  async list(query: ListSubjectsQueryDto) {
    const where: Prisma.subjectsWhereInput = {};
    if (query.academic_system) {
      // A null academic_system marks a "universal" subject (e.g. Sports,
      // Taekwondo) pickable for any class regardless of segment.
      where.OR = [{ academic_system: query.academic_system }, { academic_system: null }];
    }
    if (query.active !== undefined) {
      where.is_active = query.active;
    }
    return this.prisma.subjects.findMany({
      where,
      orderBy: [{ name: 'asc' }],
    });
  }

  /** TAFSD-736: the catalogue with how often each subject is used. */
  async catalogue(q?: string) {
    const term = q?.trim();
    const [subjects, slots, groups, nodes] = await Promise.all([
      this.prisma.subjects.findMany({
        where: term ? { OR: [{ name: { contains: term, mode: 'insensitive' } }, { code: { contains: term, mode: 'insensitive' } }] } : {},
        orderBy: [{ name: 'asc' }],
      }),
      this.prisma.timetable_slots.groupBy({ by: ['subject_id'], _count: { _all: true } }),
      this.prisma.teaching_groups.groupBy({ by: ['subject_id'], _count: { _all: true } }),
      this.prisma.subject_tree_nodes.groupBy({ by: ['subject_id'], where: { subject_id: { not: null } }, _count: { _all: true } }),
    ]);
    const count = (rows: { subject_id: number | null; _count: { _all: number } }[], id: number) =>
      rows.find((r) => r.subject_id === id)?._count._all ?? 0;
    return subjects.map((s) => ({
      ...s,
      usage: { timetable_slots: count(slots, s.id), teaching_groups: count(groups, s.id), tree_nodes: count(nodes, s.id) },
    }));
  }

  async create(dto: CreateSubjectDto, changedBy?: string) {
    const name = dto.name.trim().toUpperCase();
    try {
      const record = await this.prisma.subjects.create({
        data: {
          name,
          code: dto.code?.trim() || null,
          academic_system: dto.academic_system?.trim() || null,
          subject_type: dto.subject_type ?? 'ACADEMIC',
          is_active: true,
        },
      });

      await this.auditLogs.log({
        entity_type: 'SUBJECT',
        entity_id: String(record.id),
        action: 'CREATED',
        new_value: record.name,
        changed_by: changedBy ?? 'system',
        note: `Created subject #${record.id} ("${record.name}"` +
          (record.code ? `, code ${record.code}` : '') +
          `, system ${record.academic_system ?? '—'}).`,
      });

      return record;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(
          'A subject with this name already exists',
        );
      }
      throw e;
    }
  }

  async update(id: number, dto: UpdateSubjectDto, changedBy?: string) {
    const existing = await this.prisma.subjects.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Subject not found');

    try {
      const record = await this.prisma.subjects.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim().toUpperCase() } : {}),
          ...(dto.code !== undefined ? { code: dto.code?.trim() || null } : {}),
          ...(dto.academic_system !== undefined
            ? { academic_system: dto.academic_system?.trim() || null }
            : {}),
          ...(dto.is_active !== undefined ? { is_active: dto.is_active } : {}),
          ...(dto.subject_type !== undefined ? { subject_type: dto.subject_type } : {}),
        },
      });

      const changes: string[] = [];
      if (existing.name !== record.name) {
        changes.push(`name "${existing.name}" → "${record.name}"`);
      }
      if ((existing.code ?? null) !== (record.code ?? null)) {
        changes.push(`code "${existing.code ?? '—'}" → "${record.code ?? '—'}"`);
      }
      if ((existing.academic_system ?? null) !== (record.academic_system ?? null)) {
        changes.push(`system "${existing.academic_system ?? '—'}" → "${record.academic_system ?? '—'}"`);
      }
      if (existing.subject_type !== record.subject_type) {
        changes.push(`type ${existing.subject_type} → ${record.subject_type}`);
      }
      if (existing.is_active !== record.is_active) {
        changes.push(`is_active ${existing.is_active} → ${record.is_active}`);
      }

      await this.auditLogs.log({
        entity_type: 'SUBJECT',
        entity_id: String(id),
        action: 'UPDATED',
        changed_by: changedBy ?? 'system',
        note: changes.length > 0
          ? `Subject #${id} ("${existing.name}") updated: ${changes.join(', ')}.`
          : `Subject #${id} ("${existing.name}") update submitted with no effective changes.`,
      });

      return record;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(
          'A subject with this name already exists',
        );
      }
      throw e;
    }
  }

  async remove(id: number, changedBy?: string) {
    const existing = await this.prisma.subjects.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Subject not found');

    // TAFSD-736: a subject anything points at is only switched off, never deleted.
    const [slotCount, groupCount, rollCount, nodeCount, teacherCount] = await Promise.all([
      this.prisma.timetable_slots.count({ where: { subject_id: id } }),
      this.prisma.teaching_groups.count({ where: { subject_id: id } }),
      this.prisma.attendance_roll_sessions.count({ where: { snapshot_subject_id: id } }),
      this.prisma.subject_tree_nodes.count({ where: { subject_id: id } }),
      // TAFSD-777: a teacher's class/section subjects.
      this.prisma.employee_class_section_subjects.count({ where: { subject_id: id } }),
    ]);
    const uses = slotCount + groupCount + rollCount + nodeCount + teacherCount;

    if (uses > 0) {
      const record = await this.prisma.subjects.update({
        where: { id },
        data: { is_active: false },
      });
      await this.auditLogs.log({
        entity_type: 'SUBJECT',
        entity_id: String(id),
        action: 'DELETED',
        field: 'is_active',
        old_value: String(existing.is_active),
        new_value: 'false',
        changed_by: changedBy ?? 'system',
        note: `Subject #${id} ("${existing.name}") soft-deactivated (still used by ${slotCount} timetable slot(s), ${groupCount} teaching group(s), ${rollCount} roll session(s), ${nodeCount} subject tree node(s), ${teacherCount} teacher assignment(s)).`,
      });
      return record;
    }

    await this.prisma.subjects.delete({ where: { id } });
    await this.auditLogs.log({
      entity_type: 'SUBJECT',
      entity_id: String(id),
      action: 'DELETED',
      old_value: existing.name,
      changed_by: changedBy ?? 'system',
      note: `Subject #${id} ("${existing.name}") permanently deleted.`,
    });
    return { id, deleted: true };
  }
}
