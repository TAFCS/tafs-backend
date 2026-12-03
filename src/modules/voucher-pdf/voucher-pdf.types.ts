export interface VoucherPdfData {
    voucherNumber: string;
    student: {
        cc: number;
        classId: number;
        fullName: string;
        fatherName: string;
        gender: string;
        grNumber: string;
        className: string;
        sectionName: string;
        houseName?: string;
        group?: string | null;
    };
    siblings?: Array<{
        cc: number;
        fullName: string;
        grNumber: string;
        className: string;
        sectionName: string;
    }>;
    campusName: string;
    academicYear: string;
    month: string;
    issueDate: string;
    dueDate: string;
    validityDate: string;
    bank: {
        name: string;
        title: string;
        account: string;
        iban: string;
        address: string;
    };
    feeHeads: Array<{
        description: string;
        amount: number;
        discount?: number;
        amountAfterDiscount?: number;
        scholarship?: number;
        scholarshipPercentage?: number | null;
        netAmount: number;
        discountLabel?: string;
        isArrear?: boolean;
        feeDate?: string;
        /**
         * True when this head is a permanent write-off (student_fees.status =
         * 'WAIVED' / voucher_heads.waived). It rides on the voucher for the
         * record only: nothing is payable, so `netAmount` is 0 and it is not in
         * `totalAmount`. `waivedAmount` is the struck-off figure, shown as a
         * green "WAIVED" credit line by the challan components.
         */
        isWaived?: boolean;
        waivedAmount?: number;
    }>;
    totalAmount: number;
    lateFeeAmount: number;
    reprintFeeAmount: number;
    generatedByName?: string;
    /** Stamp recorded when the voucher was first generated � used for the PDF footer. */
    generatedAt?: Date | string;
    /** When true, overlay a PAID stamp on all three challan copies */
    paidStamp?: boolean;
    /** When true, overlay a diagonal PAY IMMEDIATELY watermark on all three challan copies */
    payImmediate?: boolean;
    /** TAFSD-420: add the repeat line (TO RETAIN ACCESS TO FACILITIES). Only ever set with payImmediate. */
    payImmediateRepeat?: boolean;
    /** TAFSD-419: add the REVISED line to the diagonal stamp */
    revised?: boolean;
    /** When true, overlay a diagonal WAIVED watermark — the whole voucher was written off */
    waived?: boolean;
    /** When false, hide the discount column. Default: true */
    showDiscount?: boolean;
    /** Portal URL to encode in QR code on each challan copy */
    qrUrl?: string;
    /** Rows shown in the ARREAR'S HISTORY sidebar column */
    arrearsHistory?: Array<{
        date: string;
        head: string;
        amount: string;
        totalAmount: string;
        target_month?: number;
        academic_year?: string;
        /**
         * Rendered month+year, e.g. "JUN 26". Resolved server-side because only
         * prepareVoucherPdfData knows the term each head was written under; the
         * PDF components can see the student's current class at best. Null when
         * the row carries no month � the components fall back to `date`.
         */
        monthLabel?: string | null;
    }>;
    surchargeWaived?: boolean;
    totalSurcharge?: number;
    /** Consolidated month-range label, e.g. "ARREARS (AUGUST 25 – OCTOBER 25)" */
    arrearsLabel?: string;
    installmentsHistory?: Array<{ head: string; month: string; amount: number; status: string }>;
    /**
     * Rows for the "PAYMENT HISTORY (LAST 3 PAYMENTS)" sidebar column — one row per
     * deposit, plus an optional `isDiscount` green sub-row beneath a deposit that had
     * a discount credited alongside it. `totalAmount` on the last row is the total.
     */
    paymentHistory?: Array<{ date: string; head: string; amount: string; totalAmount: string; payment_method?: string | null; isDiscount?: boolean }>;
    /** Heading for that column, e.g. "PAYMENT HISTORY (LAST 3 PAYMENTS)" (fewer when < 3). */
    paymentHistoryTitle?: string;
}
