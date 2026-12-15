import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PayrollAdjustmentKind, PayrollAdjustmentPaidVia, PayrollAdjustmentStatus, Prisma, payroll_adjustments } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { auditActorLabel } from '../../../common/utils/audit-actor.util';
import { isSuperAdmin } from '../../../common/auth/super-admin';
import type { IJwtStaffPayload } from '../../auth/interfaces/jwt-payload.interface';
import { pktDateKey } from '../../../common/utils/pkt-time.util';
import { actionsCover } from '../../access/tiles.manifest';
import { CreatePayrollAdjustmentDto, PaidOutsideDto, UpdatePayrollAdjustmentDto } from './dto/payroll-adjustment.dto';
import { LineCorrectionBasis } from './line-correction.util';

type Tx = Prisma.TransactionClient;
type Client = Tx | PrismaService;
export type AdjustmentRunRef = { id: number; period_start: Date; period_end: Date; is_test: boolean };

const ZERO = new Prisma.Decimal(0);

export const ADJUSTMENT_KIND_LABEL: Record<PayrollAdjustmentKind, string> = {
  NPD_RETURN: 'NPD returned',
  OVERTIME: 'Overtime',
  DEDUCTION_CORRECTION: 'Deduction correction',
  OTHER: 'Adjustment',
};

/** Start (the 26th) of the 26th-25th cycle that contains `date`. */
export function cycleStartOf(date: Date): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  return date.getUTCDate() >= 26 ? new Date(Date.UTC(y, m, 26)) : new Date(Date.UTC(y, m - 1, 26));
}

/** Start of the cycle after the one a run ends in: "next payroll". */
export function nextCycleStart(periodEnd: Date): Date {
  const start = cycleStartOf(periodEnd);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 26));
}

