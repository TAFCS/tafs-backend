import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ScopeService } from '../../common/scope/scope.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  SIBLING_DISCOUNT_KEYS,
  buildSiblingDiscount,
  readSiblingDiscountPercentages,
  type SiblingDiscountPercentages,
  type SiblingDiscountResult,
  type SiblingDiscountTier,
  type SiblingSummary,
} from './sibling-discount';

/** TAFSD-757: see sibling-discount.ts for the rules. */
@Injectable()
export class SiblingDiscountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    private readonly scope: ScopeService,
  ) {}

  async getPercentages(): Promise<SiblingDiscountPercentages> {
    const configs = await this.prisma.app_config.findMany({
      where: { key: { in: Object.values(SIBLING_DISCOUNT_KEYS) } },
      select: { key: true, value: true },
    });
    return readSiblingDiscountPercentages(configs);
  }

  /**
   * Saves the tiers given. A tier left out is unchanged; null clears it back
   * to "not set yet" (stored blank).
   */
  async setPercentages(
    updates: Partial<Record<SiblingDiscountTier, number | null>>,
    changedBy: string,
  ): Promise<SiblingDiscountPercentages> {
    const tiers = (Object.keys(SIBLING_DISCOUNT_KEYS) as SiblingDiscountTier[]).filter(
      (tier) => updates[tier] !== undefined,
    );

    await this.prisma.$transaction(async (tx) => {
      for (const tier of tiers) {
        const key = SIBLING_DISCOUNT_KEYS[tier];
        const pct = updates[tier];
        const value = pct == null ? '' : String(pct);
        const existing = await tx.app_config.findUnique({ where: { key } });
        if (existing && existing.value === value) continue;

        await tx.app_config.upsert({
          where: { key },
          update: { value, updated_by: changedBy, updated_at: new Date() },
          create: {
            key,
            value,
            description: 'TAFSD-757: sibling discount % of MTF shown at admission; blank = not set yet',
            updated_by: changedBy,
            updated_at: new Date(),
          },
        });

        void this.auditLogs.log({
          entity_type: 'APP_CONFIG',
          entity_id: key,
          action: existing ? 'UPDATED' : 'CREATED',
          field: 'value',
          old_value: existing?.value ?? null,
          new_value: value,
          changed_by: changedBy,
          note: `Sibling discount (${tier}) set to ${value === '' ? 'not set' : `${value}%`}`,
        });
      }
    });

    return this.getPercentages();
  }

  /**
   * Registration, before the new student exists: the family's enrolled
   * children are all admitted before them. Not scoped, like the guardian CNIC
   * lookup that finds the family: siblings count across campuses.
   */
  async forFamily(familyId: number): Promise<SiblingDiscountResult> {
    const family = await this.prisma.families.findUnique({
      where: { id: familyId },
      select: { id: true },
    });
    if (!family) throw new NotFoundException(`Family #${familyId} not found`);

    const siblings = await this.enrolledSiblings({ family_id: familyId });
    return buildSiblingDiscount(siblings, await this.getPercentages());
  }

  /**
   * Studentwise Fees, for a registered student: the family's enrolled
   * children with a lower CC. The student must be in the caller's scope.
   */
  async forStudent(cc: number, user: IJwtStaffPayload): Promise<SiblingDiscountResult> {
    const student = await this.prisma.students.findFirst({
      where: { cc, deleted_at: null },
      select: {
        cc: true,
        family_id: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        classes: { select: { segment_id: true } },
      },
    });
    if (!student || !this.scope.canSeeStudent(user, {
      campus_id: student.campus_id,
      class_id: student.class_id,
      section_id: student.section_id,
      segment_id: student.classes?.segment_id ?? null,
    })) {
      throw new NotFoundException(`Student #${cc} not found`);
    }

    const siblings = student.family_id == null
      ? []
      : await this.enrolledSiblings({ family_id: student.family_id, cc: { lt: cc } });
    return buildSiblingDiscount(siblings, await this.getPercentages());
  }

  private async enrolledSiblings(where: {
    family_id: number;
    cc?: { lt: number };
  }): Promise<SiblingSummary[]> {
    const rows = await this.prisma.students.findMany({
      where: { ...where, status: 'ENROLLED', deleted_at: null },
      select: {
        cc: true,
        full_name: true,
        classes: { select: { description: true } },
        campuses: { select: { campus_name: true } },
      },
      orderBy: { cc: 'asc' },
    });
    return rows.map((r) => ({
      cc: r.cc,
      full_name: r.full_name,
      class_name: r.classes?.description ?? null,
      campus_name: r.campuses?.campus_name ?? null,
    }));
  }
}
