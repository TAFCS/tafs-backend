import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { EC_ALLOW_PAYMENT_AFTER_EXPIRY } from '../ec.constants';
import { dateKey } from '../ec-dates.util';
import { allocateAuto, remainingOf, validateManual } from '../ec-money.util';
import { lockEcVoucher, recomputeVoucherInTx } from '../ec-recompute';

export interface EcDepositBooking {
    voucherId: number;
    /** Whole rupees, at most the voucher's balance. */
    amount: number;
    /** The day it was paid (bank stamp / UBL transaction day, PKT). */
    depositDate: Date;
    allocation: 'AUTO' | 'MANUAL';
    lines?: { line_id: number; amount: number }[];
    paymentMethod: string;
    reference?: string | null;
    bankName?: string | null;
    remarks?: string | null;
    recordedBy: string;
    recordedByName: string;
}

export interface EcDepositBooked {
    depositId: number;
    voucherNumber: string;
    studentId: number;
    split: Map<number, number>;
}

/**
 * TAFSD-605 rule 7, in the one place every EC payment goes through (the desk's
 * Receive Deposit and, TAFSD-697, UBL): lock the voucher, check it can take
 * money on that day, split the amount across its lines, write the deposit and
 * recompute. Run inside the caller's transaction.
 */
export async function bookEcDepositInTx(tx: Prisma.TransactionClient, b: EcDepositBooking): Promise<EcDepositBooked> {
    await lockEcVoucher(tx, b.voucherId);
    const v = await tx.ec_vouchers.findUniqueOrThrow({
        where: { id: b.voucherId },
        select: {
            id: true,
            voucher_number: true,
            student_id: true,
            status: true,
            issue_date: true,
            expiry_date: true,
            reissued_to: { select: { voucher_number: true } },
            ec_voucher_lines: {
                select: { id: true, charge_id: true, amount: true, amount_paid: true, waived_amount: true, ec_student_charges: { select: { current_voucher_id: true } } },
                orderBy: { sort_order: 'asc' },
            },
        },
    });
    const voucherNumber = v.voucher_number ?? String(v.id);
    if (v.status === 'PAID') throw new ConflictException(`${voucherNumber} is already paid`);
    if (v.status === 'WAIVED') throw new ConflictException(`${voucherNumber} is waived; nothing can be paid on it`);
    if (v.reissued_to) throw new ConflictException(`${voucherNumber} was reissued as ${v.reissued_to.voucher_number}; record the payment there`);
    if (b.depositDate < v.issue_date) throw new BadRequestException(`The paid-on date is before ${voucherNumber} was issued (${dateKey(v.issue_date)})`);
    if (!EC_ALLOW_PAYMENT_AFTER_EXPIRY && b.depositDate > v.expiry_date) {
        throw new ConflictException(
            `${voucherNumber} was valid till ${dateKey(v.expiry_date)}; a payment made on ${dateKey(b.depositDate)} can't be taken on it. Reissue the voucher.`,
        );
    }
    if (v.ec_voucher_lines.some((l) => l.ec_student_charges.current_voucher_id !== v.id)) {
        throw new ConflictException(`${voucherNumber} no longer bills all of its charges; reload and try again`);
    }

    const lines = v.ec_voucher_lines.map((l) => ({
        id: l.id,
        charge_id: l.charge_id,
        remaining: remainingOf({ amount: Number(l.amount), amount_paid: Number(l.amount_paid), waived_amount: Number(l.waived_amount) }),
    }));
    const split = b.allocation === 'MANUAL' ? validateManual(lines, b.lines ?? [], b.amount) : allocateAuto(lines, b.amount);
    const chargeOf = new Map(lines.map((l) => [l.id, l.charge_id]));

    const deposit = await tx.ec_deposits.create({
        data: {
            voucher_id: v.id,
            student_id: v.student_id,
            amount: b.amount,
            deposit_date: b.depositDate,
            payment_method: b.paymentMethod,
            reference_number: b.reference?.trim() || null,
            bank_name: b.bankName?.trim() || null,
            remarks: b.remarks?.trim() || null,
            recorded_by: b.recordedBy,
            recorded_by_name: b.recordedByName,
        },
        select: { id: true },
    });
    await tx.ec_deposit_allocations.createMany({
        data: [...split.entries()].map(([lineId, amount]) => ({ deposit_id: deposit.id, line_id: lineId, charge_id: chargeOf.get(lineId)!, amount })),
    });
    await recomputeVoucherInTx(tx, v.id);
    return { depositId: deposit.id, voucherNumber, studentId: v.student_id, split };
}
