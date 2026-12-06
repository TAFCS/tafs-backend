import { clearTemplateCache } from '../../../utils/notification-templates.util';
import { EC_VOUCHER_PUSH_TYPE, EcVoucherNotifyService, ecChargesLabel } from './ec-voucher-notify.service';

/**
 * TAFSD-612: the push a family gets when an extracurricular voucher is issued.
 * One per student per call, never thrown back at the issuer, and off when the
 * template is disabled.
 */

const voucher = (id: number, cc: number, over: Record<string, unknown> = {}) => ({
    id,
    voucher_number: `EC1226${String(id).padStart(6, '0')}`,
    student_id: cc,
    expiry_date: new Date('2026-12-20T00:00:00Z'),
    total_amount: 2500,
    students: { full_name: 'Ayesha Khan', family_id: 70 },
    ec_voucher_lines: [{ description: 'SWIMMING (DEC 26)' }],
    ...over,
});

function setup(rows: ReturnType<typeof voucher>[], config: Record<string, string> = {}) {
    const prisma = {
        ec_vouchers: { findMany: jest.fn().mockResolvedValue(rows) },
        app_config: { findUnique: jest.fn(({ where }: { where: { key: string } }) => Promise.resolve(config[where.key] != null ? { value: config[where.key] } : null)) },
    };
    const fcm = { sendToFamily: jest.fn().mockResolvedValue(undefined) };
    return { service: new EcVoucherNotifyService(prisma as any, fcm as any), prisma, fcm };
}

beforeEach(() => clearTemplateCache());

describe('EC voucher issued push (TAFSD-612)', () => {
    it('names the charges, the amount and the validity, and routes to the fees tab', async () => {
        const { service, fcm } = setup([voucher(5, 9001)]);
        expect(await service.issued([5])).toBe(1);
        expect(fcm.sendToFamily).toHaveBeenCalledWith(
            70,
            'Extracurricular Fee Voucher',
            "Ayesha Khan's extracurricular voucher for SWIMMING (DEC 26) is ready: Rs 2,500, valid till 20 Dec 2026.",
            expect.objectContaining({ type: EC_VOUCHER_PUSH_TYPE, student_cc: '9001', voucher_id: '5' }),
        );
    });

    it('sends one push per student, adding up their vouchers', async () => {
        const { service, fcm } = setup([
            voucher(5, 9001),
            voucher(6, 9001, { total_amount: 4600, expiry_date: new Date('2026-12-18T00:00:00Z'), ec_voucher_lines: [{ description: 'SCOUTS KIT (SEP 27)' }] }),
            voucher(7, 9002, { students: { full_name: 'Omar Khan', family_id: 70 } }),
        ]);
        expect(await service.issued([5, 6, 7])).toBe(2);
        expect(fcm.sendToFamily).toHaveBeenCalledTimes(2);
        const [, , body] = fcm.sendToFamily.mock.calls[0];
        expect(body).toBe("Ayesha Khan's extracurricular voucher for SWIMMING (DEC 26), SCOUTS KIT (SEP 27) is ready: Rs 7,100, valid till 18 Dec 2026.");
    });

    it('skips a student with no family, and sends nothing when the template is off', async () => {
        const noFamily = setup([voucher(5, 9001, { students: { full_name: 'X', family_id: null } })]);
        expect(await noFamily.service.issued([5])).toBe(0);
        expect(noFamily.fcm.sendToFamily).not.toHaveBeenCalled();

        clearTemplateCache();
        const off = setup([voucher(5, 9001)], { notif_ec_fee_issued_disabled: 'true' });
        expect(await off.service.issued([5])).toBe(0);
        expect(off.prisma.ec_vouchers.findMany).not.toHaveBeenCalled();
    });

    it('uses the saved templates', async () => {
        const { service, fcm } = setup([voucher(5, 9001)], {
            notif_ec_fee_issued_title: 'Club fees: {student_name}',
            notif_ec_fee_issued_body: '{voucher_number} for Rs {amount}',
        });
        await service.issued([5]);
        expect(fcm.sendToFamily).toHaveBeenCalledWith(70, 'Club fees: Ayesha Khan', 'EC1226000005 for Rs 2,500', expect.any(Object));
    });

    it('never throws: the voucher is already issued', async () => {
        const { service, prisma, fcm } = setup([voucher(5, 9001)]);
        fcm.sendToFamily.mockRejectedValueOnce(new Error('FCM down'));
        expect(await service.issued([5])).toBe(0);
        prisma.ec_vouchers.findMany.mockRejectedValueOnce(new Error('DB down'));
        expect(await service.issued([5])).toBe(0);
    });

    it('names at most three charges', () => {
        expect(ecChargesLabel(['A', 'B', 'A'])).toBe('A, B');
        expect(ecChargesLabel(['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C and 2 more');
    });
});
