import { heldDues } from './exam-document-held';
import { DuesThrough, NO_DUES } from './exam-document-rules';

const dues = (over: Partial<DuesThrough>): DuesThrough => ({ ...NO_DUES, ...over });

describe('heldDues (TAFSD-664)', () => {
    it('a cleared student has no held card', () => {
        expect(heldDues(NO_DUES)).toBeNull();
    });

    it('billed dues hold the document; the amount is what the family can pay now', () => {
        const d = dues({
            heads_outstanding: 37990,
            surcharge_outstanding: 1000,
            head_count: 2,
            months: [
                { fee_date: '2026-11-01', billed: 18995, not_billed: 0 },
                { fee_date: '2026-12-01', billed: 18995, not_billed: 0 },
            ],
        });
        expect(heldDues(d)).toEqual({
            reason: 'DUES',
            amount_due: 38990,
            not_billed: 0,
            total_owed: 38990,
            months: ['2026-11-01', '2026-12-01'],
        });
    });

    it('billed and unbilled dues together: the card asks for the billed part', () => {
        const d = dues({ heads_outstanding: 37990, not_billed_outstanding: 18995, head_count: 2 });
        expect(heldDues(d)).toMatchObject({ reason: 'DUES', amount_due: 18995, not_billed: 18995, total_owed: 37990 });
    });

    it('only unbilled fees: the school has to bill them first', () => {
        const d = dues({ heads_outstanding: 18995, not_billed_outstanding: 18995, head_count: 1 });
        expect(heldDues(d)).toMatchObject({ reason: 'NOT_BILLED', amount_due: 0, not_billed: 18995 });
    });
});
