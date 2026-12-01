import { lastOldMonthLabel, monthLabel, oldArrears, oldArrearsCutoff } from './old-arrears';

const fee = (fee_date: string, outstanding: string, target_month: number, academic_year = '2026-2027') => ({
    isSurcharge: false,
    fee_date,
    outstanding,
    target_month,
    academic_year,
});
const surcharge = (fee_date: string, target_month: number) => ({
    isSurcharge: true,
    fee_date,
    outstanding: '1000.00',
    target_month,
    academic_year: '2026-2027',
});

describe('TAFSD-639 old arrears', () => {
    it('cuts off at the first of the month before the voucher month', () => {
        expect(oldArrearsCutoff('2026-12-01')).toBe('2026-11-01');
        expect(oldArrearsCutoff('2026-12-15')).toBe('2026-11-01');
        expect(oldArrearsCutoff(new Date('2026-12-01T00:00:00.000Z'))).toBe('2026-11-01');
    });

    it('wraps January back to December of the year before', () => {
        expect(oldArrearsCutoff('2027-01-01')).toBe('2026-12-01');
    });

    it('lets last month ride on the voucher: only November owed, December voucher is not held', () => {
        const r = oldArrears({ rows: [fee('2026-11-01', '5000.00', 11), surcharge('2026-11-01', 11)] }, '2026-12-01');
        expect(r).toEqual({ cutoff: '2026-11-01', amount: 0, oldest_unpaid_fee_date: null, months: 0 });
    });

    it('holds back for October and earlier, and reports only that part', () => {
        const r = oldArrears(
            {
                rows: [
                    fee('2026-09-01', '4000.00', 9),
                    fee('2026-10-01', '4500.50', 10),
                    fee('2026-10-01', '500.00', 10),
                    fee('2026-11-01', '5000.00', 11),
                    surcharge('2026-09-01', 9),
                    surcharge('2026-10-01', 10),
                ],
            },
            '2026-12-01',
        );
        expect(r.amount).toBe(9000.5);
        expect(r.oldest_unpaid_fee_date).toBe('2026-09-01');
        expect(r.months).toBe(2);
    });

    it('counts a head dated mid-October as old for a December voucher', () => {
        expect(oldArrears({ rows: [fee('2026-10-31', '10.00', 10)] }, '2026-12-01').amount).toBe(10);
    });

    it('ignores heads with nothing outstanding and undated rows', () => {
        const r = oldArrears(
            { rows: [fee('2026-08-01', '0.00', 8), { ...fee('undated', '700.00', 8) }] },
            '2026-12-01',
        );
        expect(r.amount).toBe(0);
    });

    it('labels months for messages', () => {
        expect(monthLabel('2026-12-01')).toBe('December 2026');
        expect(lastOldMonthLabel('2026-12-01')).toBe('October 2026');
        expect(lastOldMonthLabel('2027-01-01')).toBe('November 2026');
        expect(lastOldMonthLabel('2027-02-01')).toBe('December 2026');
    });
});
