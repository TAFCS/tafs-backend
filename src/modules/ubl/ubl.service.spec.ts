import { UblService } from './ubl.service';
import {
    ccFromUblConsumerNumber,
    isUblBank,
    isUbl1BillConsumerNumber,
    ubl1BillCharge,
    ubl1BillConsumerNumber,
    ublCc,
    voucherNumberFor,
} from '../../utils/ubl.util';

describe('ubl.util', () => {
    const OLD = process.env.UBL_1BILL_PREFIX;
    afterEach(() => { process.env.UBL_1BILL_PREFIX = OLD; });

    it('recognises UBL bank names only', () => {
        expect(isUblBank('UBL')).toBe(true);
        expect(isUblBank('United Bank Limited')).toBe(true);
        expect(isUblBank('Meezan Bank')).toBe(false);
        expect(isUblBank(null)).toBe(false);
    });

    it('numbers UBL vouchers by plain serial and keeps Meezan MMYY+id', () => {
        expect(voucherNumberFor(12461, new Date('2026-10-01'), 'UBL')).toBe('12461');
        expect(voucherNumberFor(12461, new Date('2026-10-01'), 'Meezan Bank')).toBe('10260012461');
    });

    it('builds the 15-digit 1Bill number as prefix + 5-digit CC and reads it back', () => {
        process.env.UBL_1BILL_PREFIX = '1234567890';
        expect(ubl1BillConsumerNumber(8088)).toBe('123456789008088');
        expect(ubl1BillConsumerNumber(10001)).toBe('123456789010001');
        expect(ccFromUblConsumerNumber('123456789008088')).toBe(8088);
        expect(ccFromUblConsumerNumber('123456789010001')).toBe(10001);
        expect(ccFromUblConsumerNumber('08088')).toBe(8088);
        expect(ccFromUblConsumerNumber('8088')).toBe(8088);
        expect(ccFromUblConsumerNumber('12345678908088')).toBeNull(); // old 14-digit form
        expect(ccFromUblConsumerNumber('999999999908088')).toBeNull(); // wrong prefix
        expect(ccFromUblConsumerNumber('12a4')).toBeNull();
    });

    it('pads CCs to 5 digits', () => {
        expect(ublCc(8088)).toBe('08088');
        expect(ublCc(10000)).toBe('10000');
    });

    it('charges 1Bill by slab, rounded up to whole rupees', () => {
        expect(ubl1BillCharge(4_000)).toBe(17);
        expect(ubl1BillCharge(8_000)).toBe(21);
        expect(ubl1BillCharge(90_000)).toBe(53);
        expect(ubl1BillCharge(200_000)).toBe(85);
        expect(ubl1BillCharge(500_000)).toBe(169);
        expect(ubl1BillCharge(2_000_000)).toBe(338);
        expect(ubl1BillCharge(4_000_000)).toBe(506);
        expect(ubl1BillCharge(6_000_000)).toBe(675);
    });

    it('picks the slab of bill + charge, so a charge crossing a boundary takes the next slab', () => {
        expect(ubl1BillCharge(99_947)).toBe(53); // 99,947 + 53 = 100,000 exactly
        expect(ubl1BillCharge(99_980)).toBe(85); // 99,980 + 53 > 100,000
        expect(ubl1BillCharge(4_990)).toBe(21); // 4,990 + 17 > 5,000
    });

    it('tells a 15-digit 1Bill number from a CC', () => {
        expect(isUbl1BillConsumerNumber('111001226508088')).toBe(true);
        expect(isUbl1BillConsumerNumber('100000000008088')).toBe(false); // the old placeholder
        expect(isUbl1BillConsumerNumber('08088')).toBe(false);
        expect(isUbl1BillConsumerNumber('8088')).toBe(false);
        expect(isUbl1BillConsumerNumber('200000000008088')).toBe(false);
    });

    it('uses the prefix UBL issued (1110012265) unless a valid 10-digit override is set (TAFSD-773)', () => {
        process.env.UBL_1BILL_PREFIX = '';
        expect(ubl1BillConsumerNumber(8088)).toBe('111001226508088');
        process.env.UBL_1BILL_PREFIX = '123';
        expect(ubl1BillConsumerNumber(8088)).toBe('111001226508088');
        expect(ccFromUblConsumerNumber('111001226508088')).toBe(8088);
        expect(ccFromUblConsumerNumber('100000000008088')).toBeNull(); // the old placeholder
    });
});

