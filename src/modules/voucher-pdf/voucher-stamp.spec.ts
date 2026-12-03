import {
    PAY_IMMEDIATELY_REPEAT_TEXT,
    PAY_IMMEDIATELY_TEXT,
    REVISED_TEXT,
    voucherStampBlocks,
    voucherStampLines,
} from './voucher-stamp';

const texts = (flags: Parameters<typeof voucherStampLines>[0]) =>
    voucherStampLines(flags).map((l) => l.text);

describe('voucherStampLines (TAFSD-419, TAFSD-420, TAFSD-652)', () => {
    it('prints nothing on an ordinary voucher', () => {
        expect(texts({})).toEqual([]);
    });

    it('PAY IMMEDIATELY alone', () => {
        expect(texts({ payImmediate: true })).toEqual([PAY_IMMEDIATELY_TEXT]);
    });

    it('REVISED alone is the large form', () => {
        const [line, ...rest] = voucherStampLines({ revised: true });
        expect(rest).toEqual([]);
        expect(line.text).toBe(REVISED_TEXT);
        expect(line.fontSize).toBeGreaterThan(80);
    });

    it('PAY IMMEDIATELY then REVISED', () => {
        expect(texts({ payImmediate: true, revised: true })).toEqual([PAY_IMMEDIATELY_TEXT, REVISED_TEXT]);
    });

    it('a repeat adds the warning under PAY IMMEDIATELY', () => {
        expect(texts({ payImmediate: true, payImmediateRepeat: true })).toEqual([
            PAY_IMMEDIATELY_TEXT,
            PAY_IMMEDIATELY_REPEAT_TEXT,
        ]);
    });

    it('all three print in the agreed order', () => {
        expect(texts({ payImmediate: true, payImmediateRepeat: true, revised: true })).toEqual([
            PAY_IMMEDIATELY_TEXT,
            PAY_IMMEDIATELY_REPEAT_TEXT,
            REVISED_TEXT,
        ]);
    });

    it('the warning never prints without PAY IMMEDIATELY', () => {
        expect(texts({ payImmediateRepeat: true })).toEqual([]);
        expect(texts({ payImmediateRepeat: true, revised: true })).toEqual([REVISED_TEXT]);
    });

    it('uses the exact wording from the ticket', () => {
        expect(PAY_IMMEDIATELY_REPEAT_TEXT).toBe('TO RETAIN ACCESS TO FACILITIES');
    });
});

describe('voucherStampBlocks (TAFSD-652)', () => {
    it('PAY IMMEDIATELY is serif and ruled; REVISED is not', () => {
        const [pay, revised] = voucherStampLines({ payImmediate: true, revised: true });
        expect(pay.fontFamily).toBe('Times-Bold');
        expect(pay.ruled).toBe(true);
        expect(revised.ruled).toBe(false);
    });

    it('a repeat shares one pair of rules with PAY IMMEDIATELY', () => {
        const blocks = voucherStampBlocks(voucherStampLines({ payImmediate: true, payImmediateRepeat: true, revised: true }));
        expect(blocks.map((b) => [b.ruled, b.lines.map((l) => l.text)])).toEqual([
            [true, [PAY_IMMEDIATELY_TEXT, PAY_IMMEDIATELY_REPEAT_TEXT]],
            [false, [REVISED_TEXT]],
        ]);
    });

    it('rules take the first line colour and opacity', () => {
        const [block] = voucherStampBlocks(voucherStampLines({ payImmediate: true, payImmediateRepeat: true }));
        expect(block.ruleColor).toBe('#dc2626');
        expect(block.ruleOpacity).toBe(0.16);
    });

    it('nothing to stamp, no blocks', () => {
        expect(voucherStampBlocks([])).toEqual([]);
    });
});
