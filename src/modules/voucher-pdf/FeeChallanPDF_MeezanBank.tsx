import React from 'react';
import { Page, Text, View, Document, StyleSheet, Image, Font, Svg, Rect } from '@react-pdf/renderer';
import QRCode from 'qrcode';
import { schoolNameFont } from '../documents/school-font';
import path from 'path';
import fs from 'fs';
import { formatAcademicSessionLabel } from '../../common/utils/academic-labels';

import { voucherStampBlocks, voucherStampLines, type VoucherStampLine } from './voucher-stamp';
const LOGO_PATH = path.join(process.cwd(), 'src', 'assets', 'logo.png');
const LOGO_BUFFER = fs.readFileSync(LOGO_PATH);

// Renders a QR code via react-pdf native SVG — fully synchronous, no data URL needed
const QrCodeView = ({ url, size = 36 }: { url: string; size?: number }) => {
    try {
        const qr = QRCode.create(url, { errorCorrectionLevel: 'L' });
        const moduleCount = qr.modules.size;
        const cellSize = size / moduleCount;
        const data: Uint8Array = qr.modules.data;
        return (
            <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
                <Rect x={0} y={0} width={size} height={size} fill="white" />
                {Array.from(data).map((val, idx) => {
                    if (!val) return null;
                    const x = (idx % moduleCount) * cellSize;
                    const y = Math.floor(idx / moduleCount) * cellSize;
                    return <Rect key={idx} x={x} y={y} width={cellSize} height={cellSize} fill="black" />;
                })}
            </Svg>
        );
    } catch {
        return null as any;
    }
};

