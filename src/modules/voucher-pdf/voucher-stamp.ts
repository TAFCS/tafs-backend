/**
 * The diagonal stamp printed across an unpaid challan (TAFSD-419, TAFSD-420,
 * TAFSD-652).
 *
 * One stamp for the page, built from flags frozen on the voucher row, so every
 * render path and every reprint agrees. Lines print in this order: PAY
 * IMMEDIATELY, the repeat line, REVISED. A PAID receipt or WAIVED challan
 * carries its own stamp instead: prepareVoucherPdfData() turns these flags off
 * for those renders.
 *
 * TAFSD-652: PAY IMMEDIATELY looks like a rubber stamp, as on the school's
 * sample: serif capitals between a ruled line above and one below. The repeat
 * line sits inside the same rules, so a repeat reads as one sentence:
 * "PAY IMMEDIATELY / TO RETAIN ACCESS TO FACILITIES".
 */
export const PAY_IMMEDIATELY_TEXT = 'PAY IMMEDIATELY';
export const PAY_IMMEDIATELY_REPEAT_TEXT = 'TO RETAIN ACCESS TO FACILITIES';
export const REVISED_TEXT = 'REVISED';

const RED = '#dc2626';
const INDIGO = '#4338ca';

const SERIF_BOLD = 'Times-Bold';
const SANS_BOLD = 'Helvetica-Bold';

export interface VoucherStampLine {
    text: string;
    fontSize: number;
    letterSpacing: number;
    color: string;
    opacity: number;
    fontFamily: string;
    /** Printed between ruled lines. Consecutive ruled lines share one pair of rules. */
    ruled: boolean;
}

/** Consecutive lines that print together; a ruled block gets a line above and below. */
export interface VoucherStampBlock {
    ruled: boolean;
    /** The rules take the first line's colour and opacity. */
    ruleColor: string;
    ruleOpacity: number;
    lines: VoucherStampLine[];
}

export function voucherStampLines(flags: {
    payImmediate?: boolean;
    payImmediateRepeat?: boolean;
    revised?: boolean;
}): VoucherStampLine[] {
    const lines: VoucherStampLine[] = [];
    if (flags.payImmediate) {
        lines.push({ text: PAY_IMMEDIATELY_TEXT, fontSize: 80, letterSpacing: 4, color: RED, opacity: 0.16, fontFamily: SERIF_BOLD, ruled: true });
        // The repeat line only ever escalates a PAY IMMEDIATELY voucher.
        if (flags.payImmediateRepeat) {
            // Darker than the rest: it is the small print a parent must not miss.
            lines.push({ text: PAY_IMMEDIATELY_REPEAT_TEXT, fontSize: 36, letterSpacing: 2, color: RED, opacity: 0.3, fontFamily: SERIF_BOLD, ruled: true });
        }
    }
    if (flags.revised) {
        // Under PAY IMMEDIATELY it is the secondary message; alone it fills the page.
        lines.push(
            lines.length > 0
                ? { text: REVISED_TEXT, fontSize: 56, letterSpacing: 8, color: INDIGO, opacity: 0.16, fontFamily: SANS_BOLD, ruled: false }
                : { text: REVISED_TEXT, fontSize: 110, letterSpacing: 14, color: INDIGO, opacity: 0.16, fontFamily: SANS_BOLD, ruled: false },
        );
    }
    return lines;
}

export function voucherStampBlocks(lines: VoucherStampLine[]): VoucherStampBlock[] {
    const blocks: VoucherStampBlock[] = [];
    for (const line of lines) {
        const last = blocks[blocks.length - 1];
        if (line.ruled && last?.ruled) {
            last.lines.push(line);
        } else {
            blocks.push({ ruled: line.ruled, ruleColor: line.color, ruleOpacity: line.opacity, lines: [line] });
        }
    }
    return blocks;
}
