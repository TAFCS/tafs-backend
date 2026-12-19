import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { assertClassInScope } from '../../common/staff-scope';
import { ScopeService } from '../../common/scope/scope.service';
import { auditActorLabel } from '../../common/utils/audit-actor.util';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { pktToday } from '../../common/utils/pkt-time.util';
import { isALevelClass } from '../../common/utils/school-heading.util';
import { endChoicesForGroup, openChoicesForGroup } from '../subject-trees/student-subjects.sync';
import { BulkEnrollDto, CreateTeachingGroupDto, UpdateTeachingGroupDto } from './dto/teaching-groups.dto';
import { ClassPeriodsService } from './class-periods.service';

/** TAFSD-778: enrolment + subject-choice writes, against the remote database. */
const SYNC_TX = { maxWait: 10_000, timeout: 30_000 };

@Injectable()
export class TeachingGroupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    private readonly classPeriods: ClassPeriodsService,
    private readonly scope: ScopeService,
  ) {}

  private assertCampusAccess(user: IJwtStaffPayload, campusId: number) {
    this.scope.assertCampus(user, campusId);
  }

  private groupInclude() {
    return {
      classes: { select: { id: true, description: true, class_code: true, academic_system: true } },
      subjects: { select: { id: true, name: true, code: true, academic_system: true } },
      employee_profiles: { select: { id: true, full_name: true, employee_code: true } },
      campuses: { select: { id: true, campus_name: true, campus_code: true } },
      _count: { select: { student_subject_enrollments: true } },
    } satisfies Prisma.teaching_groupsInclude;
  }

  async list(campusId: number, classId: number, academicYear: string, user: IJwtStaffPayload) {
    this.assertCampusAccess(user, campusId);
    assertClassInScope(user, classId);
    this.scope.assertClass(user, classId);

    return this.prisma.teaching_groups.findMany({
      where: { campus_id: campusId, class_id: classId, academic_year: academicYear },
      include: this.groupInclude(),
      orderBy: [{ subjects: { name: 'asc' } }, { employee_profiles: { full_name: 'asc' } }],
    });
  }

  async create(dto: CreateTeachingGroupDto, user: IJwtStaffPayload) {
    this.assertCampusAccess(user, dto.campus_id);
    assertClassInScope(user, dto.class_id);
    this.scope.assertClass(user, dto.class_id);

    const [subject, employee, campusClass] = await Promise.all([
      this.prisma.subjects.findFirst({ where: { id: dto.subject_id, is_active: true } }),
      this.prisma.employee_profiles.findUnique({ where: { id: dto.employee_id } }),
      this.prisma.campus_classes.findFirst({
        where: { campus_id: dto.campus_id, class_id: dto.class_id },
      }),
    ]);
    if (!subject) throw new BadRequestException('Subject not found or inactive');
    if (!employee) throw new BadRequestException('Employee not found');
    if (!campusClass) throw new BadRequestException('Class is not offered at this campus');

    const created = await this.prisma.teaching_groups.create({
      data: {
        campus_id: dto.campus_id,
        class_id: dto.class_id,
        subject_id: dto.subject_id,
        employee_id: dto.employee_id,
        academic_year: dto.academic_year,
        label: dto.label?.trim() || null,
      },
      include: this.groupInclude(),
    });

    void this.auditLogs.log({
      entity_type: 'TEACHING_GROUP',
      entity_id: String(created.id),
      action: 'CREATED',
      changed_by: auditActorLabel(user),
      note: `Teaching group created: ${created.subjects.name} — ${created.employee_profiles.full_name} for ${created.classes.description}, academic year ${dto.academic_year}.`,
    });

    return created;
  }

  async update(id: number, dto: UpdateTeachingGroupDto, user: IJwtStaffPayload) {
    const existing = await this.prisma.teaching_groups.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Teaching group not found');
    this.assertCampusAccess(user, existing.campus_id);
    assertClassInScope(user, existing.class_id);
    this.scope.assertClass(user, existing.class_id);

    if (dto.employee_id != null) {
      const employee = await this.prisma.employee_profiles.findUnique({
        where: { id: dto.employee_id },
      });
      if (!employee) throw new BadRequestException('Employee not found');
    }

    // TAFSD-778: switching a group off ends its students' subject choices
    // (unless another active group of that subject holds them); switching it
    // back on reopens them. Same transaction as the flip.
    const flips = dto.is_active !== undefined && dto.is_active !== existing.is_active;
    const { updated, synced } = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.teaching_groups.update({
        where: { id },
        data: {
          employee_id: dto.employee_id,
          label: dto.label !== undefined ? dto.label?.trim() || null : undefined,
          is_active: dto.is_active,
        },
        include: this.groupInclude(),
      });
      const synced = flips ? await this.syncGroupChoices(tx, existing, dto.is_active!, auditActorLabel(user)) : null;
      return { updated, synced };
    }, SYNC_TX);

    void this.auditLogs.log({
      entity_type: 'TEACHING_GROUP',
      entity_id: String(id),
      action: 'UPDATED',
      changed_by: auditActorLabel(user),
      note: `Teaching group #${id} updated.${synced ? ` ${synced}` : ''}`,
    });

    return updated;
  }

  async remove(id: number, user: IJwtStaffPayload) {
    const existing = await this.prisma.teaching_groups.findUnique({
      where: { id },
      include: {
        _count: { select: { student_subject_enrollments: true, timetables: true } },
      },
    });
    if (!existing) throw new NotFoundException('Teaching group not found');
    this.assertCampusAccess(user, existing.campus_id);
    assertClassInScope(user, existing.class_id);
    this.scope.assertClass(user, existing.class_id);

    const hasDependents =
      existing._count.student_subject_enrollments > 0 || existing._count.timetables > 0;

    if (hasDependents) {
      const synced = await this.prisma.$transaction(async (tx) => {
        await tx.teaching_groups.update({
          where: { id },
          data: { is_active: false },
        });
        return existing.is_active ? this.syncGroupChoices(tx, existing, false, auditActorLabel(user)) : null;
      }, SYNC_TX);
      void this.auditLogs.log({
        entity_type: 'TEACHING_GROUP',
        entity_id: String(id),
        action: 'DEACTIVATED',
        changed_by: auditActorLabel(user),
        note: `Teaching group #${id} deactivated (has enrollments/timetable data, not hard-deleted).${synced ? ` ${synced}` : ''}`,
      });
      return { deactivated: true };
    }

    await this.prisma.teaching_groups.delete({ where: { id } });
    void this.auditLogs.log({
      entity_type: 'TEACHING_GROUP',
      entity_id: String(id),
      action: 'DELETED',
      changed_by: auditActorLabel(user),
      note: `Teaching group #${id} deleted.`,
    });
    return { deleted: true };
  }

  /** Also used by the Student subjects bulk untick (TAFSD-782) before it takes students out of groups. */
  async assertGroupAccess(id: number, user: IJwtStaffPayload) {
    const group = await this.prisma.teaching_groups.findUnique({ where: { id } });
    if (!group) throw new NotFoundException('Teaching group not found');
    this.assertCampusAccess(user, group.campus_id);
    assertClassInScope(user, group.class_id);
    this.scope.assertClass(user, group.class_id);
    return group;
  }

  async getRoster(id: number, user: IJwtStaffPayload) {
    await this.assertGroupAccess(id, user);
    return this.prisma.student_subject_enrollments.findMany({
      where: { teaching_group_id: id },
      include: {
        students: {
          select: {
            cc: true,
            full_name: true,
            gr_number: true,
            class_id: true,
            section_id: true,
            sections: { select: { id: true, description: true } },
          },
        },
      },
      orderBy: { students: { full_name: 'asc' } },
    });
  }

  async bulkEnroll(id: number, dto: BulkEnrollDto, user: IJwtStaffPayload) {
    const group = await this.assertGroupAccess(id, user);

    const students = await this.prisma.students.findMany({
      where: { cc: { in: dto.student_ids } },
      select: { cc: true, class_id: true },
    });
    const foundIds = new Set(students.map((s) => s.cc));
    const missing = dto.student_ids.filter((sid) => !foundIds.has(sid));
    if (missing.length > 0) {
      throw new BadRequestException(`Students not found: ${missing.join(', ')}`);
    }
    const wrongClass = students.filter((s) => s.class_id !== group.class_id);
    if (wrongClass.length > 0) {
      throw new ConflictException(
        `Students not in class #${group.class_id}: ${wrongClass.map((s) => s.cc).join(', ')}`,
      );
    }

    // TAFSD-778: enrolling is also choosing the subject. Each student gets an
    // open choice for the group's subject in their class tree, in the same
    // transaction as the enrolment.
    const by = auditActorLabel(user);
    const synced = await this.prisma.$transaction(async (tx) => {
      await tx.student_subject_enrollments.createMany({
        data: dto.student_ids.map((studentId) => ({
          student_id: studentId,
          teaching_group_id: id,
          academic_year: dto.academic_year,
        })),
        skipDuplicates: true,
      });
      if (!group.is_active) return null;
      return openChoicesForGroup(tx, group, dto.student_ids, dto.academic_year, pktToday(), by);
    }, SYNC_TX);

    void this.auditLogs.log({
      entity_type: 'TEACHING_GROUP',
      entity_id: String(id),
      action: 'ENROLLED',
      changed_by: by,
      note:
        `Enrolled ${dto.student_ids.length} student(s) into teaching group #${id} for ${dto.academic_year}.` +
        (synced == null
          ? ''
          : synced.node_id == null
            ? ' No subject choice recorded: the class subject tree has no such subject.'
            : ` Subject choices: ${synced.opened} opened, ${synced.reopened} reopened, ${synced.already} already open.`),
    });

    return this.getRoster(id, user);
  }

  /**
   * The active groups whose list a student leaves when they leave `group`. In
   * AS/A2 a subject's groups (theory, practical) are one list, so it is all of
   * them. Elsewhere two groups of a subject hold different students (SR-I
   * Islamiyat by section), so it is this one alone (TAFSD-787).
   */
  private async groupsSharingList(
    tx: Prisma.TransactionClient,
    group: { id: number; campus_id: number; class_id: number; subject_id: number; academic_year: string; is_active: boolean },
  ): Promise<{ ids: number[]; sharedList: boolean }> {
    const cls = await tx.classes.findUnique({
      where: { id: group.class_id },
      select: { academic_system: true },
    });
    if (!group.is_active || !isALevelClass(group.class_id, null, null, cls?.academic_system)) {
      return { ids: [group.id], sharedList: false };
    }
    const groups = await tx.teaching_groups.findMany({
      where: {
        campus_id: group.campus_id,
        class_id: group.class_id,
        subject_id: group.subject_id,
        academic_year: group.academic_year,
        is_active: true,
      },
      select: { id: true },
    });
    return { ids: groups.map((g) => g.id), sharedList: true };
  }

  async removeEnrollment(id: number, studentId: number, user: IJwtStaffPayload) {
    const group = await this.assertGroupAccess(id, user);
    const by = auditActorLabel(user);

    // TAFSD-778: leaving the group ends the subject choice, unless another
    // active group of the same subject still holds the student.
    const { ended, left } = await this.prisma.$transaction(async (tx) => {
      const { ids, sharedList } = await this.groupsSharingList(tx, group);
      const rows = await tx.student_subject_enrollments.findMany({
        where: { teaching_group_id: { in: ids }, student_id: studentId },
        select: { teaching_group_id: true, academic_year: true },
      });
      if (!rows.some((r) => r.teaching_group_id === id)) {
        throw new NotFoundException('Enrollment not found');
      }
      await tx.student_subject_enrollments.deleteMany({
        where: { teaching_group_id: { in: ids }, student_id: studentId },
      });
      const left = [...new Set(rows.map((r) => r.teaching_group_id))];
      if (!group.is_active) return { ended: 0, left };
      let n = 0;
      for (const year of new Set(rows.map((r) => r.academic_year))) {
        n += (
          await endChoicesForGroup(tx, group, [studentId], year, pktToday(), by, { sharedList })
        ).ended;
      }
      return { ended: n, left };
    }, SYNC_TX);

    const others = left.filter((g) => g !== id);
    for (const groupId of left) {
      void this.auditLogs.log({
        entity_type: 'TEACHING_GROUP',
        entity_id: String(groupId),
        action: 'UNENROLLED',
        changed_by: by,
        note:
          groupId === id
            ? `Removed student #${studentId} from teaching group #${id}.${others.length ? ` Also left #${others.join(', #')}: one list for the subject.` : ''}${ended ? ' Their subject choice ended today.' : ''}`
            : `Removed student #${studentId} from teaching group #${groupId}, together with #${id}: one list for the subject.`,
      });
    }

    return { removed: true, choice_ended: ended > 0, also_left: others };
  }

  /**
   * TAFSD-778: a group switched on or off opens or ends the subject choices of
   * everyone enrolled in it. Returns a line for the audit note.
   */
  private async syncGroupChoices(
    tx: Prisma.TransactionClient,
    group: { id: number; class_id: number; subject_id: number; academic_year: string },
    active: boolean,
    by: string,
  ): Promise<string | null> {
    const rows = await tx.student_subject_enrollments.findMany({
      where: { teaching_group_id: group.id },
      select: { student_id: true, academic_year: true },
    });
    if (!rows.length) return null;
    const byYear = new Map<string, number[]>();
    for (const r of rows) byYear.set(r.academic_year, [...(byYear.get(r.academic_year) ?? []), r.student_id]);
    let opened = 0;
    let ended = 0;
    for (const [year, ids] of byYear) {
      if (active) {
        const r = await openChoicesForGroup(tx, group, ids, year, pktToday(), by);
        opened += r.opened + r.reopened;
      } else {
        ended += (await endChoicesForGroup(tx, group, ids, year, pktToday(), by)).ended;
      }
    }
    return active ? `Subject choices reopened: ${opened}.` : `Subject choices ended: ${ended}.`;
  }

  async listStudentSubjectEnrollments(studentId: number, user: IJwtStaffPayload) {
    if (!this.scope.isExempt(user)) {
      const visible = await this.prisma.students.count({
        where: { cc: studentId, ...this.scope.whereForStudents(user) },
      });
      if (!visible) throw new NotFoundException(`Student #${studentId} not found`);
    }
    return this.prisma.student_subject_enrollments.findMany({
      where: { student_id: studentId },
      include: {
        teaching_groups: {
          include: {
            subjects: { select: { id: true, name: true, code: true } },
            employee_profiles: { select: { id: true, full_name: true } },
            classes: { select: { id: true, description: true } },
          },
        },
      },
      orderBy: { academic_year: 'desc' },
    });
  }

  private deriveCurrentAcademicYear(): string {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth(); // 0-indexed; Aug = 7
    const startYear = month >= 7 ? year : year - 1;
    return `${startYear}-${startYear + 1}`;
  }

  /** A student's own weekly schedule, merged across every teaching group
   * they're enrolled in (each subject can have a different teacher/room). */
  async getStudentWeeklySlots(studentId: number) {
    const academicYear = this.deriveCurrentAcademicYear();

    const enrollments = await this.prisma.student_subject_enrollments.findMany({
      where: { student_id: studentId, academic_year: academicYear },
      select: { teaching_group_id: true },
    });
    const groupIds = [...new Set(enrollments.map((e) => e.teaching_group_id))];
    if (groupIds.length === 0) return { blocks: [] };

    const timetables = await this.prisma.timetables.findMany({
      where: { teaching_group_id: { in: groupIds }, is_active: true, academic_year: academicYear },
      select: { id: true, teaching_group_id: true },
    });
    const timetableIds = timetables.map((t) => t.id);
    if (timetableIds.length === 0) return { blocks: [] };

    const slots = await this.prisma.timetable_slots.findMany({
      where: { timetable_id: { in: timetableIds } },
      include: {
        subjects: { select: { id: true, name: true, code: true } },
        employee_profiles: { select: { id: true, full_name: true } },
        timetables: {
          select: {
            campus_id: true,
            class_id: true,
            teaching_group_id: true,
            teaching_groups: { select: { id: true, label: true } },
          },
        },
      },
      orderBy: [{ day_of_week: 'asc' }, { block_number: 'asc' }, { slot_order: 'asc' }],
    });

    // Each teaching group's class may run a different bell schedule, so
    // times are resolved per (campus, class, block) rather than off one
    // shared global list.
    const periods = await this.classPeriods.resolveMany(
      slots.map((slot) => ({
        campus_id: slot.timetables.campus_id,
        class_id: slot.timetables.class_id,
        block_number: slot.block_number,
      })),
    );

    return {
      blocks: slots.map((slot) => {
        const period = periods.get(
          `${slot.timetables.campus_id}:${slot.timetables.class_id}:${slot.block_number}`,
        );
        return {
          id: slot.id,
          day_of_week: slot.day_of_week,
          block_number: slot.block_number,
          start_time: period?.start_time ?? null,
          end_time: period?.end_time ?? null,
          label: period?.label ?? null,
          room: slot.room,
          subject: slot.subjects,
          teacher: slot.employee_profiles,
          campus_id: slot.timetables.campus_id,
          class_id: slot.timetables.class_id,
          teaching_group_id: slot.timetables.teaching_group_id,
          teaching_group_label: slot.timetables.teaching_groups?.label ?? null,
        };
      }),
    };
  }
}
