import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { FcmService } from '../../../common/fcm/fcm.service';
import { isTemplateDisabled, resolveTemplate } from '../../../utils/notification-templates.util';

/** Push `type` the parent app routes on: opens the Fees tab for the child. */
export const EC_VOUCHER_PUSH_TYPE = 'ec_voucher';

export const EC_ISSUED_TITLE_KEY = 'notif_ec_fee_issued_title';
export const EC_ISSUED_BODY_KEY = 'notif_ec_fee_issued_body';
export const EC_ISSUED_TITLE_DEFAULT = 'Extracurricular Fee Voucher';
export const EC_ISSUED_BODY_DEFAULT = "{student_name}'s extracurricular voucher for {charges} is ready: Rs {amount}, valid till {expiry_date}.";

/** At most this many charges named in the push; the rest become "and N more". */
const NAMED_CHARGES = 3;

/** "15 Dec 2026" for a @db.Date (midnight UTC). */
function shortDate(d: Date): string {
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(d);
}

export function ecChargesLabel(descriptions: string[]): string {
    const unique = [...new Set(descriptions)];
    if (unique.length <= NAMED_CHARGES) return unique.join(', ');
    return `${unique.slice(0, NAMED_CHARGES).join(', ')} and ${unique.length - NAMED_CHARGES} more`;
}

/**
 * TAFSD-612: tells the family when an extracurricular voucher is issued (single,
 * bulk or reissue). Push only: EC vouchers are shown in the app as soon as they
 * exist, so there is no release step and no feed card to keep. One push per
 * student per call, however many vouchers (academic years) it issued.
 *
 * Never throws: the voucher is already committed, so a failed push is logged
 * and the issue still succeeds. Callers don't await it.
 */
@Injectable()
export class EcVoucherNotifyService {
    private readonly logger = new Logger(EcVoucherNotifyService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly fcm: FcmService,
    ) {}

    async issued(voucherIds: number[]): Promise<number> {
        try {
            if (!voucherIds.length) return 0;
            if (await isTemplateDisabled(this.prisma, EC_ISSUED_TITLE_KEY)) return 0;

            const vouchers = await this.prisma.ec_vouchers.findMany({
                where: { id: { in: voucherIds } },
                select: {
                    id: true,
                    voucher_number: true,
                    student_id: true,
                    expiry_date: true,
                    total_amount: true,
                    students: { select: { full_name: true, family_id: true } },
                    ec_voucher_lines: { select: { description: true }, orderBy: { sort_order: 'asc' } },
                },
                orderBy: { id: 'asc' },
            });

            const byStudent = new Map<number, typeof vouchers>();
            for (const v of vouchers) byStudent.set(v.student_id, [...(byStudent.get(v.student_id) ?? []), v]);

            let sent = 0;
            for (const [cc, list] of byStudent) {
                const familyId = list[0].students.family_id;
                if (!familyId) continue;
                const earliestExpiry = list.reduce((d, v) => (v.expiry_date < d ? v.expiry_date : d), list[0].expiry_date);
                const vars = {
                    student_name: list[0].students.full_name ?? 'Your child',
                    charges: ecChargesLabel(list.flatMap((v) => v.ec_voucher_lines.map((l) => l.description))),
                    amount: list.reduce((n, v) => n + Number(v.total_amount), 0).toLocaleString('en-US'),
                    expiry_date: shortDate(earliestExpiry),
                    voucher_number: list.map((v) => v.voucher_number).join(', '),
                };
                const title = await resolveTemplate(this.prisma, EC_ISSUED_TITLE_KEY, EC_ISSUED_TITLE_DEFAULT, vars);
                const body = await resolveTemplate(this.prisma, EC_ISSUED_BODY_KEY, EC_ISSUED_BODY_DEFAULT, vars);
                try {
                    await this.fcm.sendToFamily(familyId, title, body, {
                        type: EC_VOUCHER_PUSH_TYPE,
                        student_cc: String(cc),
                        voucher_id: String(list[list.length - 1].id),
                        title,
                        body,
                    });
                    sent++;
                } catch (err) {
                    this.logger.warn(`EC voucher push to family ${familyId} (CC ${cc}) failed: ${(err as Error)?.message}`);
                }
            }
            return sent;
        } catch (err) {
            this.logger.warn(`EC voucher push for ${voucherIds.length} voucher(s) failed: ${(err as Error)?.message}`);
            return 0;
        }
    }
}
