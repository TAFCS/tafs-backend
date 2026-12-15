import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { ScopeService } from '../../common/scope/scope.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { SubmitStudentFeesDto } from './dto/submit-student-fees.dto';
import { parentFeeTotals } from './parent-fee-summary';

@Injectable()
export class FeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly vouchersService: VouchersService,
    private readonly scope: ScopeService,
  ) {}

  /**
   * Upsert student fee rows — one per (fee_type × month).
   * Uses PostgreSQL ON CONFLICT DO UPDATE so the operation is idempotent:
   * re-submitting the same student+fee_type+month updates the amount in place.
   */
  async submitStudentFees(dto: SubmitStudentFeesDto, user: IJwtStaffPayload) {
    // Resolve cc_number → internal student id. Out of scope reads as missing.
    const student = await this.prisma.students.findFirst({
      where: { cc: dto.cc, deleted_at: null, ...this.scope.whereForStudents(user) },
      select: { cc: true },
    });
    if (!student) {
      throw new NotFoundException(`Student with CC ${dto.cc} not found`);
    }
    const studentId = student.cc;

    // Bulk upsert inside a single transaction
    await this.prisma.$transaction(
      dto.items.map((item) => {
        const amount = new Prisma.Decimal(item.amount);
        return this.prisma.$executeRaw`
          INSERT INTO public.student_fees (student_id, fee_type_id, amount_before_discount, month, academic_year, status, target_month)
          VALUES (
            ${studentId}::int,
            ${item.fee_type_id}::int,
            ${amount},
            ${item.month}::int,
            ${item.academic_year},
            'NOT_ISSUED'::fee_status_enum,
            ${item.month}::int
          )
          ON CONFLICT (student_id, fee_type_id, month, academic_year)
          DO UPDATE SET
            amount_before_discount = EXCLUDED.amount_before_discount
        `;
      }),
    );

    return { upserted: dto.items.length };
  }

  async getFeeSummaryForParent(studentCc: number, familyId: number) {
    // 1. Ownership check
    const student = await this.prisma.students.findFirst({
      where: { cc: studentCc, family_id: familyId, deleted_at: null },
    });
    if (!student) {
      throw new ForbiddenException(
        `Student #${studentCc} not linked to your family`,
      );
    }

    const academicYear = student.academic_year;

    // 2. Charged and paid this academic year, net of discount rows
    // (TAFSD-668, parent-fee-summary.ts). Legacy arrear-surcharge rows stay
    // out, as on the Fee Heads report.
    const groups = await this.prisma.student_fees.groupBy({
      by: ['is_discount', 'status'],
      where: {
        student_id: studentCc,
        is_arrear_surcharge: false,
        ...(academicYear ? { academic_year: academicYear } : {}),
      },
      _sum: { amount: true, amount_paid: true },
    });
    const { totalCharged, totalPaid, totalLeft } = parentFeeTotals(groups);

    // 3. Normalized vouchers (includes arrear surcharge in total_balance)
    const vouchers = await this.vouchersService.findByStudentCC(
      studentCc,
      familyId,
    );

    // Settled vouchers owe nothing. A WAIVED one used to count here, so a
    // waived voucher kept the parent app's dashboard on UNPAID (TAFSD-739).
    const SETTLED = new Set(['PAID', 'VOID', 'WAIVED']);
    const unpaidVouchers = vouchers.filter((v) => !SETTLED.has(v.status as string));
    const outstandingBalance = unpaidVouchers.reduce(
      (sum, v) => sum + Number((v as any).total_balance ?? 0),
      0,
    );

    return {
      academicYear,
      totalCharged,
      totalPaid,
      // TAFSD-756: the Fees tab's "left" for the year, charged - paid.
      totalLeft,
      outstandingBalance,
      hasOverdue: outstandingBalance > 0,
      overdueCount: unpaidVouchers.length,
    };
  }
}
