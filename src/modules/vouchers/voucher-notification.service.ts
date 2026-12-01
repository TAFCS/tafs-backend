import { Inject, Injectable, Logger, NotFoundException, forwardRef } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { FcmService } from '../../common/fcm/fcm.service';
import { buildVoucherMonthsLabel } from '../../common/utils/academic-labels';
import { ChatGateway } from '../chat/chat.gateway';
import { resolveTemplate, isTemplateDisabled } from '../../utils/notification-templates.util';

const PKT = 'Asia/Karachi';

export const VOUCHER_ALERT_TYPES = {
  VOUCHER_ISSUED: 'VOUCHER_ISSUED',
  DUE_REMINDER_3D: 'DUE_REMINDER_3D',
  DUE_REMINDER_2D: 'DUE_REMINDER_2D',
  DUE_REMINDER_1D: 'DUE_REMINDER_1D',
  BECAME_OVERDUE: 'BECAME_OVERDUE',
  EXPIRY_REMINDER_3D: 'EXPIRY_REMINDER_3D',
  EXPIRY_REMINDER_2D: 'EXPIRY_REMINDER_2D',
  EXPIRY_REMINDER_1D: 'EXPIRY_REMINDER_1D',
} as const;

export type VoucherAlertType = (typeof VOUCHER_ALERT_TYPES)[keyof typeof VOUCHER_ALERT_TYPES];

/** TAFSD-639: `ARREARS_HOLD_<YYYY>_<MM>`, a voucher month held back for old arrears (voucher-holds.service.ts). */
export type ArrearsHoldAlertType = `ARREARS_HOLD_${number}_${string}`;

const DUE_REMINDER_OFFSETS: { days: number; alertType: VoucherAlertType }[] = [
  { days: 3, alertType: VOUCHER_ALERT_TYPES.DUE_REMINDER_3D },
  { days: 2, alertType: VOUCHER_ALERT_TYPES.DUE_REMINDER_2D },
  { days: 1, alertType: VOUCHER_ALERT_TYPES.DUE_REMINDER_1D },
];

const EXPIRY_REMINDER_OFFSETS: { days: number; alertType: VoucherAlertType }[] = [
  { days: 3, alertType: VOUCHER_ALERT_TYPES.EXPIRY_REMINDER_3D },
  { days: 2, alertType: VOUCHER_ALERT_TYPES.EXPIRY_REMINDER_2D },
  { days: 1, alertType: VOUCHER_ALERT_TYPES.EXPIRY_REMINDER_1D },
];

/** Prisma include for billed months on fee notifications (matches challan months_label). */
const VOUCHER_FEE_MONTHS_INCLUDE = {
  voucher_heads: {
    include: {
      student_fees: {
        select: {
          target_month: true,
          academic_year: true,
          fee_date: true,
          term_start_month: true,
        },
      },
    },
  },
} as const;

function formatDatePKT(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: PKT,
  }).format(date);
}

/** Wall-clock YYYY-MM-DD in Asia/Karachi for a given instant. */
export function pktDateKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: PKT }).format(date);
}

/** Parse a YYYY-MM-DD key as midnight UTC date (matches @db.Date storage). */
export function dateFromPktKey(key: string): Date {
  return new Date(`${key}T00:00:00.000Z`);
}