// Define styles
const styles = StyleSheet.create({
    page: {
        flexDirection: 'row',
        backgroundColor: '#ffffff',
        paddingHorizontal: 5,
        paddingVertical: 6,
        fontSize: 8,
        fontFamily: 'Helvetica',
    },
    section: {
        flex: 1,
        paddingHorizontal: 7,
        borderRightWidth: 1,
        borderRightColor: '#e4e4e4',
        borderRightStyle: 'dashed',
    },
    lastSection: {
        borderRightWidth: 0,
    },
    copyLabel: {
        position: 'absolute',
        right: 12,
        top: -5,
        backgroundColor: '#000000',
        color: '#ffffff',
        padding: '1px 5px',
        fontSize: 6,
        fontWeight: 'bold',
        borderRadius: 2,
        textTransform: 'uppercase',
    },
    // Centered under the campus name. Sourced from the voucher's own academic
    // year (not "today") so reprints keep the session they were issued for.
    academicSession: {
        fontSize: 6,
        color: '#333333',
        marginTop: 0,
    },
    paidStamp: {
        position: 'absolute',
        top: '35%',
        left: '5%',
        width: '90%',
        textAlign: 'center',
        color: '#16a34a',
        fontSize: 38,
        fontWeight: 'bold',
        opacity: 0.18,
        transform: 'rotate(-35deg)',
        letterSpacing: 4,
        fontFamily: 'Helvetica-Bold',
    },
    // One watermark for the whole page (not per-copy), nested in two boxes to
    // mirror FeeChallanPDF.tsx: the OUTER box stays inside the content area (an
    // oversized absolute box makes react-pdf emit a spurious extra page there;
    // this Page is wrap={false} so it can't here, but the two templates are kept
    // in step), while the INNER box carries the negative padding offsets and the
    // full physical page size so the mark covers the whole sheet.
    payImmediateWatermark: {
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: 595.28 - 6 * 2,
    },
    payImmediateWatermarkInner: {
        position: 'absolute',
        top: -6,
        left: -5,
        width: 841.89,
        height: 595.28,
        alignItems: 'center',
        justifyContent: 'center',
    },
    // TAFSD-419/420: the lines stack, so the box rotates rather than each line.
    voucherStamp: {
        alignItems: 'center',
        transform: 'rotate(-35deg)',
    },
    voucherStampLine: {
        textAlign: 'center',
        fontWeight: 'bold',
    },
    // TAFSD-652: the rubber-stamp rules above and below PAY IMMEDIATELY. Bars, not
    // borders: react-pdf drops the alpha of a border colour and prints it solid.
    voucherStampRule: {
        alignSelf: 'stretch',
        height: 5,
    },
    waivedStamp: {
        textAlign: 'center',
        color: '#0f766e',
        fontSize: 90,
        fontWeight: 'bold',
        opacity: 0.16,
        transform: 'rotate(-35deg)',
        letterSpacing: 10,
        fontFamily: 'Helvetica-Bold',
    },
    header: {
        flexDirection: 'column',
        marginBottom: 3,
        alignItems: 'center',
        textAlign: 'center',
    },
    logo: {
        width: 25,
        height: 25,
        marginBottom: 2,
    },
    schoolInfo: {
        alignItems: 'center',
        marginBottom: 3,
    },
    schoolName: {
        fontSize: 10,
        fontWeight: 'bold',
        color: '#1a1a1a',
        letterSpacing: 0.2,
        // TAFSD-654: space between the school name and the campus / session / bank lines.
        marginBottom: 3,
        // TAFSD-623: the school name prints in the school font.
        ...schoolNameFont('Helvetica-Bold'),
    },
    schoolAddress: {
        fontSize: 6,
        color: '#333333',
        marginTop: 0,
    },
    studentSection: {
        flexDirection: 'column',
        backgroundColor: '#f9f9f9',
        padding: 4,
        borderRadius: 4,
        marginBottom: 4,
        borderWidth: 0.5,
        borderColor: '#efefef',
        gap: 2,
    },
    studentCol: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    label: {
        fontSize: 5,
        textTransform: 'uppercase',
        color: '#333333',
        fontWeight: 'bold',
    },
    value: {
        fontSize: 7,
        fontWeight: 'bold',
        color: '#1a1a1a',
        textTransform: 'uppercase',
    },
    datesSection: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        marginBottom: 3,
        paddingHorizontal: 2,
    },
    dateItem: {
        width: '24%',
    },
    dateLabel: {
        fontSize: 5,
        color: '#333333',
        textTransform: 'uppercase',
        marginBottom: 1,
    },
    dateValue: {
        fontSize: 6.5,
        fontWeight: 'bold',
        color: '#1a1a1a',
    },
    feeTable: {
        width: '100%',
        marginBottom: 3,
    },
    tableHeader: {
        flexDirection: 'row',
        borderBottomWidth: 0.5,
        borderBottomColor: '#333333',
        paddingBottom: 1,
        marginBottom: 1,
    },
    tableRow: {
        flexDirection: 'row',
        paddingVertical: 1,
        borderBottomWidth: 0.3,
        borderBottomColor: '#f0f0f0',
    },
    totalRow: {
        flexDirection: 'row',
        marginTop: 2,
        paddingVertical: 2,
        borderTopWidth: 0.5,
        borderTopColor: '#333333',
    },
    colDesc: { flex: 3, fontSize: 6.5 },
    // A waived head on a mixed voucher — struck through, and tagged so the
    // strikethrough reads as a deliberate write-off rather than a misprint.
    waivedStrike: { textDecoration: 'line-through', color: '#9ca3af' },
    waivedTag: { color: '#16a34a', fontSize: 6.5 },
    colAmount: { flex: 1, textAlign: 'right', fontSize: 6.5 },
    sectionLabelRow: {
        backgroundColor: '#f8fafc',
        paddingVertical: 2,
        paddingHorizontal: 2,
        marginTop: 3,
        marginBottom: 1,
        borderLeftWidth: 2,
        borderLeftColor: '#94a3b8',
        borderLeftStyle: 'solid',
    },
    sectionLabelRowArrear: {
        backgroundColor: '#fffbeb',
        paddingVertical: 2,
        paddingHorizontal: 2,
        marginTop: 3,
        marginBottom: 1,
        borderLeftWidth: 2,
        borderLeftColor: '#f59e0b',
        borderLeftStyle: 'solid',
    },
    sectionLabel: {
        fontSize: 5,
        fontWeight: 'bold',
        color: '#334155',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
    },
    sectionLabelArrear: {
        fontSize: 5,
        fontWeight: 'bold',
        color: '#b45309',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
    },
    instructions: {
        fontSize: 5.5,
        color: '#1a1a1a',
        lineHeight: 1.1,
    },
    bankDetailsRow: {
        flexDirection: 'row',
        marginBottom: 1,
    },
    bankDetailsLabel: {
        width: 70,
        fontSize: 6,
        color: '#333333',
        fontWeight: 'bold',
    },
    bankDetailsValue: {
        flex: 1,
        fontSize: 6.5,
        color: '#1a1a1a',
        fontWeight: 'bold',
    },
    footerContainer: {
        marginTop: 'auto',
        paddingTop: 1,
    },
    stampSignatureRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        marginTop: 1,
        marginBottom: 0.5,
    },
    stampBox: {
        width: 34,
        height: 8,
        borderWidth: 0.5,
        borderColor: '#999999',
        justifyContent: 'center',
        alignItems: 'center',
    },
    stampText: {
        fontSize: 3.8,
        color: '#444444',
        fontWeight: 'bold',
    },
    signatureLineContainer: {
        justifyContent: 'flex-end',
        alignItems: 'center',
    },
    signatureLine: {
        width: 50,
        borderTopWidth: 0.5,
        borderTopColor: '#333333',
        paddingTop: 1,
        alignItems: 'center',
    },
    signatureText: {
        fontSize: 4.2,
        color: '#333333',
        fontWeight: 'bold',
    },
    generatedBy: {
        fontSize: 3.8,
        color: '#555555',
        textAlign: 'left',
        marginTop: 1,
        borderTopWidth: 0.5,
        borderTopColor: '#efefef',
        paddingTop: 0.5,
    },
    bankNoteContainer: {
        backgroundColor: '#f8fafc',
        padding: 4,
        marginBottom: 4,
        borderWidth: 0.5,
        borderColor: '#cbd5e1',
        borderRadius: 2,
    },
    bankNoteLabel: {
        fontSize: 5.5,
        fontWeight: 'bold',
        color: '#1a1a1a',
        marginBottom: 1,
    },
    bankNoteText: {
        fontSize: 5.5,
        color: '#1a1a1a',
        fontWeight: 'bold',
    },
    footer: {
        marginTop: 8,
        flexDirection: 'column',
    },
    signature: {
        borderTopWidth: 0.5,
        borderTopColor: '#cccccc',
        width: 80,
        textAlign: 'center',
        paddingTop: 3,
        fontSize: 7,
        color: '#333333',
        alignSelf: 'flex-end',
        marginTop: 10,
    },
    paymentOptionsTable: {
        width: '100%',
        marginTop: 4,
        borderWidth: 0.5,
        borderColor: '#333333',
    },
    paymentOptionsHeader: {
        padding: 2,
        backgroundColor: '#e2e8f0',
        borderBottomWidth: 0.5,
        borderBottomColor: '#333333',
        fontSize: 5,
        fontWeight: 'bold',
        textAlign: 'center',
    },
    paymentOptionsRow: {
        flexDirection: 'row',
        borderBottomWidth: 0.5,
        borderBottomColor: '#333333',
    },
    paymentOptionsCol1: {
        flex: 1,
        padding: 2,
        borderRightWidth: 0.5,
        borderRightColor: '#333333',
        fontSize: 4.5,
        justifyContent: 'center',
    },
    paymentOptionsCol2: {
        flex: 1.5,
        padding: 2,
        fontSize: 4.5,
    },
    // History Table Styles
    historySection: {
        marginBottom: 8,
    },
    historyTitle: {
        fontSize: 6,
        fontWeight: 'bold',
        color: '#1e293b',
        backgroundColor: '#f1f5f9',
        padding: '2px 4px',
        marginBottom: 3,
        textTransform: 'uppercase',
        borderLeftWidth: 2,
        borderLeftColor: '#334155',
        borderLeftStyle: 'solid',
    },
    historyTable: {
        width: '100%',
    },
    historyTableHeader: {
        flexDirection: 'row',
        borderBottomWidth: 0.5,
        borderBottomColor: '#cbd5e1',
        paddingBottom: 1,
        marginBottom: 1,
        gap: 2,
    },
    historyTableRow: {
        flexDirection: 'row',
        borderBottomWidth: 0.2,
        borderBottomColor: '#e2e8f0',
        paddingVertical: 1,
        gap: 2,
    },
    historyTableCell: {
        fontSize: 4,
        color: '#1e293b',
        flex: 1,
    },
    historyTableHeaderCell: {
        fontSize: 4,
        fontWeight: 'bold',
        color: '#1e293b',
        flex: 1,
    },
});

