import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import {
  GR_PREFIX_RE,
  SERIES_CAMPUS_SELECT,
  allocateInSeries,
  checkIsALevel,
  configuredGrNumber,
  resolveGrSeries,
  seriesForCampusRow,
  studentGrPrefixForCampus,
} from '../../common/utils/gr-number.util';
import { CreateSubCampusDto, UpdateSubCampusDto } from './dto/sub-campus.dto';

type Db = PrismaService | Prisma.TransactionClient;

const SUB_CAMPUS_SELECT = {
  id: true,
  campus_id: true,
  code: true,
  name: true,
  address: true,
  uan_number: true,
  gr_prefix: true,
  is_active: true,
  sub_campus_classes: {
    select: { class_id: true },
    orderBy: { class_id: 'asc' as const },
  },
  campuses: { select: { address: true, uan_number: true, gr_prefix: true } },
} satisfies Prisma.sub_campusesSelect;

type SubCampusRow = Prisma.sub_campusesGetPayload<{
  select: typeof SUB_CAMPUS_SELECT;
}>;

/** A student whose G.R. is not in the series their campus/sub-campus now configures. */
export type GrSeriesMismatch = {
  cc: number;
  gr_number: string;
  expected_prefix: string;
};

/** '' / null / whitespace → null (inherit); otherwise trimmed, upper-cased. */
function blankToNull(v: string | null | undefined): string | null | undefined {
  if (v === undefined) return undefined;
  const t = (v ?? '').trim();
  return t ? t : null;
}

function normalizePrefix(
  v: string | null | undefined,
): string | null | undefined {
  const t = blankToNull(v);
  if (t == null) return t;
  const up = t.toUpperCase();
  if (!GR_PREFIX_RE.test(up) || up.length > 20) {
    throw new BadRequestException(
      `G.R. prefix "${t}" must be letters/digits in parts joined by hyphens and end with a hyphen, e.g. K-1-`,
    );
  }
  return up;
}

/**
 * TAFSD-672: sub-campuses (Johar's Campus 2/3/4 and TAFSAL) and the student G.R. series
 * settings of campuses and sub-campuses.
 *
 * Students stay on their campus. A sub-campus reaches them through the classes it covers, and
 * inherits the campus's address, UAN and G.R. prefix unless it sets its own.
 *
 * Invariant kept by every settings write here: changing which prefix applies to a student never
 * strands that student on a G.R. outside their configured series. If it would, the write is
 * refused and the students must be renumbered first (TAFSD-665's script does both at once).
 */