/** Add calendar days to a PKT date key. */
export function addPktDays(pktKey: string, days: number): string {
  const d = dateFromPktKey(pktKey);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Same label as challan / parent-app months_label (from student_fees.target_month). */
function voucherFeeMonthsLabel(voucher: {
  month?: number | null;
  fee_date?: Date | string | null;
  class_id?: number | null;
  voucher_heads?: Parameters<typeof buildVoucherMonthsLabel>[0];
}): string {
  return buildVoucherMonthsLabel(voucher.voucher_heads, {
    month: voucher.month,
    feeDate: voucher.fee_date,
    classId: voucher.class_id,
  });
}

@Injectable()
export class VoucherNotificationService {
  private readonly logger = new Logger(VoucherNotificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcmService: FcmService,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
  ) {}

  async notifyVoucher(
    familyId: number,
    studentCc: number,
    voucherId: number,
    alertType: VoucherAlertType | ArrearsHoldAlertType,
    title: string,
    body: string,
    options?: { skipPush?: boolean },
  ) {
    const existing = await this.prisma.voucher_notifications.findUnique({
      where: { voucher_id_alert_type: { voucher_id: voucherId, alert_type: alertType } },
    });
    if (existing) return existing;

    const row = await this.prisma.voucher_notifications.create({
      data: {
        family_id: familyId,
        student_cc: studentCc,
        voucher_id: voucherId,
        alert_type: alertType,
        title,
        body,
      },
    });

    if (!options?.skipPush) {
      await this.fcmService.sendToFamily(familyId, title, body, {
        type: 'voucher_alert',
        notification_id: String(row.id),
        voucher_id: String(voucherId),
        student_cc: String(studentCc),
        alert_type: alertType,
        title,
        body,
      });
    }

    try {
      this.chatGateway.broadcastVoucherAlert(familyId, {
        id: row.id,
        voucher_id: row.voucher_id,
        student_cc: row.student_cc,
        alert_type: row.alert_type,
        title: row.title,
        body: row.body,
        created_at: row.created_at,
      });
    } catch (err) {
      this.logger.warn(`[VOUCHER_ALERT] Socket broadcast failed for family ${familyId}: ${err}`);
    }

    return row;
  }

  async sendVoucherIssuedNotification(voucherId: number) {
    const voucher = await this.prisma.vouchers.findUnique({
      where: { id: voucherId },
      include: {
        students: { select: { full_name: true, family_id: true, deleted_at: true } },
        ...VOUCHER_FEE_MONTHS_INCLUDE,
      },
    });

    if (!voucher || voucher.status === 'VOID' || voucher.status === 'PAID') {
      return null;
    }

    if (!voucher.released_to_parent_at) return null;

    const familyId = voucher.students?.family_id;
    if (!familyId || voucher.students?.deleted_at) {
      this.logger.warn(`[VOUCHER_ISSUED] Skipped voucher #${voucherId} — no linked family`);
      return null;
    }

    const studentName = voucher.students?.full_name ?? 'Student';
    const label = voucherFeeMonthsLabel(voucher);
    const dueFormatted = formatDatePKT(voucher.due_date);
    const vars = { student_name: studentName, month: label, due_date: dueFormatted };

    if (await isTemplateDisabled(this.prisma, 'notif_fee_issued_title')) return null;

    const title = await resolveTemplate(this.prisma, 'notif_fee_issued_title', 'School Fees: {month}', vars);
    const body = await resolveTemplate(this.prisma, 'notif_fee_issued_body',
      "Please pay {student_name}'s {month} school fees by {due_date}.", vars);

    // Fix 6: Don't re-notify a family for the same fee period on the same day.
    // Skip FCM push if this family already received VOUCHER_ISSUED today (PKT)
    // for a voucher with the same student and fee_date.
    let skipPush = false;
    try {
      const todayStartPKT = dateFromPktKey(pktDateKey(new Date()));
      const existingTodayNotification = await this.prisma.voucher_notifications.findFirst({
        where: {
          family_id: familyId,
          student_cc: voucher.student_id,
          alert_type: VOUCHER_ALERT_TYPES.VOUCHER_ISSUED,
          created_at: { gte: todayStartPKT },
          vouchers: {
            fee_date: voucher.fee_date,
          },
        },
      });

      if (existingTodayNotification) {
        skipPush = true;
        this.logger.log(
          `[VOUCHER_ISSUED] Skipping push notification: family ${familyId} already received VOUCHER_ISSUED today for student ${voucher.student_id} and fee_date ${voucher.fee_date ? new Date(voucher.fee_date).toISOString().slice(0, 10) : 'none'}. In-app record kept.`,
        );
      }
    } catch (dedupErr: any) {
      this.logger.warn(`[VOUCHER_ISSUED] Error checking same-day notification deduplication: ${dedupErr.message}`);
    }

    const row = await this.notifyVoucher(
      familyId,
      voucher.student_id,
      voucher.id,
      VOUCHER_ALERT_TYPES.VOUCHER_ISSUED,
      title,
      body,
      { skipPush },
    );

    this.logger.log(`[VOUCHER_ISSUED] Notified family ${familyId} for voucher #${voucherId}${skipPush ? ' (push suppressed due to same-day duplicate)' : ''}`);
    return row;
  }

  async sendApproachingDueReminders(asOfDate: Date = new Date()) {
    const todayKey = pktDateKey(asOfDate);
    let sent = 0;

    for (const { days, alertType } of DUE_REMINDER_OFFSETS) {
      const targetDueKey = addPktDays(todayKey, days);
      const targetDueDate = dateFromPktKey(targetDueKey);

      const vouchers = await this.prisma.vouchers.findMany({
        where: {
          status: 'UNPAID',
          due_date: targetDueDate,
          released_to_parent_at: { not: null },
          students: {
            deleted_at: null,
            family_id: { not: null },
          },
        },
        include: {
          students: { select: { full_name: true, family_id: true, cc: true } },
          ...VOUCHER_FEE_MONTHS_INCLUDE,
        },
      });

      for (const voucher of vouchers) {
        const familyId = voucher.students?.family_id;
        if (!familyId) continue;

        const studentName = voucher.students?.full_name ?? 'Student';
        const dueFormatted = formatDatePKT(voucher.due_date);
        const label = voucherFeeMonthsLabel(voucher);
        const daysKey = alertType.replace('DUE_REMINDER_', '').toLowerCase();
        const templateKey = `notif_fee_due_${daysKey}_title`;
        if (await isTemplateDisabled(this.prisma, templateKey)) continue;

        const vars = { student_name: studentName, month: label, due_date: dueFormatted };
        const title = await resolveTemplate(this.prisma, templateKey, 'Fee Reminder: {month}', vars);
        const body = await resolveTemplate(this.prisma, `notif_fee_due_${daysKey}_body`,
          "{student_name}'s {month} school fees are due on {due_date}. Please pay on time to avoid late charges.", vars);

        await this.notifyVoucher(familyId, voucher.student_id, voucher.id, alertType, title, body);
        sent++;
      }
    }

    this.logger.log(`[NOTIF-01] Sent ${sent} approaching-due reminder(s) for PKT date ${todayKey}`);
    return sent;
  }

  async sendApproachingExpiryReminders(asOfDate: Date = new Date()) {
    const todayKey = pktDateKey(asOfDate);
    let sent = 0;

    for (const { days, alertType } of EXPIRY_REMINDER_OFFSETS) {
      const targetValidityKey = addPktDays(todayKey, days);
      const targetValidityDate = dateFromPktKey(targetValidityKey);

      const vouchers = await this.prisma.vouchers.findMany({
        where: {
          status: 'OVERDUE',
          validity_date: targetValidityDate,
          released_to_parent_at: { not: null },
          students: {
            deleted_at: null,
            family_id: { not: null },
          },
        },
        include: {
          students: { select: { full_name: true, family_id: true, cc: true } },
        },
      });

      for (const voucher of vouchers) {
        const familyId = voucher.students?.family_id;
        if (!familyId || !voucher.validity_date) continue;

        const studentName = voucher.students?.full_name ?? 'Student';
        const expiryFormatted = formatDatePKT(voucher.validity_date);
        const daysKey = alertType.replace('EXPIRY_REMINDER_', '').toLowerCase();
        const templateKey = `notif_fee_expiry_${daysKey}_title`;
        if (await isTemplateDisabled(this.prisma, templateKey)) continue;

        const vars = { student_name: studentName, expiry_date: expiryFormatted };
        const title = await resolveTemplate(this.prisma, templateKey, 'Payment Deadline Approaching', vars);
        const body = await resolveTemplate(this.prisma, `notif_fee_expiry_${daysKey}_body`,
          "{student_name}'s outstanding school fees must be paid by {expiry_date}. Please settle the balance soon.", vars);

        await this.notifyVoucher(familyId, voucher.student_id, voucher.id, alertType, title, body);
        sent++;
      }
    }

    this.logger.log(`[NOTIF-03] Sent ${sent} approaching-expiry reminder(s) for PKT date ${todayKey}`);
    return sent;
  }

  async sendBecameOverdueForVoucherIds(voucherIds: number[]) {
    if (voucherIds.length === 0) return 0;

    const vouchers = await this.prisma.vouchers.findMany({
      where: {
        id: { in: voucherIds },
        status: 'OVERDUE',
        released_to_parent_at: { not: null },
        students: {
          deleted_at: null,
          family_id: { not: null },
        },
      },
      include: {
        students: { select: { full_name: true, family_id: true, cc: true } },
        ...VOUCHER_FEE_MONTHS_INCLUDE,
      },
    });

    let sent = 0;
    for (const voucher of vouchers) {
      const familyId = voucher.students?.family_id;
      if (!familyId) continue;

      const studentName = voucher.students?.full_name ?? 'Student';
      const dueFormatted = formatDatePKT(voucher.due_date);
      const label = voucherFeeMonthsLabel(voucher);
      if (await isTemplateDisabled(this.prisma, 'notif_fee_overdue_title')) continue;

      const vars = { student_name: studentName, month: label, due_date: dueFormatted };
      const title = await resolveTemplate(this.prisma, 'notif_fee_overdue_title', 'Fee Overdue: {month}', vars);
      const body = await resolveTemplate(this.prisma, 'notif_fee_overdue_body',
        "{student_name}'s {month} school fees were due on {due_date} and are now overdue. Please pay as soon as possible.", vars);

      await this.notifyVoucher(
        familyId,
        voucher.student_id,
        voucher.id,
        VOUCHER_ALERT_TYPES.BECAME_OVERDUE,
        title,
        body,
      );
      sent++;
    }

    this.logger.log(`[NOTIF-02] Sent ${sent} became-overdue notification(s)`);
    return sent;
  }

  async getForFamily(familyId: number, cursor?: number) {
    const notifications = await this.prisma.voucher_notifications.findMany({
      where: {
        family_id: familyId,
        ...(cursor ? { id: { lt: cursor } } : {}),
      },
      orderBy: { created_at: 'desc' },
      include: {
        students: { select: { full_name: true } },
        vouchers: { select: { due_date: true, validity_date: true, month: true } },
      },
      take: 20,
    });

    return notifications.map((n) => ({
      id: n.id,
      family_id: n.family_id,
      student_cc: n.student_cc,
      voucher_id: n.voucher_id,
      alert_type: n.alert_type,
      title: n.title,
      body: n.body,
      read_at: n.read_at,
      created_at: n.created_at,
      students: n.students,
      vouchers: n.vouchers,
    }));
  }

  async markRead(id: number, familyId: number) {
    const notification = await this.prisma.voucher_notifications.findFirst({
      where: { id, family_id: familyId },
    });
    if (!notification) throw new NotFoundException('Notification not found');

    return this.prisma.voucher_notifications.update({
      where: { id },
      data: { read_at: new Date() },
    });
  }
}