export interface FeeItem {
    description: string;
    amount: number;        // original (before discount)
    netAmount?: number;    // after discount (if any)
    discount?: number;     // discount amount
    discountLabel?: string;
    isArrear?: boolean;    // true = this row belongs to the ARREARS section
    isSurcharge?: boolean; // true = this row is a surcharge/late fee
    isWaived?: boolean;    // true = permanent write-off; rendered as a green WAIVED credit line, nets to 0
    waivedAmount?: number; // the struck-off charge shown on a waived row
    feeDate?: string;      // underlying fee_date (for ARREAR rows)
}

const formatDateToDDMMYYYY = (dateStr: string) => {
    if (!dateStr || dateStr === 'N/A') return dateStr;
    const parts = dateStr.split('-');
    if (parts.length === 3) {
        return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return dateStr;
};

interface FeeChallanPDFProps {
    student: {
        cc: number | string;
        student_full_name: string;
        gr_number: string;
        campus: string;
        class_id: number;
        section_id?: number;
        className: string;
        sectionName: string;
        grade_and_section: string;
        gender?: string;
        father_name?: string;
        house_name?: string;
        group?: string | null;
    };
    details: {
        month: string;
        academicYear: string;
        issueDate: string;
        dueDate: string;
        validityDate: string;
        applyLateFee: boolean;
        lateFeeAmount?: number;
        voucherNumber: number | string;
        generatedBy: {
            fullName: string;
            timestampStr: string;
        };
        surchargeWaived?: boolean;
        totalSurcharge?: number;
        arrearsLabel?: string;
        bank: {
            name: string;
            title: string;
            account: string;
            branch: string;
            address: string;
            iban: string;
        }
    };
    fees: FeeItem[];
    totalAmount: number;
    showDiscount?: boolean;
    /** When true, a PAID watermark is stamped across each challan copy */
    paidStamp?: boolean;
    /** When true, a diagonal PAY IMMEDIATELY watermark is stamped across each challan copy */
    payImmediate?: boolean;
    /** TAFSD-420/652: add the repeat line (TO RETAIN ACCESS TO FACILITIES) to the stamp */
    payImmediateRepeat?: boolean;
    /** TAFSD-419: add the REVISED line to the stamp */
    revised?: boolean;
    /** When true, a diagonal WAIVED watermark is stamped across the page */
    waived?: boolean;
    siblings?: {
        full_name: string;
        cc: number | string;
        gr_number: string;
        className: string;
        sectionName: string;
        status?: string;
    }[];
    arrearsHistory?: any[];
    installmentsHistory?: any[];
    paymentHistory?: any[];
    /** PDF URL (DigitalOcean Spaces) to encode in the QR code in the history column */
    qrUrl?: string;
}

const ChallanCopy = ({ copyType, student, details, fees, totalAmount, siblings, showDiscount, paidStamp, isLast }: { copyType: string, isLast?: boolean } & FeeChallanPDFProps) => (
    <View style={[styles.section, isLast ? styles.lastSection : {}]}>
        <Text style={styles.copyLabel}>{copyType}</Text>
        {paidStamp && (
            <Text style={styles.paidStamp}>PAID</Text>
        )}

        <View style={styles.header}>
            <Image src={{ data: LOGO_BUFFER, format: 'png' }} style={styles.logo} />
            <View style={styles.schoolInfo}>
                <Text style={styles.schoolName}>THE AMERICAN FOUNDATION SCHOOL</Text>
                <Text style={styles.schoolAddress}>{student.campus || "Main Campus"}</Text>
                <Text style={styles.academicSession}>
                    {formatAcademicSessionLabel(details.academicYear)}
                </Text>
                <Text style={styles.schoolAddress}>{details.bank.name.toUpperCase()}</Text>
                <Text style={styles.schoolAddress}>COLLECTION A/C {details.bank.account}</Text>
            </View>
        </View>

        <View style={styles.studentSection}>
            <View style={styles.studentCol}>
                <View style={{ flex: 1.85, paddingRight: 2 }}>
                    <Text style={styles.label}>Student Name</Text>
                    <Text style={styles.value}>{student.student_full_name ? String(student.student_full_name).toUpperCase() : ''}</Text>
                </View>
                <View style={{ flex: 0.72, paddingRight: 2 }}>
                    <Text style={styles.label}>Gender</Text>
                    <Text style={styles.value}>{student.gender ? String(student.gender).toUpperCase() : 'N/A'}</Text>
                </View>
                <View style={{ flex: 0.72, paddingRight: 2 }}>
                    <Text style={styles.label}>CC#</Text>
                    <Text style={styles.value}>{student.cc}</Text>
                </View>
                <View style={{ flex: 0.95, alignItems: 'flex-end' }}>
                    <Text style={[styles.label, { textAlign: 'right' }]}>Issue Date</Text>
                    <Text style={[styles.value, { textAlign: 'right' }]}>{formatDateToDDMMYYYY(details.issueDate)}</Text>
                </View>
            </View>
            <View style={styles.studentCol}>
                <View style={{ flex: 1.85, paddingRight: 2 }}>
                    <Text style={styles.label}>Father's Name</Text>
                    <Text style={styles.value}>{student.father_name ? String(student.father_name).toUpperCase() : 'N/A'}</Text>
                </View>
                <View style={{ flex: 0.72, paddingRight: 2 }}>
                    <Text style={styles.label}>House</Text>
                    <Text style={styles.value}>{student.house_name ? String(student.house_name).toUpperCase() : 'N/A'}</Text>
                </View>
                <View style={{ flex: 0.72, paddingRight: 2 }}>
                    <Text style={styles.label}>GR#</Text>
                    <Text style={styles.value}>{student.gr_number}</Text>
                </View>
                <View style={{ flex: 0.95, alignItems: 'flex-end' }}>
                    <Text style={[styles.label, { textAlign: 'right', color: '#dc2626' }]}>Due Date</Text>
                    <Text style={[styles.value, { textAlign: 'right', color: '#dc2626', fontSize: 7.2 }]}>{formatDateToDDMMYYYY(details.dueDate)}</Text>
                </View>
            </View>
            <View style={styles.studentCol}>
                <View style={{ flex: 1.85, paddingRight: 2 }}>
                    <Text style={styles.label}>Voucher #</Text>
                    <Text style={styles.value}>{details.voucherNumber}</Text>
                </View>
                <View style={{ flex: 0.72, paddingRight: 2 }}>
                    <Text style={styles.label}>Level</Text>
                    <Text style={styles.value}>{student.className ? String(student.className).toUpperCase() : ''}</Text>
                </View>
                <View style={{ flex: 0.72, paddingRight: 2 }}>
                    <Text style={styles.label}>Section</Text>
                    <Text style={styles.value}>{student.sectionName ? String(student.sectionName).toUpperCase() : ''}</Text>
                </View>
                <View style={{ flex: 0.95, alignItems: 'flex-end' }}>
                    <Text style={[styles.label, { textAlign: 'right', color: '#d97706' }]}>Validity</Text>
                    <Text style={[styles.value, { textAlign: 'right', color: '#d97706' }]}>{formatDateToDDMMYYYY(details.validityDate)}</Text>
                </View>
            </View>
            {/* Month and group on separate full-width lines (same as FeeChallanPDF) so
                full month names never collide with GROUP or wrap/overflow. */}
            <View style={{ marginTop: 2, borderTopWidth: 0.5, borderTopColor: '#efefef', paddingTop: 2, gap: 1.5 }}>
                <View style={{ flexDirection: 'row', gap: 3, alignItems: 'center' }}>
                    <Text style={{ fontSize: 5.5, color: '#333333', fontWeight: 'bold' }}>FOR MONTH(S) OF:</Text>
                    <Text style={{ flex: 1, fontSize: 7, color: '#1a1a1a', fontWeight: 'bold' }} wrap={false}>{details.month}</Text>
                </View>
                {student.group ? (
                    <View style={{ flexDirection: 'row', gap: 3, alignItems: 'center' }}>
                        <Text style={{ fontSize: 5.5, color: '#333333', fontWeight: 'bold' }}>GROUP:</Text>
                        <Text style={{ flex: 1, fontSize: 7, color: '#1a1a1a', fontWeight: 'bold' }} wrap={false}>{String(student.group).toUpperCase()}</Text>
                    </View>
                ) : null}
            </View>
        </View>

            {/* <View style={[styles.studentSection, { backgroundColor: '#f8fafc', borderColor: '#cbd5e1', paddingVertical: 2 }]}>
            <Text style={[styles.value, { textAlign: 'center', fontSize: 7, marginBottom: 1 }]}>Meezan bank limited</Text>
            <Text style={[styles.value, { textAlign: 'center', fontSize: 6, color: '#4b5563', marginBottom: 1 }]}>All meezan bank branches in Pakistan</Text>
            <Text style={[styles.value, { textAlign: 'center', fontSize: 6, color: '#4b5563' }]}>MBL Code: TAFCS</Text>
        </View> */}

            <View style={[styles.feeTable, { marginTop: 4 }]}>
                {(() => {
                    const renderFeeRow = (fee: any, i: string | number) => {
                        const effectiveNet = fee.netAmount ?? fee.amount;
                        const isMTF = fee.description.toLowerCase().includes('tuition');

                        // Waived head on a MIXED voucher: a permanent write-off sitting
                        // among heads that are still payable. Struck through at its
                        // original amount so the reader can see what was written off,
                        // while contributing nothing to the AMOUNT total.
                        // A WHOLLY waived voucher never sets isWaived on its heads (see
                        // wholeVoucherWaived in prepareVoucherPdfData): there every line
                        // prints normally and the diagonal WAIVED stamp does the talking.
                        if (fee.isWaived) {
                            const fmtW = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
                            const w = Number(fee.waivedAmount ?? fee.amount ?? 0);
                            return (
                                <View style={styles.tableRow} key={i}>
                                    <Text style={styles.colDesc}>
                                        <Text style={styles.waivedStrike}>{fee.description}</Text>
                                        <Text style={styles.waivedTag}>{'   WAIVED'}</Text>
                                    </Text>
                                    <Text style={[styles.colAmount, styles.waivedStrike]}>{fmtW(w)}</Text>
                                </View>
                            );
                        }

                        const hasDiscount = showDiscount !== false && Number(fee.discount) > 0;
                        const hasScholarship = showDiscount !== false && Number(fee.scholarship) > 0;
                        const fmt = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 });

                        if (isMTF && (hasDiscount || hasScholarship)) {
                            const amountAfterDiscount = fee.amountAfterDiscount ?? fee.amount;
                            const scholarshipPct = fee.scholarshipPercentage != null ? ` (${fee.scholarshipPercentage}%)` : '';
                            return (
                                <React.Fragment key={i}>
                                    <View style={[styles.tableRow, { borderBottomWidth: 0, paddingBottom: 0.5 }]}>
                                        <Text style={styles.colDesc}>{fee.description}</Text>
                                        <Text style={styles.colAmount}>{fmt(fee.amount)}</Text>
                                    </View>
                                    {hasDiscount && (
                                        <React.Fragment>
                                            <View style={[styles.tableRow, { borderBottomWidth: 0, paddingBottom: 0.5 }]}>
                                                <Text style={[styles.colDesc, { color: '#16a34a' }]}>{`DISCOUNT ON ${fee.description}`}</Text>
                                                <Text style={[styles.colAmount, { color: '#16a34a' }]}>-{fmt(fee.discount)}</Text>
                                            </View>
                                            <View style={hasScholarship ? [styles.tableRow, { borderBottomWidth: 0, paddingBottom: 0.5 }] : styles.tableRow}>
                                                <Text style={[styles.colDesc, { fontWeight: 'bold' }]}>{`${fee.description} AFTER DISCOUNT`}</Text>
                                                <Text style={[styles.colAmount, { fontWeight: 'bold' }]}>{fmt(amountAfterDiscount)}</Text>
                                            </View>
                                        </React.Fragment>
                                    )}
                                    {hasScholarship && (
                                        <React.Fragment>
                                            <View style={[styles.tableRow, { borderBottomWidth: 0, paddingBottom: 0.5 }]}>
                                                <Text style={[styles.colDesc, { color: '#16a34a' }]}>{`SCHOLARSHIP ON ${fee.description}${scholarshipPct}`}</Text>
                                                <Text style={[styles.colAmount, { color: '#16a34a' }]}>-{fmt(fee.scholarship)}</Text>
                                            </View>
                                            <View style={styles.tableRow}>
                                                <Text style={[styles.colDesc, { fontWeight: 'bold' }]}>{`${fee.description} AFTER SCHOLARSHIP`}</Text>
                                                <Text style={[styles.colAmount, { fontWeight: 'bold' }]}>{fmt(effectiveNet)}</Text>
                                            </View>
                                        </React.Fragment>
                                    )}
                                </React.Fragment>
                            );
                        }

                        return (
                            <View key={i} style={styles.tableRow}>
                                <Text style={styles.colDesc}>{fee.description}</Text>
                                <Text style={styles.colAmount}>{fmt(effectiveNet)}</Text>
                            </View>
                        );
                    };

                    return (
                        <>
                            <View style={styles.tableHeader}>
                                <Text style={[styles.colDesc, { fontWeight: 'bold' }]}>Description</Text>
                                <Text style={[styles.colAmount, { fontWeight: 'bold' }]}>Amount</Text>
                            </View>

                            {(() => {
                                const arrearFees = fees.filter(f => f.isArrear && !f.isSurcharge);
                                const currentFees = fees.filter(f => !f.isArrear && !f.isSurcharge);
                                const arrearTotal = arrearFees.reduce((s, f) => s + (f.netAmount || 0), 0);
                                const hasArrearSurcharge = details.totalSurcharge != null && details.totalSurcharge > 0;

                                return (
                                    <>
                                        {arrearFees.length > 0 && (
                                            <View style={styles.tableRow}>
                                                <Text style={[styles.colDesc, { fontWeight: 'bold' }]}>
                                                    {details.arrearsLabel || 'TOTAL ARREARS'}
                                                </Text>
                                                <Text style={[styles.colAmount, { fontWeight: 'bold' }]}>
                                                    {Math.round(arrearTotal).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}
                                                </Text>
                                            </View>
                                        )}
                                        {hasArrearSurcharge && (
                                            <>
                                                <View style={styles.tableRow}>
                                                    <Text style={styles.colDesc}>LATE PAYMENT SURCHARGE</Text>
                                                    <Text style={styles.colAmount}>
                                                        {Math.round(details.totalSurcharge!).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}
                                                    </Text>
                                                </View>
                                                {details.surchargeWaived && (
                                                    <View style={styles.tableRow}>
                                                        <Text style={[styles.colDesc, { color: '#16a34a' }]}>SURCHARGE WAIVED</Text>
                                                        <Text style={[styles.colAmount, { color: '#16a34a' }]}>
                                                            -{Math.round(details.totalSurcharge!).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}
                                                        </Text>
                                                    </View>
                                                )}
                                            </>
                                        )}
                                        {currentFees.map((fee, idx) => renderFeeRow(fee, `c-${idx}`))}
                                    </>
                                );
                            })()}

                            <View style={[styles.totalRow, { borderBottomWidth: 0.5, borderBottomColor: '#333333', paddingBottom: 2, marginTop: 4 }]}>
                                <Text style={[styles.colDesc, { fontWeight: 'bold' }]}>PAYABLE BY DUE DATE</Text>
                                <Text style={[styles.colAmount, { fontWeight: 'bold', fontSize: 8 }]}>
                                    {Math.round(totalAmount).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}
                                </Text>
                            </View>
                        </>
                    );
                })()}

                {details.applyLateFee && (
                    <View style={[styles.tableRow, { borderBottomWidth: 0, marginTop: 2 }]}>
                        <Text style={styles.colDesc}>Late Payment Surcharge</Text>
                        <Text style={styles.colAmount}>{Number(details.lateFeeAmount || 1000).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}</Text>
                    </View>
                )}

                <View style={[styles.totalRow, { marginTop: 0, paddingTop: 2 }]}>
                    <Text style={[styles.colDesc, { fontWeight: 'bold', color: '#e11d48' }]}>PAYABLE AFTER DUE DATE</Text>
                    <Text style={[styles.colAmount, { fontWeight: 'bold', fontSize: 8, color: '#e11d48' }]}>
                        {Math.round(totalAmount + (details.applyLateFee ? (details.lateFeeAmount || 1000) : 0)).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}
                    </Text>
                </View>
            </View>

            <View style={styles.footerContainer}>
                <View style={styles.bankNoteContainer}>
                    <Text style={styles.bankNoteLabel}>NOTE FOR BANK:</Text>
                    <Text style={styles.bankNoteText}>THESE FUNDS ARE INTENDED FOR THE AMERICAN FOUNDATION SCHOOL'S ACCOUNT {details.bank.account} HELD WITH GULISTAN-E-JAUHAR</Text>
                </View>

                <View style={styles.footer}>
                    <Text style={{ fontSize: 5, fontWeight: 'bold', marginBottom: 2 }}>IMPORTANT POLICIES:</Text>
                    <Text style={styles.instructions}>1. ALL ADMISSION AND TUITION FEES ARE STRICTLY NON-REFUNDABLE AND NON-ADJUSTABLE ONCE PAID.</Text>
                    <Text style={styles.instructions}>2. A LATE FEE OF PKR {(details.lateFeeAmount || 1000).toLocaleString()}/- APPLIES TO ALL DEPOSITS MADE AFTER THE DUE DATE; THESE ADDITIONAL PROCEEDS ARE DONATED EXCLUSIVELY FOR CHARITABLE PURPOSES.</Text>
                    <Text style={styles.instructions}>3. A CHARGE OF PKR 100/- WILL BE APPLIED FOR THE ISSUANCE OF ANY DUPLICATE FEE VOUCHER.</Text>
                    <Text style={styles.instructions}>4. PARENTS ARE RESPONSIBLE FOR COLLECTING FEE VOUCHERS FROM THEIR RESPECTIVE CAMPUS IF THEY ARE NOT RECEIVED OR DELIVERED BY THE STUDENT.</Text>
                    <Text style={styles.instructions}>5. STUDENTS WITH FEES REMAINING UNPAID FOR ONE MONTH BEYOND THE DEADLINE WILL BE SUSPENDED FROM ATTENDING CLASSES UNTIL ALL OUTSTANDING DUES ARE CLEARED.</Text>

                    <View style={styles.paymentOptionsTable}>
                        <View style={styles.paymentOptionsHeader}>
                            <Text>PAYMENT OPTIONS (CASH ACCEPTED)</Text>
                        </View>
                        <View style={styles.paymentOptionsRow}>
                            <View style={styles.paymentOptionsCol1}>
                                <Text style={{ fontWeight: 'bold' }}>BANK COUNTERS</Text>
                            </View>
                            <View style={styles.paymentOptionsCol2}>
                                <Text>CASH, MBL CHEQUES, AND PAY ORDERS ARE ACCEPTED AT ALL MBL BRANCHES.</Text>
                            </View>
                        </View>
                        <View style={styles.paymentOptionsRow}>
                            <View style={styles.paymentOptionsCol1}>
                                <Text style={{ fontWeight: 'bold' }}>CMS ONLINE</Text>
                            </View>
                            <View style={styles.paymentOptionsCol2}>
                                <Text>PAY VIA THE CMS ONLINE DEPOSIT MODULE USING CUSTOMER CODE: TAFCS.</Text>
                            </View>
                        </View>
                        <View style={styles.paymentOptionsRow}>
                            <View style={styles.paymentOptionsCol1}>
                                <Text style={{ fontWeight: 'bold' }}>MBL DIGITAL BANKING</Text>
                            </View>
                            <View style={styles.paymentOptionsCol2}>
                                <Text>SELECT "SCHOOL" AS THE BENEFICIARY FROM THE BILLER OPTION VIA MOBILE OR INTERNET BANKING.</Text>
                            </View>
                        </View>
                        <View style={[styles.paymentOptionsRow, { borderBottomWidth: 0 }]}>
                            <View style={styles.paymentOptionsCol1}>
                                <Text style={{ fontWeight: 'bold' }}>OTHER BANKS/DIGITAL CHANNELS</Text>
                            </View>
                            <View style={styles.paymentOptionsCol2}>
                                <Text>PAY VIA THE "1BILL INVOICES" OPTION USING THE 24-DIGIT INVOICE NUMBER.</Text>
                                <Text style={{ fontWeight: 'bold', marginTop: 1 }}>1BILL ID: 1006259110046</Text>
                            </View>
                        </View>
                    </View>

                    <View style={styles.stampSignatureRow}>
                        <View style={styles.stampBox}>
                            <Text style={styles.stampText}>BANK'S STAMP</Text>
                        </View>
                        <View style={styles.signatureLineContainer}>
                            <View style={styles.signatureLine}>
                                <Text style={styles.signatureText}>HEAD OF INSTITUTION</Text>
                            </View>
                        </View>
                    </View>

                    <View style={{ flexDirection: 'row', alignItems: 'flex-end', marginTop: 1, borderTopWidth: 0.5, borderTopColor: '#efefef', paddingTop: 0.5 }}>
                        <Text style={[styles.generatedBy, { flex: 1, marginTop: 0, borderTopWidth: 0, paddingTop: 0, textAlign: 'left' }]}>
                            GENERATED BY {details.generatedBy.fullName} · {details.generatedBy.timestampStr}
                        </Text>
                    </View>
                </View>
            </View>
        </View>
        );

