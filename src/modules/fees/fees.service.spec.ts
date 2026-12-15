jest.mock('../vouchers/vouchers.service', () => ({
  VouchersService: class MockVouchersService {},
}));

import { ForbiddenException } from '@nestjs/common';
import { ScopeService } from '../../common/scope/scope.service';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../prisma/prisma.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { FeesService } from './fees.service';

describe('FeesService.getFeeSummaryForParent', () => {
  let service: FeesService;
  let prisma: {
    students: { findFirst: jest.Mock };
    student_fees: { groupBy: jest.Mock };
  };
  let vouchersService: { findByStudentCC: jest.Mock };

  beforeEach(async () => {
    prisma = {
      students: {
        findFirst: jest.fn().mockResolvedValue({
          cc: 12345,
          family_id: 1,
          academic_year: '2025-26',
        }),
      },
      student_fees: {
        groupBy: jest.fn().mockResolvedValue([
          { is_discount: false, status: 'ISSUED', _sum: { amount: 21000, amount_paid: 0 } },
        ]),
      },
    };

    vouchersService = {
      findByStudentCC: jest.fn().mockResolvedValue([
        {
          id: 4983,
          status: 'UNPAID',
          total_balance: '21000.00',
          total_deposited: '0.00',
          surcharge_balance: '1000.00',
          head_balance: '20000.00',
        },
      ]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FeesService,
        { provide: PrismaService, useValue: prisma },
        { provide: VouchersService, useValue: vouchersService },
        { provide: ScopeService, useValue: {} },
      ],
    }).compile();

    service = module.get(FeesService);
  });

  it('includes arrear surcharge in outstanding balance', async () => {
    const result = await service.getFeeSummaryForParent(12345, 1);

    expect(vouchersService.findByStudentCC).toHaveBeenCalledWith(12345, 1);
    expect(result.outstandingBalance).toBe(21000);
    expect(result.totalPaid).toBe(0);
    expect(result.totalCharged).toBe(21000);
  });

  it('excludes PAID and VOID vouchers from outstanding', async () => {
    vouchersService.findByStudentCC.mockResolvedValue([
      {
        id: 1,
        status: 'UNPAID',
        total_balance: '21000.00',
        total_deposited: '0.00',
      },
      {
        id: 2,
        status: 'PAID',
        total_balance: '0.00',
        total_deposited: '21000.00',
      },
      {
        id: 3,
        status: 'VOID',
        total_balance: '5000.00',
        total_deposited: '0.00',
      },
    ]);

    const result = await service.getFeeSummaryForParent(12345, 1);

    expect(result.outstandingBalance).toBe(21000);
  });

  // TAFSD-668 (CC 7165, voucher #14176): a whole-year voucher with a separate
  // advance discount row, paid at the challan amount. Charged nets the
  // discount; paid is heads' amount_paid minus the discount consumed, not
  // vouchers' total_deposited (which a PAID voucher never carries).
  it('nets a discount row out of charged and paid', async () => {
    prisma.student_fees.groupBy.mockResolvedValue([
      { is_discount: false, status: 'PAID', _sum: { amount: '286594.00', amount_paid: '286594.00' } },
      { is_discount: true, status: 'DISCOUNT', _sum: { amount: '39656.00', amount_paid: '39656.00' } },
    ]);
    vouchersService.findByStudentCC.mockResolvedValue([
      { id: 14176, status: 'PAID', total_balance: '0.00' },
    ]);

    const result = await service.getFeeSummaryForParent(12345, 1);

    expect(result.totalCharged).toBe(246938);
    expect(result.totalPaid).toBe(246938);
    expect(result.outstandingBalance).toBe(0);
    expect(prisma.student_fees.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ student_id: 12345, is_arrear_surcharge: false, academic_year: '2025-26' }),
      }),
    );
  });

  it('counts only the paid part of a WAIVED head as charged', async () => {
    prisma.student_fees.groupBy.mockResolvedValue([
      { is_discount: false, status: 'ISSUED', _sum: { amount: 20000, amount_paid: 0 } },
      { is_discount: false, status: 'WAIVED', _sum: { amount: 15000, amount_paid: 5000 } },
    ]);

    const result = await service.getFeeSummaryForParent(12345, 1);

    expect(result.totalCharged).toBe(25000);
    expect(result.totalPaid).toBe(5000);
  });

  // TAFSD-756: the Fees tab shows owed / paid / left for the year, and left is
  // always charged - paid, whatever is or isn't on a challan yet.
  describe('totalLeft (TAFSD-756)', () => {
    it('is charged minus paid, counting months not billed yet', async () => {
      prisma.student_fees.groupBy.mockResolvedValue([
        { is_discount: false, status: 'PAID', _sum: { amount: '40000.00', amount_paid: '40000.00' } },
        { is_discount: false, status: 'PARTIALLY_PAID', _sum: { amount: '20000.00', amount_paid: '5000.00' } },
        { is_discount: false, status: 'NOT_ISSUED', _sum: { amount: '160000.00', amount_paid: '0.00' } },
      ]);

      const result = await service.getFeeSummaryForParent(12345, 1);

      expect(result.totalCharged).toBe(220000);
      expect(result.totalPaid).toBe(45000);
      expect(result.totalLeft).toBe(175000);
    });

    it('nets a discount out, so a paid discounted year leaves nothing', async () => {
      prisma.student_fees.groupBy.mockResolvedValue([
        { is_discount: false, status: 'PAID', _sum: { amount: '286594.00', amount_paid: '286594.00' } },
        { is_discount: true, status: 'DISCOUNT', _sum: { amount: '39656.00', amount_paid: '39656.00' } },
      ]);

      const result = await service.getFeeSummaryForParent(12345, 1);

      expect(result.totalLeft).toBe(0);
    });

    it('leaves an unused discount off what is still owed', async () => {
      prisma.student_fees.groupBy.mockResolvedValue([
        { is_discount: false, status: 'ISSUED', _sum: { amount: '100000.00', amount_paid: '0.00' } },
        { is_discount: true, status: 'DISCOUNT', _sum: { amount: '20000.00', amount_paid: '0.00' } },
      ]);

      const result = await service.getFeeSummaryForParent(12345, 1);

      expect(result.totalCharged).toBe(80000);
      expect(result.totalPaid).toBe(0);
      expect(result.totalLeft).toBe(80000);
    });

    it('does not count the written-off part of a WAIVED head as left', async () => {
      prisma.student_fees.groupBy.mockResolvedValue([
        { is_discount: false, status: 'ISSUED', _sum: { amount: 20000, amount_paid: 0 } },
        { is_discount: false, status: 'WAIVED', _sum: { amount: 15000, amount_paid: 5000 } },
      ]);

      const result = await service.getFeeSummaryForParent(12345, 1);

      expect(result.totalLeft).toBe(20000);
    });
  });

  it('does not count a WAIVED voucher as unpaid or overdue (TAFSD-739)', async () => {
    vouchersService.findByStudentCC.mockResolvedValue([
      // A fully waived voucher: settled, nothing owed.
      { id: 5001, status: 'WAIVED', total_balance: '18000.00' },
      { id: 5002, status: 'PAID', total_balance: '0.00' },
    ]);

    const result = await service.getFeeSummaryForParent(12345, 1);

    expect(result.outstandingBalance).toBe(0);
    expect(result.hasOverdue).toBe(false);
    expect(result.overdueCount).toBe(0);
  });

  it('still counts an open voucher next to a waived one', async () => {
    vouchersService.findByStudentCC.mockResolvedValue([
      { id: 5001, status: 'WAIVED', total_balance: '18000.00' },
      { id: 5003, status: 'UNPAID', total_balance: '21000.00' },
    ]);

    const result = await service.getFeeSummaryForParent(12345, 1);

    expect(result.outstandingBalance).toBe(21000);
    expect(result.overdueCount).toBe(1);
  });

  it('throws when student not linked to family', async () => {
    prisma.students.findFirst.mockResolvedValue(null);

    await expect(service.getFeeSummaryForParent(12345, 99)).rejects.toThrow(
      ForbiddenException,
    );
  });
});