describe('UblService', () => {
    const DUE = new Date('2026-10-10T00:00:00Z');
    const voucher = (over: Record<string, unknown> = {}) => ({
        id: 500,
        voucher_number: '500',
        status: 'UNPAID',
        issue_date: new Date('2026-10-01T00:00:00Z'),
        due_date: DUE,
        validity_date: new Date('2099-12-31T00:00:00Z'),
        late_fee_charge: true,
        total_payable_before_due: 90000,
        total_payable_after_due: 91000,
        late_fee_deposited: 0,
        head_balance: '90000',
        surcharge_balance: '0',
        total_discount_unapplied: '0',
        months_label: 'OCT 26',
        voucher_heads: [{ id: 9, balance: '90000', student_fees: { is_discount: false, status: 'ISSUED' } }],
        voucher_arrear_surcharges: [],
        ...over,
    });

    const build = (v: any = voucher(), existingDeposit: any = null, logged: any = null, ecNext: any = null, held = 0) => {
        const prisma: any = {
            ubl_transactions: {
                findUnique: jest.fn().mockResolvedValue(logged),
                create: jest.fn().mockResolvedValue({ id: 600 }),
                update: jest.fn().mockResolvedValue({}),
                deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            students: { findUnique: jest.fn().mockResolvedValue({ cc: 8088, full_name: 'TEST', gr_number: '1', campuses: null, classes: null }) },
            vouchers: { findFirst: jest.fn().mockResolvedValue({ id: v.id }), count: jest.fn().mockResolvedValue(held) },
            deposits: {
                findFirst: jest.fn()
                    .mockResolvedValueOnce(existingDeposit)
                    .mockResolvedValue({ id: 77 }),
                update: jest.fn().mockResolvedValue({}),
            },
        };
        const vouchers: any = { findOne: jest.fn().mockResolvedValue(v), recordDeposit: jest.fn().mockResolvedValue({}) };
        const audit: any = { log: jest.fn().mockResolvedValue(undefined) };
        const ecUbl: any = {
            next: jest.fn().mockResolvedValue(ecNext),
            postedDeposit: jest.fn().mockResolvedValue(null),
            book: jest.fn().mockResolvedValue({ depositId: 88 }),
        };
        const svc = new UblService(prisma, audit, vouchers, { autoReleaseAfterDeposit: jest.fn().mockResolvedValue([]) } as any, ecUbl);
        const sleep = jest.fn().mockResolvedValue(undefined);
        (svc as any).sleep = sleep;
        return { svc, prisma, vouchers, audit, sleep, ecUbl };
    };

    beforeAll(() => jest.useFakeTimers().setSystemTime(new Date('2026-10-05T06:00:00Z')));
    afterAll(() => jest.useRealTimers());

    it('quotes a 1Bill number the bill + slab charge and a CC the plain amount', async () => {
        const { svc } = build();
        const onebill: any = await svc.billInquiry({ consumer_number: '111001226508088' });
        const cc: any = await svc.billInquiry({ consumer_number: '8088' });
        expect(onebill.response_code).toBe('00');
        expect(onebill.cc).toBe('08088');
        expect(onebill.amount_payable).toBe(90053);
        expect(onebill.amount_after_due_date).toBe(91053);
        expect(onebill.channel_fee).toBe(53);
        expect(cc.amount_payable).toBe(90000);
        expect(cc.amount_after_due_date).toBe(91000);
        expect(cc.channel_fee).toBe(0);
    });

    it('quotes the after-due amount (+1000) once the due date has passed', async () => {
        jest.setSystemTime(new Date('2026-10-12T06:00:00Z'));
        const { svc } = build();
        const res: any = await svc.billInquiry({ consumer_number: '8088' });
        expect(res.amount_payable).toBe(91000);
        jest.setSystemTime(new Date('2026-10-05T06:00:00Z'));
    });

    it('presents the most recent payable voucher when two are active', async () => {
        const { svc, prisma } = build();
        prisma.vouchers.findFirst = jest.fn().mockResolvedValueOnce({ id: 500 });
        await svc.billInquiry({ consumer_number: '8088' });
        const where = prisma.vouchers.findFirst.mock.calls[0][0].where;
        expect(where.status).toEqual({ in: ['UNPAID', 'OVERDUE', 'PARTIALLY_PAID'] });
        expect(prisma.vouchers.findFirst.mock.calls[0][0].orderBy).toEqual({ id: 'desc' });
    });

    it('rejects a paid voucher', async () => {
        const { svc } = build(voucher({ status: 'PAID' }));
        const res: any = await svc.billInquiry({ consumer_number: '8088' });
        expect(res.response_code).toBe('03');
    });

    const pay = (over: Record<string, unknown> = {}) => ({
        consumer_number: '111001226508088',
        channel: 'ONEBILL' as const,
        payment_method: 'ACCOUNT_TRANSFER' as const,
        amount: 90053,
        transaction_id: 'T1',
        transaction_datetime: '2026-10-05T11:00:00+05:00',
        ...over,
    });

    it('books a 1Bill payment for the voucher amount only', async () => {
        const { svc, vouchers, prisma } = build();
        const res: any = await svc.billPayment(pay());
        expect(res.response_code).toBe('00');
        expect(res.amount_booked).toBe(90000);
        expect(res.channel_fee).toBe(53);
        const [, dto] = vouchers.recordDeposit.mock.calls[0];
        expect(dto.amount).toBe(90000);
        expect(dto.distributions).toEqual({ '9': 90000 });
        expect(dto.payment_method).toBe('ubl');
        expect(prisma.deposits.update.mock.calls[0][0].data.remarks).toContain('1Bill fee PKR 53');
    });

    it('books the late fee on an overdue payment', async () => {
        const { svc, vouchers } = build();
        const res: any = await svc.billPayment(pay({ consumer_number: '8088', channel: 'OTC', payment_method: 'CASH', amount: 91000, transaction_datetime: '2026-10-12T11:00:00+05:00' }));
        expect(res.response_code).toBe('00');
        const [, dto] = vouchers.recordDeposit.mock.calls[0];
        expect(dto.amount).toBe(91000);
        expect(dto.late_fee).toBe(1000);
        expect(dto.distributions).toEqual({ '9': 90000 });
    });

    it('refuses an amount that does not match', async () => {
        const { svc, vouchers } = build();
        const res: any = await svc.billPayment(pay({ amount: 90000 }));
        expect(res.response_code).toBe('06');
        expect(res.amount_payable).toBe(90053);
        expect(vouchers.recordDeposit).not.toHaveBeenCalled();
    });

    it('never books the same transaction twice', async () => {
        const { svc, vouchers } = build(voucher(), { id: 41 });
        const res: any = await svc.billPayment(pay());
        expect(res.response_code).toBe('08');
        expect(res.tafs_receipt_id).toBe('41');
        expect(vouchers.recordDeposit).not.toHaveBeenCalled();
    });

    it('claims the transaction in the log before booking, then links the deposit', async () => {
        const { svc, prisma, vouchers } = build();
        await svc.billPayment(pay({ payer_bank_code: 'HBL' }));
        const data = prisma.ubl_transactions.create.mock.calls[0][0].data;
        expect(data).toMatchObject({
            transaction_id: 'T1',
            consumer_number: '111001226508088',
            student_id: 8088,
            voucher_id: 500,
            channel: 'ONEBILL',
            payment_method: 'ACCOUNT_TRANSFER',
            payer_bank_code: 'HBL',
            deposit_id: null,
        });
        expect(Number(data.amount_received)).toBe(90053);
        expect(Number(data.amount_booked)).toBe(90000);
        expect(Number(data.channel_fee)).toBe(53);
        expect(data.transaction_at.toISOString()).toBe('2026-10-05T06:00:00.000Z');
        // The claim is written before the deposit is booked.
        expect(prisma.ubl_transactions.create.mock.invocationCallOrder[0])
            .toBeLessThan(vouchers.recordDeposit.mock.invocationCallOrder[0]);
        expect(prisma.ubl_transactions.update).toHaveBeenCalledWith({ where: { id: 600 }, data: { deposit_id: 77 } });
    });

    it('still answers 00 when linking the log fails, since the payment is already booked', async () => {
        const { svc, prisma } = build();
        prisma.ubl_transactions.update.mockRejectedValue(new Error('connection reset'));
        const res: any = await svc.billPayment(pay());
        expect(res.response_code).toBe('00');
        expect(res.tafs_receipt_id).toBe('77');
    });

    it('still answers 00 when an update after booking fails, so UBL never retries a booked payment', async () => {
        const { svc, prisma, audit } = build();
        prisma.deposits.update.mockRejectedValue(new Error('connection reset'));
        audit.log.mockRejectedValue(new Error('audit down'));
        const res: any = await svc.billPayment(pay());
        expect(res.response_code).toBe('00');
        expect(res.tafs_receipt_id).toBe('77');
    });

    it('treats a retry of a payment the school has since reversed as a duplicate, never a second booking', async () => {
        const { svc, vouchers } = build(voucher(), null, { deposit_id: 41 });
        const res: any = await svc.billPayment(pay());
        expect(res.response_code).toBe('08');
        expect(res.tafs_receipt_id).toBe('41');
        expect(vouchers.recordDeposit).not.toHaveBeenCalled();
    });

    it('books nothing when the transaction cannot be claimed', async () => {
        const { svc, prisma, vouchers } = build();
        prisma.ubl_transactions.create.mockRejectedValue(new Error('relation "ubl_transactions" does not exist'));
        expect(((await svc.billPayment(pay())) as any).response_code).toBe('99');
        expect(vouchers.recordDeposit).not.toHaveBeenCalled();
    });

    describe('two copies of one payment at once (TAFSD-585)', () => {
        const taken = () => Object.assign(new Error('Unique constraint failed on the fields: (`transaction_id`)'), { code: 'P2002' });

        it('answers the copy that lost the claim 08 with the receipt of the one that booked', async () => {
            const { svc, prisma, vouchers } = build();
            prisma.ubl_transactions.create.mockRejectedValueOnce(taken());
            // The pre-check found nothing; by the time the claim fails, the winner has booked deposit 77.
            const res: any = await svc.billPayment(pay());
            expect(res).toMatchObject({ response_code: '08', transaction_id: 'T1', tafs_receipt_id: '77' });
            expect(vouchers.recordDeposit).not.toHaveBeenCalled();
        });

        it('waits for a claim still booking, then answers 08 once it books', async () => {
            const { svc, prisma, vouchers, sleep } = build();
            prisma.ubl_transactions.create.mockRejectedValue(taken()); // the other copy holds the id throughout
            prisma.deposits.findFirst.mockReset()
                .mockResolvedValueOnce(null) // pre-check
                .mockResolvedValueOnce(null) // first look after losing the claim: still booking
                .mockResolvedValue({ id: 77 }); // booked
            prisma.ubl_transactions.findUnique.mockResolvedValue({ id: 5, created_at: new Date(), deposit_id: null });
            const res: any = await svc.billPayment(pay());
            expect(res).toMatchObject({ response_code: '08', tafs_receipt_id: '77' });
            expect(sleep).toHaveBeenCalledTimes(1);
            expect(vouchers.recordDeposit).not.toHaveBeenCalled();
        });

        it('books it itself when the other copy failed and freed the id', async () => {
            const { svc, prisma, vouchers } = build();
            prisma.ubl_transactions.create.mockRejectedValueOnce(taken()).mockResolvedValue({ id: 601 });
            prisma.deposits.findFirst.mockReset()
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce(null)
                .mockResolvedValue({ id: 78 });
            prisma.ubl_transactions.findUnique.mockResolvedValue(null); // the winner released its claim
            const res: any = await svc.billPayment(pay());
            expect(res).toMatchObject({ response_code: '00', tafs_receipt_id: '78' });
            expect(vouchers.recordDeposit).toHaveBeenCalledTimes(1);
            expect(prisma.ubl_transactions.update).toHaveBeenCalledWith({ where: { id: 601 }, data: { deposit_id: 78 } });
        });

        it('answers 99 and books nothing when the other copy is still booking after 10 seconds', async () => {
            const { svc, prisma, vouchers, sleep } = build();
            prisma.ubl_transactions.create.mockRejectedValue(taken());
            prisma.deposits.findFirst.mockReset().mockResolvedValue(null);
            prisma.ubl_transactions.findUnique.mockResolvedValue({ id: 5, created_at: new Date(), deposit_id: null });
            const res: any = await svc.billPayment(pay());
            expect(res.response_code).toBe('99');
            expect(res.response_desc).toMatch(/still being processed/);
            expect(sleep).toHaveBeenCalledTimes(40);
            expect(prisma.ubl_transactions.deleteMany).not.toHaveBeenCalled();
            expect(vouchers.recordDeposit).not.toHaveBeenCalled();
        });

        it('takes over a claim left by a request that died mid-booking', async () => {
            const { svc, prisma, vouchers } = build();
            prisma.ubl_transactions.create.mockRejectedValueOnce(taken()).mockResolvedValue({ id: 602 });
            prisma.deposits.findFirst.mockReset()
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce(null)
                .mockResolvedValue({ id: 79 });
            const stale = { id: 5, created_at: new Date(Date.now() - 6 * 60_000), deposit_id: null };
            prisma.ubl_transactions.findUnique.mockResolvedValueOnce(null).mockResolvedValue(stale);
            const res: any = await svc.billPayment(pay());
            expect(res).toMatchObject({ response_code: '00', tafs_receipt_id: '79' });
            expect(prisma.ubl_transactions.deleteMany.mock.calls[0][0].where).toMatchObject({ id: 5, deposit_id: null });
            expect(vouchers.recordDeposit).toHaveBeenCalledTimes(1);
        });

        it('frees the claim when booking fails, so the retry can book', async () => {
            const { svc, prisma, vouchers } = build();
            vouchers.recordDeposit.mockRejectedValue(new Error('Voucher is already paid'));
            const res: any = await svc.billPayment(pay());
            expect(res.response_code).toBe('99');
            expect(prisma.ubl_transactions.deleteMany).toHaveBeenCalledWith({ where: { id: 600, deposit_id: null } });
            expect(prisma.ubl_transactions.update).not.toHaveBeenCalled();
        });
    });

    it('refuses when a newer voucher replaced the one inquired', async () => {
        const { svc } = build();
        const res: any = await svc.billPayment(pay({ voucher_number: '499' }));
        expect(res.response_code).toBe('07');
    });

    it('ignores a channel sent with a 1Bill number and records it as ONEBILL (TAFSD-653)', async () => {
        const { svc, prisma } = build();
        const res: any = await svc.billPayment(pay({ channel: 'INTERNET_BANKING' }));
        expect(res.response_code).toBe('00');
        expect(prisma.deposits.update.mock.calls[0][0].data.remarks).toContain('UBL ONEBILL');
    });

    it('rejects a CC payment without a CC channel', async () => {
        const { svc, vouchers } = build();
        expect(((await svc.billPayment(pay({ consumer_number: '8088', amount: 90000 }))) as any).response_code).toBe('09');
        expect(((await svc.billPayment(pay({ consumer_number: '8088', channel: undefined, amount: 90000 }))) as any).response_code).toBe('09');
        expect(vouchers.recordDeposit).not.toHaveBeenCalled();
    });

    it('accepts a 1Bill payment without a channel and records it as ONEBILL', async () => {
        const { svc, prisma } = build();
        const res: any = await svc.billPayment(pay({ channel: undefined }));
        expect(res.response_code).toBe('00');
        expect(prisma.deposits.update.mock.calls[0][0].data.remarks).toContain('UBL ONEBILL');
    });

    // TAFSD-645: instrument_number is optional for every method, cheques and pay orders included.
    it.each(['CHEQUE', 'PAY_ORDER'])('books a CC %s payment with no instrument number', async (method) => {
        const { svc, prisma, vouchers } = build();
        const res: any = await svc.billPayment(
            pay({ consumer_number: '8088', channel: 'OTC', payment_method: method, amount: 90000, instrument_number: undefined }),
        );
        expect(res.response_code).toBe('00');
        expect(vouchers.recordDeposit).toHaveBeenCalled();
        expect(prisma.ubl_transactions.create.mock.calls[0][0].data.instrument_number).toBeNull();
    });

    it('keeps the instrument number on the log and the deposit note when sent', async () => {
        const { svc, prisma } = build();
        const res: any = await svc.billPayment(
            pay({ consumer_number: '8088', channel: 'OTC', payment_method: 'CHEQUE', amount: 90000, instrument_number: '000123' }),
        );
        expect(res.response_code).toBe('00');
        expect(prisma.ubl_transactions.create.mock.calls[0][0].data.instrument_number).toBe('000123');
        expect(prisma.deposits.update.mock.calls[0][0].data.remarks).toContain('instrument 000123');
    });

    // TAFSD-538: UBL sends payment_method ONEBILL (or nothing) on 1Bill payments.
    it('books a 1Bill payment sent with payment_method ONEBILL', async () => {
        const { svc, prisma } = build();
        const res: any = await svc.billPayment(pay({ payment_method: 'ONEBILL' }));
        expect(res.response_code).toBe('00');
        expect(prisma.ubl_transactions.create.mock.calls[0][0].data.payment_method).toBe('ONEBILL');
    });

    it('treats a missing payment_method on a 1Bill payment as ONEBILL', async () => {
        const { svc, prisma } = build();
        const res: any = await svc.billPayment(pay({ payment_method: undefined, channel: undefined }));
        expect(res.response_code).toBe('00');
        expect(prisma.ubl_transactions.create.mock.calls[0][0].data.payment_method).toBe('ONEBILL');
        expect(prisma.deposits.update.mock.calls[0][0].data.remarks).toContain('ONEBILL');
    });

    it('still requires a real payment_method on a CC payment', async () => {
        const { svc, vouchers } = build();
        for (const payment_method of [undefined, 'ONEBILL']) {
            const res: any = await svc.billPayment(
                pay({ consumer_number: '8088', channel: 'OTC', payment_method, amount: 90000 }),
            );
            expect(res.response_code).toBe('09');
            expect(res.response_desc).toContain('payment_method is required');
        }
        expect(vouchers.recordDeposit).not.toHaveBeenCalled();
    });

    describe('EC vouchers after school fees (TAFSD-697)', () => {
        const ec = (over: Record<string, unknown> = {}) => ({
            voucher: {
                id: 31,
                voucher_number: 'EC-1026-31',
                student_id: 8088,
                issue_date: '2026-10-01',
                expiry_date: '2026-10-20',
                status: 'UNPAID',
                total: 3000,
                remaining: 3000,
                label: 'SCOUTS (OCT 26)',
                ubl_rank: 1,
                ...over,
            },
        });
        const ccPay = (over: Record<string, unknown> = {}) =>
            pay({ consumer_number: '8088', channel: 'UBC', payment_method: 'CASH', amount: 3000, ...over });

        it('shows the pending school-fee voucher and never reaches EC', async () => {
            const { svc, ecUbl } = build(voucher(), null, null, ec());
            const res: any = await svc.billInquiry({ consumer_number: '8088' });
            expect(res.response_code).toBe('00');
            expect(res.voucher_type).toBe('SCHOOL_FEE');
            expect(res.voucher_number).toBe('500');
            expect(ecUbl.next).not.toHaveBeenCalled();
        });

        it('keeps an expired unpaid school-fee voucher in front of EC', async () => {
            const { svc, ecUbl } = build(voucher({ validity_date: new Date('2026-10-01T00:00:00Z') }), null, null, ec());
            const res: any = await svc.billInquiry({ consumer_number: '8088' });
            expect(res.response_code).toBe('04');
            expect(res.voucher_number).toBe('500');
            expect(ecUbl.next).not.toHaveBeenCalled();
        });

        it('shows the next EC voucher once school fees are paid', async () => {
            const { svc, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            const res: any = await svc.billInquiry({ consumer_number: '08088' });
            expect(ecUbl.next).toHaveBeenCalledWith(8088, '2026-10-05');
            expect(res).toMatchObject({
                response_code: '00',
                voucher_type: 'EXTRACURRICULAR',
                voucher_number: 'EC-1026-31',
                billing_month: 'SCOUTS (OCT 26)',
                onebill_consumer_number: '111001226508088',
                amount_within_due_date: 3000,
                amount_after_due_date: 3000,
                amount_payable: 3000,
                late_fee: 0,
                channel_fee: 0,
                validity_date: '20261020',
            });
        });

        it('shows EC when the student has no school-fee voucher at all', async () => {
            const { svc, prisma } = build(voucher(), null, null, ec());
            prisma.vouchers.findFirst.mockResolvedValue(null);
            const res: any = await svc.billInquiry({ consumer_number: '8088' });
            expect(res.voucher_type).toBe('EXTRACURRICULAR');
        });

        it('waits for a school-fee voucher still held for release', async () => {
            const { svc, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec(), 1);
            const res: any = await svc.billInquiry({ consumer_number: '8088' });
            expect(res.response_code).toBe('03');
            expect(ecUbl.next).not.toHaveBeenCalled();
        });

        it('takes a 1Bill number to EC too, quoting the voucher + the 1Bill charge', async () => {
            const { svc } = build(voucher({ status: 'PAID' }), null, null, ec());
            const res: any = await svc.billInquiry({ consumer_number: '111001226508088' });
            expect(res).toMatchObject({
                response_code: '00',
                voucher_type: 'EXTRACURRICULAR',
                amount_within_due_date: 3017,
                amount_after_due_date: 3017,
                channel_fee: 17,
                amount_payable: 3017,
            });
        });

        it('keeps a 1Bill number on a pending school-fee voucher', async () => {
            const { svc, ecUbl } = build(voucher(), null, null, ec());
            const res: any = await svc.billInquiry({ consumer_number: '111001226508088' });
            expect(res.voucher_type).toBe('SCHOOL_FEE');
            expect(ecUbl.next).not.toHaveBeenCalled();
        });

        it('books a 1Bill EC payment for the voucher amount only, noting the 1Bill fee', async () => {
            const { svc, prisma, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            const res: any = await svc.billPayment(pay({ amount: 3017 }));
            expect(res).toMatchObject({ response_code: '00', amount_booked: 3000, channel_fee: 17 });
            expect(ecUbl.book).toHaveBeenCalledWith(expect.objectContaining({ amount: 3000, bankName: null }));
            expect(ecUbl.book.mock.calls[0][0].remarks).toContain('1Bill fee PKR 17 (not booked)');
            expect(prisma.ubl_transactions.create.mock.calls[0][0].data).toMatchObject({ fee_kind: 'EC', channel: 'ONEBILL', payment_method: 'ACCOUNT_TRANSFER' });
            const logged = prisma.ubl_transactions.create.mock.calls[0][0].data;
            expect([Number(logged.amount_received), Number(logged.amount_booked), Number(logged.channel_fee)]).toEqual([3017, 3000, 17]);
        });

        it('says expired when the only EC voucher left has lapsed', async () => {
            const { svc } = build(voucher({ status: 'PAID' }), null, null, { expired: { voucher_number: 'EC-0926-12' } });
            const res: any = await svc.billInquiry({ consumer_number: '8088' });
            expect(res).toMatchObject({ response_code: '04', voucher_number: 'EC-0926-12' });
        });

        it('keeps the school-fee answer when there is no EC voucher either', async () => {
            const { svc } = build(voucher({ status: 'PAID' }));
            const res: any = await svc.billInquiry({ consumer_number: '8088' });
            expect(res).toMatchObject({ response_code: '03', voucher_number: '500' });
        });

        it('books an EC payment as an EC deposit and logs it as EC', async () => {
            const { svc, prisma, vouchers, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            const res: any = await svc.billPayment(ccPay({ voucher_number: 'EC-1026-31' }));
            expect(res).toMatchObject({ response_code: '00', tafs_receipt_id: '88', voucher_number: 'EC-1026-31', amount_booked: 3000, channel_fee: 0 });
            expect(vouchers.recordDeposit).not.toHaveBeenCalled();
            expect(ecUbl.book).toHaveBeenCalledWith(expect.objectContaining({ voucherId: 31, amount: 3000, paidOnKey: '2026-10-05', transactionId: 'T1' }));
            expect(prisma.ubl_transactions.create.mock.calls[0][0].data).toMatchObject({ fee_kind: 'EC', voucher_id: 31, voucher_number: 'EC-1026-31', deposit_id: null });
            expect(prisma.ubl_transactions.update).toHaveBeenCalledWith({ where: { id: 600 }, data: { deposit_id: 88 } });
        });

        it('refuses a 1Bill EC payment without the 1Bill charge', async () => {
            const { svc, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            expect(await svc.billPayment(pay({ amount: 3000 }))).toMatchObject({ response_code: '06', amount_payable: 3017 });
            expect(ecUbl.book).not.toHaveBeenCalled();
        });

        it('takes only the EC voucher\'s whole remainder', async () => {
            const { svc, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            const res: any = await svc.billPayment(ccPay({ amount: 2000 }));
            expect(res).toMatchObject({ response_code: '06', amount_payable: 3000 });
            expect(ecUbl.book).not.toHaveBeenCalled();
        });

        it('refuses a payment for an EC voucher that is no longer next', async () => {
            const { svc, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            const res: any = await svc.billPayment(ccPay({ voucher_number: 'EC-0926-12' }));
            expect(res).toMatchObject({ response_code: '07', voucher_number: 'EC-1026-31' });
            expect(ecUbl.book).not.toHaveBeenCalled();
        });

        it('answers a retry of a booked EC payment 08 and never books twice', async () => {
            const { svc, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            ecUbl.postedDeposit.mockResolvedValue({ id: 88 });
            const res: any = await svc.billPayment(ccPay());
            expect(res).toMatchObject({ response_code: '08', tafs_receipt_id: '88' });
            expect(ecUbl.book).not.toHaveBeenCalled();
        });

        it('frees the claim when the EC booking fails, so the retry can book', async () => {
            const { svc, prisma, ecUbl } = build(voucher({ status: 'PAID' }), null, null, ec());
            ecUbl.book.mockRejectedValue(new Error('locked'));
            const res: any = await svc.billPayment(ccPay());
            expect(res.response_code).toBe('99');
            expect(prisma.ubl_transactions.deleteMany).toHaveBeenCalledWith({ where: { id: 600, deposit_id: null } });
        });
    });
});
