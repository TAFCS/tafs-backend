import { NotFoundException } from '@nestjs/common';
import {
  SIBLING_DISCOUNT_KEYS,
  buildSiblingDiscount,
  parseSiblingDiscountPct,
  readSiblingDiscountPercentages,
  siblingDiscountTier,
} from './sibling-discount';
import { SiblingDiscountService } from './sibling-discount.service';

// TAFSD-757: sibling discount by child number, shown (never applied) at admission.

const sibling = (cc: number) => ({
  cc,
  full_name: `CHILD ${cc}`,
  class_name: 'Class 3',
  campus_name: 'North',
});

describe('sibling discount rules', () => {
  describe('parseSiblingDiscountPct', () => {
    it('reads blank or missing as not set, which is not the same as 0%', () => {
      expect(parseSiblingDiscountPct(undefined)).toBeNull();
      expect(parseSiblingDiscountPct('')).toBeNull();
      expect(parseSiblingDiscountPct('   ')).toBeNull();
      expect(parseSiblingDiscountPct('0')).toBe(0);
    });

    it('reads a percentage from 0 to 100', () => {
      expect(parseSiblingDiscountPct('15')).toBe(15);
      expect(parseSiblingDiscountPct(' 12.5 ')).toBe(12.5);
      expect(parseSiblingDiscountPct('100')).toBe(100);
    });

    it('treats a bad stored value as not set rather than showing it', () => {
      expect(parseSiblingDiscountPct('-5')).toBeNull();
      expect(parseSiblingDiscountPct('150')).toBeNull();
      expect(parseSiblingDiscountPct('15%')).toBeNull();
      expect(parseSiblingDiscountPct('abc')).toBeNull();
    });
  });

  it('maps each tier from its own app_config key', () => {
    expect(
      readSiblingDiscountPercentages([
        { key: SIBLING_DISCOUNT_KEYS.second, value: '10' },
        { key: SIBLING_DISCOUNT_KEYS.fourthPlus, value: '' },
      ]),
    ).toEqual({ second: 10, third: null, fourthPlus: null });
  });

  it('gives no tier to a first child, and 4th+ to every child from the 4th', () => {
    expect(siblingDiscountTier(1)).toBeNull();
    expect(siblingDiscountTier(2)).toBe('second');
    expect(siblingDiscountTier(3)).toBe('third');
    expect(siblingDiscountTier(4)).toBe('fourthPlus');
    expect(siblingDiscountTier(7)).toBe('fourthPlus');
  });

  describe('buildSiblingDiscount', () => {
    const pct = { second: 10, third: 15, fourthPlus: null };

    it('a family with no enrolled children: 1st child, nothing to show', () => {
      expect(buildSiblingDiscount([], pct)).toEqual({
        child_number: 1,
        siblings: [],
        tier: null,
        percentage_pending: false,
        discount_percentage: null,
      });
    });

    it('two enrolled siblings make this the 3rd child with the 3rd-child %', () => {
      const result = buildSiblingDiscount([sibling(101), sibling(205)], pct);
      expect(result.child_number).toBe(3);
      expect(result.tier).toBe('third');
      expect(result.discount_percentage).toBe(15);
      expect(result.percentage_pending).toBe(false);
    });

    it('flags a tier whose % has not been set yet', () => {
      const result = buildSiblingDiscount([sibling(1), sibling(2), sibling(3)], pct);
      expect(result.child_number).toBe(4);
      expect(result.tier).toBe('fourthPlus');
      expect(result.discount_percentage).toBeNull();
      expect(result.percentage_pending).toBe(true);
    });
  });
});

