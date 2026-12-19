import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { ScopeService } from '../../common/scope/scope.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { SaveCampusRuleDto, SaveSetupDto } from './admission-tests.dto';
import {
  CAMPUS_RULE_DEFAULTS,
  type SetupState,
  describeSetupChange,
  matchDiscipline,
  normaliseDisciplines,
  normaliseSubjects,
  orphanedDisciplineRows,
} from './admission-test-settings.logic';

const SECTION = 'Admission tests';

const SETUP_INCLUDE = {
  subjects: {
    orderBy: [{ sort: 'asc' }, { id: 'asc' }],
    include: {
      subjects: {
        select: { id: true, name: true, code: true, is_active: true },
      },
    },
  },
} satisfies Prisma.admission_test_setupsInclude;

type SetupWithSubjects = Prisma.admission_test_setupsGetPayload<{
  include: typeof SETUP_INCLUDE;
}>;

const num = (d: Prisma.Decimal | number | null | undefined): number | null =>
  d == null ? null : Number(d);

function setupView(row: SetupWithSubjects) {
  const subjects = row.subjects.map((s) => ({
    subject_id: s.subject_id,
    name: s.subjects.name,
    code: s.subjects.code,
    is_active: s.subjects.is_active,
    max_marks: Number(s.max_marks),
    syllabus_text: s.syllabus_text,
    sort: s.sort,
  }));
  return {
    id: row.id,
    discipline: row.discipline,
    result_mode: row.result_mode,
    pass_mark: num(row.pass_mark),
    disciplines: row.disciplines,
    subjects,
    total_marks: subjects.reduce((t, s) => t + s.max_marks, 0),
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

function stateOf(row: SetupWithSubjects | null): SetupState | null {
  if (!row) return null;
  return {
    result_mode: row.result_mode,
    pass_mark: num(row.pass_mark),
    disciplines: row.disciplines,
    subjects: row.subjects.map((s) => ({
      name: s.subjects.name,
      max_marks: Number(s.max_marks),
      syllabus: s.syllabus_text,
    })),
  };
}

/**
 * TAFSD-749: the admission test settings. Each class's test (subjects from the
 * catalogue with max marks and a typed syllabus, result mode, pass mark, its
 * disciplines and their own subjects) and each campus's test-day rules. Every
 * change is in the activity log. Class and campus scope apply.
 */
@Injectable()
export class AdmissionTestSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  // ─── Classes ──────────────────────────────────────────────────────────────

  /** Every class the caller can see, in segment order, with how far its test is set up. */
  async listClasses(user: IJwtStaffPayload) {
    const classIds = this.scope.classIdsFor(user);
    const classes = await this.prisma.classes.findMany({
      where: classIds ? { id: { in: classIds } } : {},
      select: {
        id: true,
        class_code: true,
        description: true,
        segments: { select: { id: true, name: true, display_order: true } },
        admission_test_setups: { include: SETUP_INCLUDE },
      },
    });
    classes.sort(
      (a, b) =>
        (a.segments?.display_order ?? 999) -
          (b.segments?.display_order ?? 999) ||
        (a.segments?.id ?? 999) - (b.segments?.id ?? 999) ||
        a.id - b.id,
    );
    return classes.map((c) => {
      const base =
        c.admission_test_setups.find((s) => s.discipline === null) ?? null;
      const own = c.admission_test_setups.filter((s) => s.discipline !== null);
      const view = base ? setupView(base) : null;
      return {
        class_id: c.id,
        class_code: c.class_code,
        description: c.description,
        segment: c.segments
          ? { id: c.segments.id, name: c.segments.name }
          : null,
        is_set_up: !!base && base.subjects.length > 0,
        setup: view && {
          result_mode: view.result_mode,
          pass_mark: view.pass_mark,
          disciplines: view.disciplines,
          subject_names: view.subjects.map((s) => s.name),
          total_marks: view.total_marks,
          missing_syllabus: view.subjects.filter((s) => !s.syllabus_text)
            .length,
          own_discipline_setups: own.map((s) => s.discipline as string),
          updated_by: view.updated_by,
          updated_at: view.updated_at,
        },
      };
    });
  }

  /** One class's test: the class-wide setup and each discipline's own. */
  async getClass(classId: number, user: IJwtStaffPayload) {
    this.scope.assertClass(user, classId);
    const cls = await this.prisma.classes.findUnique({
      where: { id: classId },
      select: {
        id: true,
        class_code: true,
        description: true,
        segments: { select: { id: true, name: true } },
        admission_test_setups: { include: SETUP_INCLUDE },
      },
    });
    if (!cls) throw new NotFoundException('Class not found.');
    const base =
      cls.admission_test_setups.find((s) => s.discipline === null) ?? null;
    const own = cls.admission_test_setups
      .filter((s) => s.discipline !== null)
      .sort(
        (a, b) =>
          (base?.disciplines.indexOf(a.discipline!) ?? 0) -
          (base?.disciplines.indexOf(b.discipline!) ?? 0),
      );
    return {
      class_id: cls.id,
      class_code: cls.class_code,
      description: cls.description,
      segment: cls.segments,
      is_set_up: !!base && base.subjects.length > 0,
      setup: base ? setupView(base) : null,
      discipline_setups: own.map(setupView),
    };
  }

  /**
   * Save one setup row in full: the class-wide one (no discipline), or one
   * discipline's own subjects and syllabus. Saving the class-wide row with a
   * shorter discipline list removes the dropped disciplines' own setups.
   */
  async saveSetup(classId: number, dto: SaveSetupDto, user: IJwtStaffPayload) {
    this.scope.assertClass(user, classId);
    const by = this.actor(user);
    const cls = await this.prisma.classes.findUnique({
      where: { id: classId },
      select: { id: true, class_code: true },
    });
    if (!cls) throw new NotFoundException('Class not found.');

    const subjects = normaliseSubjects(dto.subjects);
    if (!subjects.ok) throw new BadRequestException(subjects.error);
    const requestedDiscipline = dto.discipline?.trim()
      ? dto.discipline.trim()
      : null;
    const resultMode = dto.result_mode;
    // A pass mark only means something when marks are entered.
    const passMark = resultMode === 'MARKS' ? (dto.pass_mark ?? null) : null;

    const subjectIds = subjects.rows.map((s) => s.subject_id);
    const found = await this.prisma.subjects.findMany({
      where: { id: { in: subjectIds } },
      select: { id: true, name: true, is_active: true },
    });
    const missing = subjectIds.filter((id) => !found.some((s) => s.id === id));
    if (missing.length)
      throw new BadRequestException(
        `Subject not found in the catalogue: #${missing.join(', #')}.`,
      );

    let label = '';
    let note = '';
    let removedOwn: string[] = [];
    let setupId = 0;
    try {
      await this.prisma.$transaction(
        async (tx) => {
          const rows = await tx.admission_test_setups.findMany({
            where: { class_id: classId },
            include: SETUP_INCLUDE,
          });
          const base = rows.find((r) => r.discipline === null) ?? null;

          let discipline: string | null = null;
          if (requestedDiscipline !== null) {
            if (!base)
              throw new BadRequestException(
                `Save ${cls.class_code}'s own test before giving a discipline its own subjects.`,
              );
            const match = matchDiscipline(
              base.disciplines,
              requestedDiscipline,
            );
            if (!match)
              throw new BadRequestException(
                `${requestedDiscipline} is not one of ${cls.class_code}'s disciplines. Add it to the class's list first.`,
              );
            discipline = match;
          }
          const current = rows.find((r) => r.discipline === discipline) ?? null;

          // A subject switched off in the catalogue can stay where it already is, but is not added anew.
          const kept = new Set(
            current?.subjects.map((s) => s.subject_id) ?? [],
          );
          const inactive = found
            .filter((s) => !s.is_active && !kept.has(s.id))
            .map((s) => s.name);
          if (inactive.length)
            throw new BadRequestException(
              `Switched off in the subject catalogue: ${inactive.join(', ')}.`,
            );

          const disciplines =
            discipline === null
              ? normaliseDisciplines(dto.disciplines ?? base?.disciplines ?? [])
              : [];
          const data = {
            result_mode: resultMode,
            pass_mark: passMark,
            disciplines,
            updated_by: by,
          };
          const saved = current
            ? await tx.admission_test_setups.update({
                where: { id: current.id },
                data,
              })
            : await tx.admission_test_setups.create({
                data: {
                  ...data,
                  class_id: classId,
                  discipline,
                  created_by: by,
                },
              });
          setupId = saved.id;

          await tx.admission_test_setup_subjects.deleteMany({
            where: { setup_id: saved.id },
          });
          if (subjects.rows.length) {
            await tx.admission_test_setup_subjects.createMany({
              data: subjects.rows.map((s) => ({ ...s, setup_id: saved.id })),
            });
          }

          if (discipline === null) {
            const orphans = orphanedDisciplineRows(rows, disciplines);
            if (orphans.length) {
              await tx.admission_test_setups.deleteMany({
                where: { id: { in: orphans.map((o) => o.id) } },
              });
              removedOwn = orphans.map((o) => o.discipline as string);
            }
          }

          const after = await tx.admission_test_setups.findUniqueOrThrow({
            where: { id: saved.id },
            include: SETUP_INCLUDE,
          });
          label =
            discipline === null
              ? cls.class_code
              : `${cls.class_code} ${discipline}`;
          note = describeSetupChange(stateOf(current), stateOf(after)!);
        },
        { timeout: 30000 },
      );
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'Someone else saved this class at the same moment. Reload and try again.',
        );
      }
      throw err;
    }

    const extra = removedOwn.length
      ? ` Removed the own subjects of ${removedOwn.join(', ')} (no longer a discipline).`
      : '';
    await this.audit(
      'ADMISSION_TEST_SETUP',
      setupId,
      'UPDATED',
      by,
      `Admission test ${label}: ${note}${extra}`,
    );
    return this.getClass(classId, user);
  }

  /**
   * Remove a discipline's own subjects (it falls back to the class's), or with no
   * discipline the class's whole test, which leaves the class not set up.
   */
  async removeSetup(
    classId: number,
    discipline: string | undefined,
    user: IJwtStaffPayload,
  ) {
    this.scope.assertClass(user, classId);
    const by = this.actor(user);
    const cls = await this.prisma.classes.findUnique({
      where: { id: classId },
      select: { id: true, class_code: true },
    });
    if (!cls) throw new NotFoundException('Class not found.');
    const rows = await this.prisma.admission_test_setups.findMany({
      where: { class_id: classId },
    });
    const wanted = discipline?.trim();
    if (wanted) {
      const row = rows.find(
        (r) =>
          r.discipline !== null &&
          r.discipline.toLowerCase() === wanted.toLowerCase(),
      );
      if (!row)
        throw new NotFoundException(
          `${wanted} has no subjects of its own in ${cls.class_code}.`,
        );
      await this.prisma.admission_test_setups.delete({ where: { id: row.id } });
      await this.audit(
        'ADMISSION_TEST_SETUP',
        row.id,
        'DELETED',
        by,
        `Admission test ${cls.class_code} ${row.discipline}: own subjects removed; it uses the class's.`,
      );
    } else {
      if (!rows.length)
        throw new NotFoundException(
          `${cls.class_code} has no admission test set up.`,
        );
      await this.prisma.admission_test_setups.deleteMany({
        where: { class_id: classId },
      });
      const base = rows.find((r) => r.discipline === null);
      await this.audit(
        'ADMISSION_TEST_SETUP',
        base?.id ?? rows[0].id,
        'DELETED',
        by,
        `Admission test ${cls.class_code}: removed; the class is not set up.`,
      );
    }
    return this.getClass(classId, user);
  }

  // ─── Campuses ─────────────────────────────────────────────────────────────

  /** Each campus the caller can see, with its rules or the defaults when it has none. */
  async listCampusRules(user: IJwtStaffPayload) {
    const campusIds = this.scope.campusIdsFor(user);
    const campuses = await this.prisma.campuses.findMany({
      where: {
        is_active: true,
        ...(campusIds ? { id: { in: campusIds } } : {}),
      },
      select: {
        id: true,
        campus_code: true,
        campus_name: true,
        address: true,
        admission_test_campus_rule: true,
      },
      orderBy: { id: 'asc' },
    });
    return campuses.map((c) => this.campusRuleView(c));
  }

  async saveCampusRule(
    campusId: number,
    dto: SaveCampusRuleDto,
    user: IJwtStaffPayload,
  ) {
    this.scope.assertCampus(user, campusId);
    const by = this.actor(user);
    const campus = await this.prisma.campuses.findUnique({
      where: { id: campusId },
      select: {
        id: true,
        campus_code: true,
        campus_name: true,
        address: true,
        admission_test_campus_rule: true,
      },
    });
    if (!campus) throw new NotFoundException('Campus not found.');
    const before = this.campusRuleView(campus);
    const data = {
      min_gap_days: dto.min_gap_days,
      test_time: dto.test_time,
      venue: dto.venue?.trim() || null,
      max_per_saturday: dto.max_per_saturday ?? null,
      instructions_text:
        dto.instructions_text?.replace(/\r\n/g, '\n').trim() || null,
      updated_by: by,
    };
    const saved = await this.prisma.admission_test_campus_rules.upsert({
      where: { campus_id: campusId },
      update: data,
      create: { ...data, campus_id: campusId, created_by: by },
    });
    const after = this.campusRuleView({
      ...campus,
      admission_test_campus_rule: saved,
    });
    const changes: string[] = [];
    if (before.min_gap_days !== after.min_gap_days)
      changes.push(`gap ${before.min_gap_days} → ${after.min_gap_days} days`);
    if (before.test_time !== after.test_time)
      changes.push(`time ${before.test_time} → ${after.test_time}`);
    if (before.venue !== after.venue)
      changes.push(
        `venue ${before.venue ?? 'campus address'} → ${after.venue ?? 'campus address'}`,
      );
    if (before.max_per_saturday !== after.max_per_saturday)
      changes.push(
        `cap ${before.max_per_saturday ?? 'none'} → ${after.max_per_saturday ?? 'none'}`,
      );
    if (before.instructions_text !== after.instructions_text)
      changes.push('instructions edited');
    await this.audit(
      'ADMISSION_TEST_CAMPUS_RULE',
      saved.id,
      before.is_default ? 'CREATED' : 'UPDATED',
      by,
      `Admission test rules ${campus.campus_name}: ${changes.length ? changes.join('; ') : 'saved with no changes'}.`,
    );
    return after;
  }

  // ─── Subjects ─────────────────────────────────────────────────────────────

  /**
   * The Subjects search box on the settings page (CLAUDE.md Rule 2): active
   * catalogue subjects by name or code. An empty query returns nothing.
   */
  async searchSubjects(q?: string) {
    const term = q?.trim();
    if (!term) return [];
    return this.prisma.subjects.findMany({
      where: {
        is_active: true,
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { code: { contains: term, mode: 'insensitive' } },
        ],
      },
      select: { id: true, name: true, code: true, subject_type: true },
      orderBy: [{ name: 'asc' }],
      take: 20,
    });
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private campusRuleView(c: {
    id: number;
    campus_code: string;
    campus_name: string;
    address: string | null;
    admission_test_campus_rule: {
      min_gap_days: number;
      test_time: string;
      venue: string | null;
      max_per_saturday: number | null;
      instructions_text: string | null;
      updated_by: string | null;
      updated_at: Date;
    } | null;
  }) {
    const r = c.admission_test_campus_rule;
    return {
      campus_id: c.id,
      campus_code: c.campus_code,
      campus_name: c.campus_name,
      address: c.address,
      is_default: !r,
      min_gap_days: r?.min_gap_days ?? CAMPUS_RULE_DEFAULTS.min_gap_days,
      test_time: r?.test_time ?? CAMPUS_RULE_DEFAULTS.test_time,
      /** Null: the campus address. */
      venue: r?.venue ?? null,
      /** What the slip prints. */
      venue_effective: r?.venue ?? c.address ?? null,
      max_per_saturday:
        r?.max_per_saturday ?? CAMPUS_RULE_DEFAULTS.max_per_saturday,
      instructions_text:
        r?.instructions_text ?? CAMPUS_RULE_DEFAULTS.instructions_text,
      updated_by: r?.updated_by ?? null,
      updated_at: r?.updated_at ?? null,
    };
  }

  private actor(user: IJwtStaffPayload) {
    return user?.username || String(user?.sub ?? 'system');
  }

  private async audit(
    entity: string,
    id: number,
    action: string,
    by: string,
    note: string,
  ) {
    await this.auditLogs.log({
      entity_type: entity,
      entity_id: String(id),
      action,
      changed_by: by,
      note,
      section: SECTION,
    });
  }
}
