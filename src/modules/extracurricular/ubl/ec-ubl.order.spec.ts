import { ecUblOrder, ecUblOrderProblem } from './ec-ubl.order';

describe('EC UBL order (TAFSD-697)', () => {
    const v = (id: number, ubl_rank: number | null) => ({ id, ubl_rank });

    it('puts ranked vouchers first by rank, then unranked oldest first', () => {
        expect(ecUblOrder([v(5, null), v(9, 2), v(3, null), v(7, 1)]).map((x) => x.id)).toEqual([7, 9, 3, 5]);
    });

    it('falls back to oldest first when nothing is ranked', () => {
        expect(ecUblOrder([v(12, null), v(4, null)]).map((x) => x.id)).toEqual([4, 12]);
    });

    it('breaks a tied rank by age', () => {
        expect(ecUblOrder([v(8, 1), v(2, 1)]).map((x) => x.id)).toEqual([2, 8]);
    });

    it('takes an order naming exactly the open vouchers once each', () => {
        expect(ecUblOrderProblem([3, 1, 2], [1, 2, 3])).toBeNull();
    });

    it('refuses a repeat, a missing voucher or a stranger', () => {
        expect(ecUblOrderProblem([1, 1, 2], [1, 2])).toContain('twice');
        expect(ecUblOrderProblem([1], [1, 2])).toContain('changed');
        expect(ecUblOrderProblem([1, 9], [1, 2])).toContain('changed');
    });
});