describe('SiblingDiscountService', () => {
  let prisma: any;
  let auditLogs: { log: jest.Mock };
  let scope: { canSeeStudent: jest.Mock };
  let service: SiblingDiscountService;
  const user = { username: 'admin' } as any;

  beforeEach(() => {
    prisma = {
      app_config: {
        findMany: jest.fn().mockResolvedValue([
          { key: SIBLING_DISCOUNT_KEYS.second, value: '10' },
        ]),
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
      families: { findUnique: jest.fn().mockResolvedValue({ id: 9 }) },
      students: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    prisma.$transaction = jest.fn((fn: (tx: any) => unknown) => fn(prisma));
    auditLogs = { log: jest.fn() };
    scope = { canSeeStudent: jest.fn().mockReturnValue(true) };
    service = new SiblingDiscountService(prisma, auditLogs as any, scope as any);
  });

  describe('forFamily (registration)', () => {
    it('counts only ENROLLED, undeleted children of the family, oldest CC first', async () => {
      prisma.students.findMany.mockResolvedValue([
        { cc: 101, full_name: 'A', classes: { description: 'Class 5' }, campuses: { campus_name: 'North' } },
      ]);

      const result = await service.forFamily(9);

      expect(prisma.students.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { family_id: 9, status: 'ENROLLED', deleted_at: null },
          orderBy: { cc: 'asc' },
        }),
      );
      expect(result.child_number).toBe(2);
      expect(result.discount_percentage).toBe(10);
      expect(result.siblings).toEqual([
        { cc: 101, full_name: 'A', class_name: 'Class 5', campus_name: 'North' },
      ]);
    });

    it('404s an unknown family', async () => {
      prisma.families.findUnique.mockResolvedValue(null);
      await expect(service.forFamily(404)).rejects.toThrow(NotFoundException);
    });
  });

  describe('forStudent (Studentwise Fees)', () => {
    const student = {
      cc: 300,
      family_id: 9,
      campus_id: 1,
      class_id: 4,
      section_id: 7,
      classes: { segment_id: 2 },
    };

    it('counts only siblings admitted before this student (lower CC)', async () => {
      prisma.students.findFirst.mockResolvedValue(student);

      await service.forStudent(300, user);

      expect(prisma.students.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { family_id: 9, cc: { lt: 300 }, status: 'ENROLLED', deleted_at: null },
        }),
      );
    });

    it('checks the student against the caller scope, segment included', async () => {
      prisma.students.findFirst.mockResolvedValue(student);

      await service.forStudent(300, user);

      expect(scope.canSeeStudent).toHaveBeenCalledWith(user, {
        campus_id: 1,
        class_id: 4,
        section_id: 7,
        segment_id: 2,
      });
    });

    it('404s a student outside the caller scope, without reading siblings', async () => {
      prisma.students.findFirst.mockResolvedValue(student);
      scope.canSeeStudent.mockReturnValue(false);

      await expect(service.forStudent(300, user)).rejects.toThrow(NotFoundException);
      expect(prisma.students.findMany).not.toHaveBeenCalled();
    });

    it('a student with no family is a 1st child', async () => {
      prisma.students.findFirst.mockResolvedValue({ ...student, family_id: null });

      const result = await service.forStudent(300, user);

      expect(result.child_number).toBe(1);
      expect(prisma.students.findMany).not.toHaveBeenCalled();
    });
  });

  describe('setPercentages', () => {
    it('saves the tiers given, blank for null, and leaves the rest alone', async () => {
      await service.setPercentages({ second: 12.5, third: null }, 'admin');

      expect(prisma.app_config.upsert).toHaveBeenCalledTimes(2);
      expect(prisma.app_config.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { key: SIBLING_DISCOUNT_KEYS.second },
          update: expect.objectContaining({ value: '12.5', updated_by: 'admin' }),
        }),
      );
      expect(prisma.app_config.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { key: SIBLING_DISCOUNT_KEYS.third },
          update: expect.objectContaining({ value: '' }),
        }),
      );
      expect(auditLogs.log).toHaveBeenCalledTimes(2);
    });

    it('writes nothing for an unchanged value', async () => {
      prisma.app_config.findUnique.mockResolvedValue({ key: SIBLING_DISCOUNT_KEYS.second, value: '10' });

      await service.setPercentages({ second: 10 }, 'admin');

      expect(prisma.app_config.upsert).not.toHaveBeenCalled();
      expect(auditLogs.log).not.toHaveBeenCalled();
    });
  });
});