@Injectable()
export class SubCampusesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  private present(row: SubCampusRow) {
    const { sub_campus_classes, campuses, ...rest } = row;
    return {
      ...rest,
      class_ids: sub_campus_classes.map((c) => c.class_id),
      effective: {
        address: rest.address ?? campuses.address ?? null,
        uan_number: rest.uan_number ?? campuses.uan_number ?? null,
        gr_prefix: rest.gr_prefix ?? campuses.gr_prefix ?? null,
      },
    };
  }

  async list(campusId: number) {
    await this.assertCampus(campusId);
    const rows = await this.prisma.sub_campuses.findMany({
      where: { campus_id: campusId },
      orderBy: { name: 'asc' },
      select: SUB_CAMPUS_SELECT,
    });
    return rows.map((r) => this.present(r));
  }

  async findOne(id: number) {
    const row = await this.prisma.sub_campuses.findUnique({
      where: { id },
      select: SUB_CAMPUS_SELECT,
    });
    if (!row) throw new NotFoundException(`Sub-campus ${id} not found`);
    return this.present(row);
  }

  /** The campus a sub-campus belongs to (for scope checks), or 404. */
  async campusOf(id: number): Promise<number> {
    const row = await this.prisma.sub_campuses.findUnique({
      where: { id },
      select: { campus_id: true },
    });
    if (!row) throw new NotFoundException(`Sub-campus ${id} not found`);
    return row.campus_id;
  }

  async create(campusId: number, dto: CreateSubCampusDto, changedBy: string) {
    await this.assertCampus(campusId);
    const code = dto.code.trim().toUpperCase();
    const name = dto.name.trim();
    if (!code || !name)
      throw new BadRequestException('A sub-campus needs a code and a name');
    const gr_prefix = normalizePrefix(dto.gr_prefix) ?? null;

    const id = await this.prisma.$transaction(async (tx) => {
      const before = await this.mismatches(tx, campusId);
      const created = await tx.sub_campuses
        .create({
          data: {
            campus_id: campusId,
            code,
            name,
            address: blankToNull(dto.address) ?? null,
            uan_number: blankToNull(dto.uan_number) ?? null,
            gr_prefix,
          },
          select: { id: true },
        })
        .catch((e) => this.rethrowUnique(e));
      if (dto.class_ids?.length)
        await this.replaceClasses(tx, created.id, campusId, dto.class_ids);
      await this.assertNoNewMismatches(tx, campusId, before);
      return created.id;
    });

    this.auditLogs.log({
      entity_type: 'CAMPUS',
      entity_id: String(campusId),
      action: 'CREATED',
      section: 'school-setup',
      new_value: name,
      changed_by: changedBy,
      note: `Sub-campus "${name}" (${code}) added to campus #${campusId}.`,
    });
    return this.findOne(id);
  }

  async update(id: number, dto: UpdateSubCampusDto, changedBy: string) {
    const existing = await this.prisma.sub_campuses.findUnique({
      where: { id },
      select: SUB_CAMPUS_SELECT,
    });
    if (!existing) throw new NotFoundException(`Sub-campus ${id} not found`);
    const campusId = existing.campus_id;

    const data: Prisma.sub_campusesUpdateInput = {};
    if (dto.code !== undefined) {
      const code = dto.code.trim().toUpperCase();
      if (!code) throw new BadRequestException('A sub-campus needs a code');
      data.code = code;
    }
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) throw new BadRequestException('A sub-campus needs a name');
      data.name = name;
    }
    if (dto.address !== undefined) data.address = blankToNull(dto.address);
    if (dto.uan_number !== undefined)
      data.uan_number = blankToNull(dto.uan_number);
    if (dto.gr_prefix !== undefined)
      data.gr_prefix = normalizePrefix(dto.gr_prefix);
    if (dto.is_active !== undefined) data.is_active = dto.is_active;

    await this.prisma.$transaction(async (tx) => {
      const before = await this.mismatches(tx, campusId);
      await tx.sub_campuses
        .update({ where: { id }, data })
        .catch((e) => this.rethrowUnique(e));
      if (dto.class_ids !== undefined)
        await this.replaceClasses(tx, id, campusId, dto.class_ids);
      await this.assertNoNewMismatches(tx, campusId, before);
    });

    const after = await this.findOne(id);
    const before = this.present(existing);
    const changes: string[] = [];
    for (const k of [
      'code',
      'name',
      'address',
      'uan_number',
      'gr_prefix',
      'is_active',
    ] as const) {
      if (String(before[k] ?? '') !== String(after[k] ?? ''))
        changes.push(`${k} "${before[k] ?? '—'}" → "${after[k] ?? '—'}"`);
    }
    if (before.class_ids.join(',') !== after.class_ids.join(',')) {
      changes.push(
        `classes [${before.class_ids.join(', ')}] → [${after.class_ids.join(', ')}]`,
      );
    }
    if (changes.length) {
      this.auditLogs.log({
        entity_type: 'CAMPUS',
        entity_id: String(campusId),
        action: 'UPDATED',
        section: 'school-setup',
        changed_by: changedBy,
        note: `Sub-campus "${existing.name}" of campus #${campusId} updated: ${changes.join(', ')}.`,
      });
    }
    return after;
  }

  async remove(id: number, changedBy: string) {
    const existing = await this.prisma.sub_campuses.findUnique({
      where: { id },
      select: { id: true, campus_id: true, name: true, code: true },
    });
    if (!existing) throw new NotFoundException(`Sub-campus ${id} not found`);
    await this.prisma.$transaction(async (tx) => {
      const before = await this.mismatches(tx, existing.campus_id);
      await tx.sub_campuses.delete({ where: { id } });
      await this.assertNoNewMismatches(tx, existing.campus_id, before);
    });
    this.auditLogs.log({
      entity_type: 'CAMPUS',
      entity_id: String(existing.campus_id),
      action: 'DELETED',
      section: 'school-setup',
      old_value: existing.name,
      changed_by: changedBy,
      note: `Sub-campus "${existing.name}" (${existing.code}) removed from campus #${existing.campus_id}.`,
    });
  }

  /**
   * Set a campus's student G.R. prefix ('' / null clears it). Refused when it would leave a
   * student of the campus holding a G.R. outside their configured series. Returns true if it changed.
   */
  async setCampusGrPrefix(
    tx: Prisma.TransactionClient,
    campusId: number,
    value: string | null | undefined,
  ): Promise<boolean> {
    if (value === undefined) return false;
    const next = normalizePrefix(value) ?? null;
    const current = await tx.campuses.findUnique({
      where: { id: campusId },
      select: { gr_prefix: true },
    });
    if (!current) throw new NotFoundException(`Campus ${campusId} not found`);
    if ((current.gr_prefix ?? null) === next) return false;
    const before = await this.mismatches(tx, campusId);
    await tx.campuses.update({
      where: { id: campusId },
      data: { gr_prefix: next },
    });
    await this.assertNoNewMismatches(tx, campusId, before);
    return true;
  }

  /**
   * The G.R. series a new student of this campus (and class) gets, and the next number in it.
   * Read by the registration form and the enrollment page.
   */
  async grSeries(
    campusId: number,
    opts: { classId?: number; academicSystem?: string },
  ) {
    let isALevel = checkIsALevel(opts.academicSystem, undefined);
    if (opts.classId) {
      const cls = await this.prisma.classes.findUnique({
        where: { id: opts.classId },
        select: { academic_system: true, class_code: true },
      });
      if (cls)
        isALevel =
          isALevel || checkIsALevel(cls.academic_system, cls.class_code);
    }
    const series = await resolveGrSeries(this.prisma, campusId, {
      classId: opts.classId ?? null,
      isALevel,
    });
    if (!series) throw new NotFoundException(`Campus ${campusId} not found`);
    const [next_gr] = await allocateInSeries(this.prisma, series, 1);
    return {
      prefix: series.prefix,
      mode: series.mode,
      source: series.source,
      sub_campus: series.subCampus,
      next_gr,
    };
  }

  /** The prefix a campus uses for non-A-Level students while its gr_prefix is null. */
  static legacyPrefix(campus: { id: number; campus_name: string }): string {
    return studentGrPrefixForCampus(campus.campus_name, campus.id, false);
  }

  /**
   * Students of a campus whose G.R. is outside the series configured for them (by class, falling
   * back to the class they graduated from). Students on a legacy series are never listed.
   */
  async mismatches(db: Db, campusId: number): Promise<GrSeriesMismatch[]> {
    const campus = await db.campuses.findUnique({
      where: { id: campusId },
      select: SERIES_CAMPUS_SELECT,
    });
    if (!campus) return [];
    const students = await db.students.findMany({
      where: {
        campus_id: campusId,
        deleted_at: null,
        gr_number: { not: null },
      },
      select: {
        cc: true,
        gr_number: true,
        class_id: true,
        graduated_from_class_id: true,
        classes: { select: { academic_system: true } },
        graduated_from_class: { select: { academic_system: true } },
      },
    });
    const out: GrSeriesMismatch[] = [];
    for (const s of students) {
      const classId = s.class_id ?? s.graduated_from_class_id;
      const system =
        s.classes?.academic_system ?? s.graduated_from_class?.academic_system;
      const series = seriesForCampusRow(campus as any, {
        classId,
        isALevel: checkIsALevel(system, undefined),
      });
      if (series.mode !== 'CONFIGURED') continue;
      if (configuredGrNumber(series.prefix, s.gr_number!) == null) {
        out.push({
          cc: s.cc,
          gr_number: s.gr_number!,
          expected_prefix: series.prefix,
        });
      }
    }
    return out;
  }

  private async assertNoNewMismatches(
    tx: Prisma.TransactionClient,
    campusId: number,
    before: GrSeriesMismatch[],
  ) {
    const had = new Set(before.map((m) => m.cc));
    const fresh = (await this.mismatches(tx, campusId)).filter(
      (m) => !had.has(m.cc),
    );
    if (!fresh.length) return;
    const sample = fresh
      .slice(0, 5)
      .map((m) => `CC ${m.cc} (${m.gr_number} → ${m.expected_prefix}…)`)
      .join(', ');
    throw new BadRequestException(
      `${fresh.length} student${fresh.length === 1 ? '' : 's'} would be left with a G.R. outside the new series, e.g. ${sample}. ` +
        'Renumber those students first (TAFSD-665), then change the series.',
    );
  }

  private async replaceClasses(
    tx: Prisma.TransactionClient,
    subCampusId: number,
    campusId: number,
    classIds: number[],
  ) {
    const ids = [...new Set(classIds)];
    if (ids.length) {
      const offered = await tx.campus_classes.findMany({
        where: { campus_id: campusId, class_id: { in: ids } },
        select: { class_id: true },
      });
      const missing = ids.filter((c) => !offered.some((o) => o.class_id === c));
      if (missing.length) {
        throw new BadRequestException(
          `Class ${missing.join(', ')} is not offered by this campus`,
        );
      }
      const taken = await tx.sub_campus_classes.findMany({
        where: {
          campus_id: campusId,
          class_id: { in: ids },
          sub_campus_id: { not: subCampusId },
        },
        select: { class_id: true, sub_campuses: { select: { name: true } } },
      });
      if (taken.length) {
        const t = taken[0];
        throw new BadRequestException(
          `Class ${t.class_id} already belongs to sub-campus "${t.sub_campuses.name}"`,
        );
      }
    }
    await tx.sub_campus_classes.deleteMany({
      where: { sub_campus_id: subCampusId },
    });
    if (ids.length) {
      await tx.sub_campus_classes.createMany({
        data: ids.map((class_id) => ({
          sub_campus_id: subCampusId,
          campus_id: campusId,
          class_id,
        })),
      });
    }
  }

  private async assertCampus(campusId: number) {
    const c = await this.prisma.campuses.findUnique({
      where: { id: campusId },
      select: { id: true },
    });
    if (!c) throw new NotFoundException(`Campus ${campusId} not found`);
  }

  private rethrowUnique(e: unknown): never {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      throw new BadRequestException(
        'A sub-campus with that code or name already exists',
      );
    }
    throw e;
  }
}