/** "Dec 2026" for the cycle 26 Nov - 25 Dec 2026: named by the month it ends in, like payroll periods. */
export function cycleMonthLabel(cycleStart: Date): string {
  const end = new Date(Date.UTC(cycleStart.getUTCFullYear(), cycleStart.getUTCMonth() + 1, 25));
  return end.toLocaleString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function sameDay(a: Date, b: Date): boolean {
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

export const PAID_VIA_LABEL: Record<PayrollAdjustmentPaidVia, string> = {
  IBFT: 'IBFT',
  CASH: 'cash',
  CHEQUE: 'cheque',
};

/** "by IBFT on 2026-12-05, ref 4471" */
export function paidOutsideText(a: { paid_via: PayrollAdjustmentPaidVia | null; paid_at: Date | null; paid_reference: string | null }): string {
  if (!a.paid_via) return '';
  const on = a.paid_at ? ` on ${pktDateKey(a.paid_at)}` : '';
  return `by ${PAID_VIA_LABEL[a.paid_via]}${on}${a.paid_reference ? `, ref ${a.paid_reference}` : ''}`;
}

/**
 * TAFSD-742: recording money as already paid is paying it, so it needs the
 * same grant as Mark paid (hr.payroll#disburse), whichever action records it.
 */
export function assertMayRecordPaid(user: IJwtStaffPayload): void {
  if (isSuperAdmin(user)) return;
  if (!actionsCover(new Set(user.actions ?? []), 'hr.payroll#disburse')) {
    throw new ForbiddenException('Recording a payment needs the payroll "Mark paid" (disburse) permission.');
  }
}

/** The date it was sent, stored at midday Pakistan time so it reads the same day everywhere. */
function paidOutsideData(p: PaidOutsideDto) {
  const at = new Date(`${p.paid_on}T12:00:00+05:00`);
  if (Number.isNaN(at.getTime()) || pktDateKey(at) !== p.paid_on) {
    throw new BadRequestException(`${p.paid_on} is not a real date.`);
  }
  if (p.paid_on > pktDateKey()) throw new BadRequestException('The date it was sent cannot be in the future.');
  return { paid_at: at, paid_via: p.paid_via, paid_reference: p.reference?.trim() || null };
}

function signed(amount: Prisma.Decimal | number): string {
  const d = new Prisma.Decimal(amount);
  return `${d.isNegative() ? '-' : '+'}${d.abs().toFixed(2)}`;
}

/**
 * TAFSD-726: payroll adjustments, a difference paid to (+) or recovered from
 * (-) an employee on top of a payroll line's salary, in the same payroll or
 * carried to the next. Salary (net_pay) is never changed by one; the amount
 * still to pay on a line is net_pay plus its unpaid APPLIED adjustments.
 *
 * Adjustments are keyed to (run, employee), like payroll_flags, because a
 * draft regenerate replaces line ids. A PENDING one binds to its cycle's run
 * when that employee's line is computed (bindPendingToLine, called from the
 * payroll deduction pass every line goes through).
 *
 * Run access (campus scope) is checked by PayrollService before it calls in.
 */
@Injectable()
export class PayrollAdjustmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  /** Non-cancelled adjustments paid in this run. */
  forRun(runId: number, client: Client = this.prisma): Promise<payroll_adjustments[]> {
    return client.payroll_adjustments.findMany({
      where: { payroll_run_id: runId, status: { not: PayrollAdjustmentStatus.CANCELLED } },
      orderBy: { id: 'asc' },
    });
  }

  /** Entered on this run but carried to a later payroll (still waiting, or bound there and not yet paid). */
  carriedFromRun(runId: number, client: Client = this.prisma): Promise<payroll_adjustments[]> {
    return client.payroll_adjustments.findMany({
      where: {
        created_on_run_id: runId,
        status: { in: [PayrollAdjustmentStatus.PENDING, PayrollAdjustmentStatus.APPLIED] },
        OR: [{ payroll_run_id: null }, { payroll_run_id: { not: runId } }],
      },
      orderBy: { id: 'asc' },
    });
  }

  /** Waiting for a payroll that hasn't been generated yet. */
  pendingForEmployee(employeeId: number): Promise<payroll_adjustments[]> {
    return this.prisma.payroll_adjustments.findMany({
      where: { employee_id: employeeId, status: PayrollAdjustmentStatus.PENDING },
      orderBy: [{ apply_period_start: 'asc' }, { id: 'asc' }],
    });
  }

  /** What an unpaid line can still give up to recoveries: net pay plus its other unpaid adjustments. */
  private async roomOnLine(runId: number, employeeId: number, netPay: Prisma.Decimal, client: Client, excludeId?: number) {
    const agg = await client.payroll_adjustments.aggregate({
      where: {
        payroll_run_id: runId,
        employee_id: employeeId,
        status: PayrollAdjustmentStatus.APPLIED,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      _sum: { amount: true },
    });
    return new Prisma.Decimal(netPay).plus(agg._sum.amount ?? ZERO);
  }

  private async lineOf(runId: number, employeeId: number, client: Client) {
    return client.payroll_run_lines.findUnique({
      where: { payroll_run_id_employee_id: { payroll_run_id: runId, employee_id: employeeId } },
      select: {
        net_pay: true,
        disbursed_at: true,
        finalized_at: true,
        employee_profiles: { select: { full_name: true, employee_code: true } },
      },
    });
  }

  private employeeLabel(employeeId: number, p?: { full_name: string | null; employee_code: string | null } | null): string {
    if (!p) return `Employee #${employeeId}`;
    if (p.full_name) return `${p.full_name}${p.employee_code ? ` (${p.employee_code})` : ''}`;
    return p.employee_code ?? `Employee #${employeeId}`;
  }

  private log(runId: number, employeeId: number, action: string, actor: string, note: string) {
    void this.auditLogs.log({
      entity_type: 'PAYROLL_RUN',
      entity_id: String(runId),
      action,
      field: 'employee_id',
      new_value: String(employeeId),
      changed_by: actor,
      note,
    });
  }

  private async findOnRun(run: AdjustmentRunRef, employeeId: number, id: number) {
    const adj = await this.prisma.payroll_adjustments.findUnique({ where: { id } });
    if (!adj || adj.employee_id !== employeeId || (adj.payroll_run_id !== run.id && adj.created_on_run_id !== run.id)) {
      throw new NotFoundException(`Adjustment ${id} not found on this payroll line`);
    }
    return adj;
  }

  /**
   * `opts.tx` runs it inside the caller's transaction (an NPD return is
   * created together with its deposit RETURN, `opts.depositTransactionId`).
   */
  async create(
    run: AdjustmentRunRef,
    employeeId: number,
    dto: CreatePayrollAdjustmentDto,
    user: IJwtStaffPayload,
    opts: { tx?: Tx; depositTransactionId?: number; correction?: LineCorrectionBasis } = {},
  ) {
    if (run.is_test) throw new BadRequestException('Adjustments are not available on test runs.');
    // TAFSD-742: NPD only goes back through Change NPD, which lowers the deposit too.
    if (dto.kind === PayrollAdjustmentKind.NPD_RETURN && opts.depositTransactionId === undefined) {
      throw new BadRequestException('To give NPD back, use Change NPD so the security deposit goes down as well.');
    }
    const line = await this.lineOf(run.id, employeeId, opts.tx ?? this.prisma);
    if (!line) throw new NotFoundException(`Payroll line for employee ${employeeId} not found on run ${run.id}`);
    const amount = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);
    const reason = dto.reason.trim();
    const label = this.employeeLabel(employeeId, line.employee_profiles);
    const outside = dto.paid_outside ? paidOutsideData(dto.paid_outside) : null;
    if (outside) {
      assertMayRecordPaid(user);
      if (dto.apply_in !== 'THIS_RUN') {
        throw new BadRequestException('Money already paid outside payroll is recorded in this payroll, not the next one.');
      }
      // A draft line can still be excluded or its run deleted; real money shouldn't hang off it.
      if (!line.finalized_at) {
        throw new BadRequestException("Finalize this employee's line first, then record what was paid outside payroll.");
      }
    }

    const body = async (tx: Tx) => {
      const base = {
        employee_id: employeeId,
        created_on_run_id: run.id,
        amount,
        kind: dto.kind,
        reason,
        deposit_transaction_id: opts.depositTransactionId ?? null,
        // TAFSD-745: what a recalculated correction was worked out from.
        correction: opts.correction ? (opts.correction as unknown as Prisma.InputJsonValue) : undefined,
        created_by: user.sub,
      };
      if (outside) {
        return tx.payroll_adjustments.create({
          data: {
            ...base,
            payroll_run_id: run.id,
            apply_period_start: run.period_start,
            status: PayrollAdjustmentStatus.PAID,
            paid_by: user.sub,
            paid_with_line: false,
            ...outside,
          },
        });
      }
      if (dto.apply_in === 'THIS_RUN') {
        if (amount.isNegative() && !line.disbursed_at) {
          const room = await this.roomOnLine(run.id, employeeId, line.net_pay, tx);
          if (amount.abs().gt(room)) {
            throw new BadRequestException(
              `This line has ${Prisma.Decimal.max(ZERO, room).toFixed(2)} left to pay, so it can recover at most that. Recover the rest in the next payroll.`,
            );
          }
        }
        return tx.payroll_adjustments.create({
          data: { ...base, payroll_run_id: run.id, apply_period_start: run.period_start, status: PayrollAdjustmentStatus.APPLIED },
        });
      }
      const target = nextCycleStart(run.period_end);
      const row = await tx.payroll_adjustments.create({
        data: { ...base, payroll_run_id: null, apply_period_start: target, status: PayrollAdjustmentStatus.PENDING },
      });
      // Next month's run may already exist with this employee on it.
      const nextLine = await tx.payroll_run_lines.findFirst({
        where: { employee_id: employeeId, payroll_runs: { period_start: target, is_test: false } },
        select: { payroll_run_id: true },
      });
      if (nextLine) await this.bindPendingToLine(nextLine.payroll_run_id, employeeId, tx, auditActorLabel(user));
      return tx.payroll_adjustments.findUniqueOrThrow({ where: { id: row.id } });
    };
    const created = opts.tx ? await body(opts.tx) : await this.prisma.$transaction(body);

    this.log(
      run.id,
      employeeId,
      'ADJUSTMENT_ADDED',
      auditActorLabel(user),
      `${ADJUSTMENT_KIND_LABEL[dto.kind]} ${signed(amount)} for ${label}, ${
        outside
          ? `already ${amount.isNegative() ? 'recovered' : 'paid'} outside payroll ${paidOutsideText(created)}`
          : dto.apply_in === 'THIS_RUN'
            ? 'in this payroll'
            : `carried to the ${cycleMonthLabel(created.apply_period_start)} payroll`
      }. Reason: ${reason}`,
    );
    return created;
  }

  async update(run: AdjustmentRunRef, employeeId: number, id: number, dto: UpdatePayrollAdjustmentDto, user: IJwtStaffPayload) {
    const adj = await this.findOnRun(run, employeeId, id);
    if (adj.status === PayrollAdjustmentStatus.PAID || adj.status === PayrollAdjustmentStatus.CANCELLED) {
      throw new BadRequestException(`This adjustment is ${adj.status.toLowerCase()} and can no longer be changed.`);
    }
    const amount = dto.amount !== undefined ? new Prisma.Decimal(dto.amount).toDecimalPlaces(2) : new Prisma.Decimal(adj.amount);
    if (adj.deposit_transaction_id && !amount.equals(adj.amount)) {
      throw new BadRequestException('This adjustment pays back NPD. Change the amount from Change NPD, or cancel it.');
    }
    if (adj.status === PayrollAdjustmentStatus.APPLIED && adj.payroll_run_id && amount.isNegative()) {
      const line = await this.lineOf(adj.payroll_run_id, employeeId, this.prisma);
      if (line && !line.disbursed_at) {
        const room = await this.roomOnLine(adj.payroll_run_id, employeeId, line.net_pay, this.prisma, adj.id);
        if (amount.abs().gt(room)) {
          throw new BadRequestException(`This line has ${Prisma.Decimal.max(ZERO, room).toFixed(2)} left to pay, so it can recover at most that.`);
        }
      }
    }
    const kind = dto.kind ?? adj.kind;
    // TAFSD-745: a correction's amount is worked out from attendance, not typed.
    if (adj.correction != null && (!amount.equals(adj.amount) || kind !== adj.kind)) {
      throw new BadRequestException(
        'This correction was worked out from attendance. To change it, cancel it and recalculate the line again.',
      );
    }
    if (kind !== adj.kind && (kind === PayrollAdjustmentKind.NPD_RETURN || adj.deposit_transaction_id)) {
      throw new BadRequestException('An NPD return is made and changed through Change NPD, so the security deposit stays in step.');
    }
    const reason = dto.reason?.trim() || adj.reason;
    const updated = await this.prisma.payroll_adjustments.update({ where: { id }, data: { amount, kind, reason } });

    const changes = [
      !amount.equals(adj.amount) ? `amount ${signed(adj.amount)} → ${signed(amount)}` : null,
      kind !== adj.kind ? `type ${ADJUSTMENT_KIND_LABEL[adj.kind]} → ${ADJUSTMENT_KIND_LABEL[kind]}` : null,
      reason !== adj.reason ? `reason "${adj.reason}" → "${reason}"` : null,
    ].filter(Boolean);
    this.log(
      adj.payroll_run_id ?? run.id,
      employeeId,
      'ADJUSTMENT_EDITED',
      auditActorLabel(user),
      `Adjustment #${id} changed: ${changes.length ? changes.join('; ') : 'nothing'}. Why: ${dto.edit_reason.trim()}`,
    );
    return updated;
  }

  /** Cancel an unpaid adjustment. Returns it, so the caller can undo anything linked (an NPD return). */
  async cancel(run: AdjustmentRunRef, employeeId: number, id: number, reason: string, user: IJwtStaffPayload, tx?: Tx) {
    const adj = await this.findOnRun(run, employeeId, id);
    if (adj.status === PayrollAdjustmentStatus.PAID) {
      throw new BadRequestException('This adjustment was already paid. A super admin can undo the payment first.');
    }
    if (adj.status === PayrollAdjustmentStatus.CANCELLED) return adj;
    const client = tx ?? this.prisma;
    // TAFSD-745: each correction is measured from the one before it, so only the latest can go.
    if (adj.correction != null) {
      const later = await client.payroll_adjustments.findFirst({
        where: {
          ...this.correctionsWhere(adj.created_on_run_id ?? run.id, employeeId),
          id: { gt: adj.id },
        },
        select: { id: true },
      });
      if (later) {
        throw new BadRequestException(
          `A later correction (#${later.id}) was worked out from this one. Cancel that one first.`,
        );
      }
    }
    const cancelled = await client.payroll_adjustments.update({
      where: { id },
      data: {
        status: PayrollAdjustmentStatus.CANCELLED,
        cancelled_by: user.sub,
        cancelled_at: new Date(),
        cancel_reason: reason.trim(),
      },
    });
    this.log(
      adj.payroll_run_id ?? run.id,
      employeeId,
      'ADJUSTMENT_CANCELLED',
      auditActorLabel(user),
      `${ADJUSTMENT_KIND_LABEL[adj.kind]} ${signed(adj.amount)} cancelled. Reason: ${reason.trim()}`,
    );
    return cancelled;
  }

  /** Mark one adjustment paid (or recovered) on its own: for a line whose salary was already paid. */
  async markPaid(run: AdjustmentRunRef, employeeId: number, id: number, user: IJwtStaffPayload, paidOutside?: PaidOutsideDto) {
    const adj = await this.findOnRun(run, employeeId, id);
    if (adj.status !== PayrollAdjustmentStatus.APPLIED || adj.payroll_run_id !== run.id) {
      throw new BadRequestException('Only an adjustment that is due in this payroll can be marked paid.');
    }
    const outside = paidOutside ? paidOutsideData(paidOutside) : null;
    const line = await this.lineOf(run.id, employeeId, this.prisma);
    // TAFSD-742: money sent outside payroll can be recorded before the salary is paid, once the line is final.
    if (outside) {
      if (!line?.finalized_at) {
        throw new BadRequestException("Finalize this employee's line first, then record what was paid outside payroll.");
      }
    } else if (!line?.disbursed_at) {
      throw new BadRequestException("This adjustment is paid together with the salary. Settle the employee's payment instead.");
    }
    const paid = await this.prisma.payroll_adjustments.update({
      where: { id },
      data: {
        status: PayrollAdjustmentStatus.PAID,
        paid_at: new Date(),
        paid_by: user.sub,
        paid_with_line: false,
        ...(outside ?? {}),
      },
    });
    const verb = new Prisma.Decimal(adj.amount).isNegative() ? 'recovered' : 'paid';
    this.log(
      run.id,
      employeeId,
      'ADJUSTMENT_PAID',
      auditActorLabel(user),
      `${ADJUSTMENT_KIND_LABEL[adj.kind]} ${signed(adj.amount)} ${
        outside ? `${verb} outside payroll ${paidOutsideText(paid)}` : `${verb} separately from the salary`
      }.`,
    );
    return paid;
  }

  /** Super admin: take back "paid" on an adjustment paid on its own. One paid with the salary goes with Undo payment. */
  async undoPaid(run: AdjustmentRunRef, employeeId: number, id: number, reason: string, user: IJwtStaffPayload) {
    if (!isSuperAdmin(user)) throw new ForbiddenException('Only a super admin can undo a paid adjustment.');
    const adj = await this.findOnRun(run, employeeId, id);
    if (adj.status !== PayrollAdjustmentStatus.PAID) throw new BadRequestException('This adjustment is not marked paid.');
    if (adj.paid_with_line) {
      throw new BadRequestException("This adjustment was paid with the salary. Undo the employee's payment instead.");
    }
    const undone = await this.prisma.payroll_adjustments.update({
      where: { id },
      data: { status: PayrollAdjustmentStatus.APPLIED, paid_at: null, paid_by: null, paid_via: null, paid_reference: null },
    });
    this.log(
      run.id,
      employeeId,
      'ADJUSTMENT_UNPAID',
      auditActorLabel(user),
      `${ADJUSTMENT_KIND_LABEL[adj.kind]} ${signed(adj.amount)} back to "to pay" (was paid ${adj.paid_at?.toISOString().slice(0, 10)}). Reason: ${reason.trim()}`,
    );
    return undone;
  }

  // ── Hooks called from PayrollService ──

  /**
   * Binds this employee's PENDING adjustments for the run's cycle to the run.
   * A recovery bigger than what the unpaid line can give is capped there and
   * the rest is carried to the following cycle.
   */
  async bindPendingToLine(runId: number, employeeId: number, tx: Client, actor = 'system'): Promise<void> {
    const pending = await tx.payroll_adjustments.findMany({
      where: { employee_id: employeeId, status: PayrollAdjustmentStatus.PENDING },
      orderBy: { id: 'asc' },
    });
    if (pending.length === 0) return;
    const run = await tx.payroll_runs.findUnique({
      where: { id: runId },
      select: { id: true, period_start: true, period_end: true, is_test: true },
    });
    if (!run || run.is_test) return;
    const due = pending.filter((p) => sameDay(p.apply_period_start, run.period_start));
    if (due.length === 0) return;
    const line = await this.lineOf(run.id, employeeId, tx);
    if (!line) return;

    let room = line.disbursed_at ? null : await this.roomOnLine(run.id, employeeId, line.net_pay, tx);
    const following = nextCycleStart(run.period_end);
    for (const adj of due) {
      const amount = new Prisma.Decimal(adj.amount);
      if (room !== null && amount.isNegative() && amount.abs().gt(room)) {
        const fits = Prisma.Decimal.max(ZERO, room);
        if (fits.gt(0)) {
          const rest = amount.abs().minus(fits);
          await tx.payroll_adjustments.update({
            where: { id: adj.id },
            data: { amount: fits.neg(), payroll_run_id: run.id, status: PayrollAdjustmentStatus.APPLIED },
          });
          await tx.payroll_adjustments.create({
            data: {
              employee_id: employeeId,
              created_on_run_id: adj.created_on_run_id,
              payroll_run_id: null,
              apply_period_start: following,
              amount: rest.neg(),
              kind: adj.kind,
              reason: adj.reason,
              status: PayrollAdjustmentStatus.PENDING,
              carried_from_id: adj.id,
              created_by: adj.created_by,
            },
          });
          room = room.minus(fits);
          this.log(
            run.id,
            employeeId,
            'ADJUSTMENT_APPLIED',
            actor,
            `${ADJUSTMENT_KIND_LABEL[adj.kind]} -${amount.abs().toFixed(2)} is more than this month's pay: -${fits.toFixed(2)} recovered here, -${rest.toFixed(2)} carried to ${cycleMonthLabel(following)}.`,
          );
        } else {
          await tx.payroll_adjustments.update({ where: { id: adj.id }, data: { apply_period_start: following } });
          this.log(
            run.id,
            employeeId,
            'ADJUSTMENT_APPLIED',
            actor,
            `${ADJUSTMENT_KIND_LABEL[adj.kind]} ${signed(amount)}: nothing left to recover from this month's pay, carried to ${cycleMonthLabel(following)}.`,
          );
        }
        continue;
      }
      await tx.payroll_adjustments.update({
        where: { id: adj.id },
        data: { payroll_run_id: run.id, status: PayrollAdjustmentStatus.APPLIED },
      });
      if (room !== null) room = room.plus(amount);
      this.log(run.id, employeeId, 'ADJUSTMENT_APPLIED', actor, `${ADJUSTMENT_KIND_LABEL[adj.kind]} ${signed(amount)} carried in. Reason: ${adj.reason}`);
    }
  }

  /** TAFSD-742: paid adjustments on a line (or a whole run): it can't be excluded or deleted while there are any. */
  // ── TAFSD-745: recalculated corrections of a finalized line ──

  private correctionsWhere(runId: number, employeeId: number): Prisma.payroll_adjustmentsWhereInput {
    return {
      created_on_run_id: runId,
      employee_id: employeeId,
      correction: { not: Prisma.DbNull },
      status: { not: PayrollAdjustmentStatus.CANCELLED },
    };
  }

  /** The latest live correction of this line: the next one is measured from it. */
  latestCorrection(runId: number, employeeId: number, client: Client = this.prisma) {
    return client.payroll_adjustments.findFirst({
      where: this.correctionsWhere(runId, employeeId),
      orderBy: { id: 'desc' },
    });
  }

  countCorrections(runId: number, employeeId: number, client: Client = this.prisma): Promise<number> {
    return client.payroll_adjustments.count({ where: this.correctionsWhere(runId, employeeId) });
  }

  countPaid(runId: number, employeeId: number | undefined, client: Client = this.prisma): Promise<number> {
    return client.payroll_adjustments.count({
      where: { payroll_run_id: runId, status: PayrollAdjustmentStatus.PAID, ...(employeeId !== undefined ? { employee_id: employeeId } : {}) },
    });
  }

  /** The salary was just paid: the line's unpaid adjustments go with it. */
  payWithLine(runId: number, employeeIds: number[], paidAt: Date, paidBy: string, client: Client = this.prisma) {
    return client.payroll_adjustments.updateMany({
      where: { payroll_run_id: runId, employee_id: { in: employeeIds }, status: PayrollAdjustmentStatus.APPLIED },
      data: { status: PayrollAdjustmentStatus.PAID, paid_at: paidAt, paid_by: paidBy, paid_with_line: true },
    });
  }

  /** Disburse All on lines already paid: their outstanding adjustments are paid on their own. */
  payOutstandingOnPaidLines(runId: number, employeeIds: number[], paidAt: Date, paidBy: string, client: Client = this.prisma) {
    return client.payroll_adjustments.updateMany({
      where: { payroll_run_id: runId, employee_id: { in: employeeIds }, status: PayrollAdjustmentStatus.APPLIED },
      data: { status: PayrollAdjustmentStatus.PAID, paid_at: paidAt, paid_by: paidBy, paid_with_line: false },
    });
  }

  /** Undo payment: what was paid with the salary is to pay again. */
  unpayWithLine(runId: number, employeeId: number, client: Client = this.prisma) {
    return client.payroll_adjustments.updateMany({
      where: { payroll_run_id: runId, employee_id: employeeId, status: PayrollAdjustmentStatus.PAID, paid_with_line: true },
      data: { status: PayrollAdjustmentStatus.APPLIED, paid_at: null, paid_by: null, paid_with_line: false },
    });
  }

  /**
   * The line (or the whole run) is going away: its unpaid adjustments wait
   * for that cycle's next run instead (re-include or regenerate rebinds them).
   */
  unbindFromRun(runId: number, employeeId: number | undefined, client: Client = this.prisma) {
    return client.payroll_adjustments.updateMany({
      where: {
        payroll_run_id: runId,
        status: PayrollAdjustmentStatus.APPLIED,
        ...(employeeId !== undefined ? { employee_id: employeeId } : {}),
      },
      data: { status: PayrollAdjustmentStatus.PENDING, payroll_run_id: null },
    });
  }
}