/**
 * The one diagonal stamp for the page (TAFSD-419/420). It must render after the
 * challan content: react-pdf has no z-index, so document order decides what sits
 * on top. Nested the same way as the WAIVED watermark so it can't force a blank
 * second page. Not `fixed`: it belongs to page 1 only.
 */
const VoucherStamp = ({ lines }: { lines: VoucherStampLine[] }) =>
    lines.length === 0 ? null : (
        <View style={styles.payImmediateWatermark}>
            <View style={styles.payImmediateWatermarkInner}>
                <View style={styles.voucherStamp}>
                    {voucherStampBlocks(lines).map((block) => (
                        <View key={block.lines[0].text} style={{ alignItems: 'center' }}>
                            {block.ruled && <View style={[styles.voucherStampRule, { backgroundColor: block.ruleColor, opacity: block.ruleOpacity, marginBottom: 4 }]} />}
                            {block.lines.map((line) => (
                                <Text
                                    key={line.text}
                                    style={[styles.voucherStampLine, { fontFamily: line.fontFamily, fontSize: line.fontSize, letterSpacing: line.letterSpacing, color: line.color, opacity: line.opacity }]}
                                >
                                    {line.text}
                                </Text>
                            ))}
                            {block.ruled && <View style={[styles.voucherStampRule, { backgroundColor: block.ruleColor, opacity: block.ruleOpacity, marginTop: 2 }]} />}
                        </View>
                    ))}
                </View>
            </View>
        </View>
    );

        export const FeeChallanPDF = ({student, details, fees, totalAmount, siblings, showDiscount, paidStamp, payImmediate, payImmediateRepeat, revised, waived, arrearsHistory, installmentsHistory, paymentHistory, qrUrl}: FeeChallanPDFProps) => (
        <Document>
            <Page size={[841.89, 595.28]} wrap={false} style={styles.page}>
                {/* Left 85% for the 3 Challan Copies */}
                <View style={{ width: '85%', flexDirection: 'row' }}>
                    <ChallanCopy copyType="Bank Copy" student={student} details={details} fees={fees} totalAmount={totalAmount} showDiscount={showDiscount} paidStamp={paidStamp} siblings={siblings} />
                    <ChallanCopy copyType="School Copy" student={student} details={details} fees={fees} totalAmount={totalAmount} showDiscount={showDiscount} paidStamp={paidStamp} siblings={siblings} />
                    <ChallanCopy copyType="Student Copy" student={student} details={details} fees={fees} totalAmount={totalAmount} showDiscount={showDiscount} paidStamp={paidStamp} siblings={siblings} isLast={true} />
                </View>

                {/* Right 15% for the 4th Column - History & Metadata */}
                <View style={{ width: '15%', paddingLeft: 8, borderLeftWidth: 1, borderLeftColor: '#e4e4e4', borderLeftStyle: 'solid', flexDirection: 'column', height: '100%' }}>

                    {/* ARREAR'S HISTORY */}
                    <View style={styles.historySection}>
                        <Text style={styles.historyTitle}>ARREAR'S HISTORY</Text>
                        <View style={styles.historyTable}>
                            <View style={styles.historyTableHeader}>
                                <Text style={styles.historyTableHeaderCell}>MONTH</Text>
                                <Text style={[styles.historyTableHeaderCell, { flex: 2 }]}>FEE</Text>
                                <Text style={[styles.historyTableHeaderCell, { textAlign: 'right' }]}>AMT</Text>
                            </View>
                            {arrearsHistory && arrearsHistory.length > 0 ? (() => {
                                const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
                                // `monthLabel` is resolved by prepareVoucherPdfData, which knows the
                                // term each head was written under (student_fees.term_start_month).
                                // This component only ever saw the student's *current* class, so it
                                // could not label a head billed before a move between term systems.
                                // The date fallback is for legacy rows with no month/year.
                                const getMonthLabel = (r: any) => {
                                    if (r.monthLabel) return r.monthLabel;
                                    const [y, m] = r.date.split('-');
                                    return `${MONTHS_SHORT[parseInt(m) - 1].toUpperCase()} ${y.slice(-2)}`;
                                };
                                let runningTotal = 0;
                                return (
                                    <>
                                        {arrearsHistory.map((a: any, idx: number) => {
                                            const amt = parseFloat(String(a.amount).replace(/,/g, '')) || 0;
                                            runningTotal += amt;
                                            return (
                                                <View key={idx} style={styles.historyTableRow}>
                                                    <Text style={styles.historyTableCell}>{getMonthLabel(a)}</Text>
                                                    <Text style={[styles.historyTableCell, { flex: 2 }]}>{a.head}</Text>
                                                    <Text style={[styles.historyTableCell, { textAlign: 'right' }]}>{amt.toLocaleString()}</Text>
                                                </View>
                                            );
                                        })}
                                        <View style={{ flexDirection: 'row', backgroundColor: '#1e293b', paddingHorizontal: 2, paddingVertical: 1.5, marginTop: 1 }}>
                                            <Text style={[styles.historyTableCell, { fontWeight: 'bold', color: '#ffffff', flex: 3 }]}>TOTAL OUTSTANDING</Text>
                                            <Text style={[styles.historyTableCell, { fontWeight: 'bold', color: '#ffffff', textAlign: 'right' }]}>
                                                {runningTotal.toLocaleString()}
                                            </Text>
                                        </View>
                                    </>
                                );
                            })() : (
                                <View style={styles.historyTableRow}>
                                    <Text style={styles.historyTableCell}>-</Text>
                                    <Text style={[styles.historyTableCell, { flex: 2 }]}>-</Text>
                                    <Text style={[styles.historyTableCell, { textAlign: 'right' }]}>-</Text>
                                </View>
                            )}
                        </View>
                    </View>

                    {/* PAYMENT HISTORY */}
                    <View style={styles.historySection}>
                        <Text style={styles.historyTitle}>PAYMENT HISTORY</Text>
                        <View style={styles.historyTable}>
                            <View style={styles.historyTableHeader}>
                                <Text style={styles.historyTableHeaderCell}>DATE</Text>
                                <Text style={[styles.historyTableHeaderCell, { flex: 2 }]}>HEAD</Text>
                                <Text style={[styles.historyTableHeaderCell, { textAlign: 'right' }]}>AMOUNT</Text>
                            </View>
                            {paymentHistory && paymentHistory.length > 0 ? (
                                <>
                                    {paymentHistory.map((p: any, idx: number) => (
                                        <View key={idx} style={styles.historyTableRow}>
                                            <Text style={styles.historyTableCell}>{(() => {
                                                const [y, m, d] = String(p.date || '').split('-');
                                                return y && m && d ? `${d}/${m}/${y}` : (p.date || 'N/A');
                                            })()}</Text>
                                            <Text style={[styles.historyTableCell, { flex: 2 }, p.isDiscount ? { color: '#16a34a' } : {}]}>{p.head || '-'}</Text>
                                            <Text style={[styles.historyTableCell, { textAlign: 'right' }, p.isDiscount ? { color: '#16a34a' } : {}]}>{p.amount || '0'}</Text>
                                        </View>
                                    ))}
                                    <View style={{ flexDirection: 'row', backgroundColor: '#1e293b', paddingHorizontal: 2, paddingVertical: 1.5, marginTop: 1 }}>
                                        <Text style={[styles.historyTableCell, { fontWeight: 'bold', color: '#ffffff', flex: 3 }]}>TOTAL PAID</Text>
                                        <Text style={[styles.historyTableCell, { fontWeight: 'bold', color: '#ffffff', textAlign: 'right' }]}>{paymentHistory[paymentHistory.length - 1]?.totalAmount || '0'}</Text>
                                    </View>
                                </>
                            ) : (
                                <View style={styles.historyTableRow}>
                                    <Text style={styles.historyTableCell}>-</Text>
                                    <Text style={[styles.historyTableCell, { flex: 2 }]}>-</Text>
                                    <Text style={[styles.historyTableCell, { textAlign: 'right' }]}>-</Text>
                                </View>
                            )}
                        </View>
                    </View>

                    {/* INSTALLMENTS PLAN */}
                    <View style={styles.historySection}>
                        <Text style={styles.historyTitle}>INSTALLMENTS PLAN</Text>
                        <View style={styles.historyTable}>
                            <View style={styles.historyTableHeader}>
                                <Text style={[styles.historyTableHeaderCell, { flex: 1.2 }]}>MONTH</Text>
                                <Text style={[styles.historyTableHeaderCell, { flex: 2 }]}>HEAD</Text>
                                <Text style={[styles.historyTableHeaderCell, { flex: 1, textAlign: 'right' }]}>AMOUNT</Text>
                                <Text style={[styles.historyTableHeaderCell, { flex: 0.8, textAlign: 'right' }]}>STATUS</Text>
                            </View>
                            {installmentsHistory && installmentsHistory.length > 0 ? (() => {
                                const planTotal = installmentsHistory.reduce((s: number, i: any) => s + Number(i.amount || 0), 0);
                                return (
                                    <>
                                        {installmentsHistory.map((inst: any, idx: number) => (
                                            <View key={idx} style={styles.historyTableRow}>
                                                <Text style={[styles.historyTableCell, { flex: 1.2 }]}>{inst.month}</Text>
                                                <Text style={[styles.historyTableCell, { flex: 2 }]}>{inst.head}</Text>
                                                <Text style={[styles.historyTableCell, { flex: 1, textAlign: 'right' }]}>
                                                    {Number(inst.amount || 0).toLocaleString()}
                                                </Text>
                                                <Text style={[styles.historyTableCell, { flex: 0.8, textAlign: 'right', color: inst.status === 'PAID' ? '#16a34a' : inst.status === 'WAIVED' ? '#0f766e' : '#dc2626' }]}>
                                                    {inst.status}
                                                </Text>
                                            </View>
                                        ))}
                                        <View style={{ flexDirection: 'row', backgroundColor: '#1e293b', paddingHorizontal: 2, paddingVertical: 1.5, marginTop: 1 }}>
                                            <Text style={[styles.historyTableCell, { fontWeight: 'bold', color: '#ffffff', flex: 3.2 }]}>TOTAL</Text>
                                            <Text style={[styles.historyTableCell, { fontWeight: 'bold', color: '#ffffff', textAlign: 'right', flex: 0.8 }]}>
                                                {planTotal.toLocaleString()}
                                            </Text>
                                        </View>
                                    </>
                                );
                            })() : (
                                <View style={styles.historyTableRow}>
                                    <Text style={[styles.historyTableCell, { flex: 1.2 }]}>-</Text>
                                    <Text style={[styles.historyTableCell, { flex: 2 }]}>-</Text>
                                    <Text style={[styles.historyTableCell, { flex: 1, textAlign: 'right' }]}>-</Text>
                                    <Text style={[styles.historyTableCell, { flex: 0.8, textAlign: 'right' }]}>-</Text>
                                </View>
                            )}
                        </View>
                    </View>

                    {/* SIBLINGS Section */}
                    <View style={styles.historySection}>
                        <Text style={styles.historyTitle}>SIBLINGS</Text>
                        <View style={styles.historyTable}>
                            <View style={styles.historyTableHeader}>
                                <Text style={styles.historyTableHeaderCell}>CC</Text>
                                <Text style={styles.historyTableHeaderCell}>GR</Text>
                                <Text style={styles.historyTableHeaderCell}>LVL</Text>
                                <Text style={[styles.historyTableHeaderCell, { flex: 2.2 }]}>NAME</Text>
                                <Text style={styles.historyTableHeaderCell}>STATUS</Text>
                            </View>
                            {siblings && siblings.length > 0 ? (
                                siblings.map((s, idx) => (
                                    <View key={idx} style={styles.historyTableRow}>
                                        <Text style={styles.historyTableCell}>{s.cc}</Text>
                                        <Text style={styles.historyTableCell}>{s.gr_number}</Text>
                                        <Text style={styles.historyTableCell}>{s.className ? String(s.className).toUpperCase() : ''}</Text>
                                        <Text style={[styles.historyTableCell, { flex: 2.2 }]}>{s.full_name ? String(s.full_name).toUpperCase() : ''}</Text>
                                        <Text style={styles.historyTableCell}>{(s.status || 'Active').toUpperCase()}</Text>
                                    </View>
                                ))
                            ) : (
                                <View style={styles.historyTableRow}>
                                    <Text style={[styles.historyTableCell, { textAlign: 'center', flex: 1, fontStyle: 'italic', fontSize: 3.5 }]}>No siblings</Text>
                                </View>
                            )}
                        </View>
                    </View>

                    {/* QR CODE — scans directly to the challan PDF */}
                    {qrUrl && (
                        <View style={{ marginTop: 'auto', alignItems: 'center', paddingTop: 6, borderTopWidth: 0.5, borderTopColor: '#e2e8f0' }}>
                            <QrCodeView url={qrUrl} size={52} />
                            <Text style={{ fontSize: 4, color: '#334155', marginTop: 2, textAlign: 'center', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: 0.3 }}>Scan to open PDF</Text>
                        </View>
                    )}
                </View>

                {/* One PAY IMMEDIATELY watermark across the entire physical page (not per-copy).
                Rendered LAST, so it paints on top of everything — react-pdf has no z-index and
                stacks purely in document order. */}
                <VoucherStamp lines={voucherStampLines({ payImmediate, payImmediateRepeat, revised })} />

                {waived && (
                    <View style={styles.payImmediateWatermark}>
                        <View style={styles.payImmediateWatermarkInner}>
                            <Text style={styles.waivedStamp}>WAIVED</Text>
                        </View>
                    </View>
                )}
            </Page>
        </Document>
        );
