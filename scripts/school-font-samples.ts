/**
 * TAFSD-623: sample PDFs of every backend document whose school name now prints in
 * the school font, through the same render code the services use. Made-up people,
 * no database.
 *   npx ts-node --transpile-only scripts/school-font-samples.ts <outDir>
 */
/* eslint-disable */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import React from 'react';
import ExcelJS from 'exceljs';
import { renderToBuffer } from '@react-pdf/renderer';
import { renderVoucherPdf } from '../src/modules/voucher-pdf/render-voucher-pdf';
import { renderEcVoucherPdf } from '../src/modules/voucher-pdf/render-ec-voucher-pdf';
import { PayslipPDF } from '../src/modules/hr/payroll/payslip-pdf/PayslipPDF';
import { DepositSlipPDF } from '../src/modules/unconfirmed-admissions/DepositSlipPDF';
import { TransferOrderPDF } from '../src/modules/transfers/TransferOrderPDF';
import { writeTitleBlock } from '../src/modules/financial-reports/school-sheet-common';
import { workbookToPdf } from '../src/modules/financial-reports/sheet-pdf';

const OUT = process.argv[2] || path.join(os.tmpdir(), 'school-font-samples');
fs.mkdirSync(OUT, { recursive: true });
const save = (name: string, buf: Buffer) => { fs.writeFileSync(path.join(OUT, name), buf); console.log(name, buf.length); };

const bank = { name: 'United Bank Limited', title: 'THE AMERICAN FOUNDATION SCHOOL', account: '0000-1234567', iban: 'PK00UNIL0000000001234567', address: 'Gulistan-e-Jauhar, Karachi' };

async function main() {
    save('voucher.pdf', await renderVoucherPdf({
        voucherNumber: '15454',
        student: { cc: 7542, classId: 20, fullName: 'Ali Raza', fatherName: 'Raza Ahmed', gender: 'Male', grNumber: 'A-512', className: 'AS', sectionName: 'C' },
        campusName: 'Gulistan-e-Johar Campus', academicYear: '2026-2027', month: 'December',
        issueDate: '2026-11-27', dueDate: '2026-12-08', validityDate: '2026-12-10', bank,
        feeHeads: [{ description: 'Monthly Tuition Fee', amount: 18995, netAmount: 18995, feeDate: '2026-12-01' }],
        totalAmount: 18995, lateFeeAmount: 1500, reprintFeeAmount: 0,
        generatedByName: 'sample', generatedAt: new Date('2026-11-27T10:00:00Z'),
    } as any));
    save('ec-voucher.pdf', await renderEcVoucherPdf({
        voucherNumber: 'EC-101', student: { cc: 7542, fullName: 'Ali Raza', fatherName: 'Raza Ahmed', gender: 'Male', grNumber: 'A-512', className: 'AS', sectionName: 'C', houseName: '' },
        campusName: 'Gulistan-e-Johar Campus', academicYear: '2026-2027', monthsLabel: 'December 2026', issueDate: '2026-11-27', expiryDate: '2026-12-10', bank,
        lines: [{ description: 'Swimming', amount: 4000 }], totalAmount: 4000, amountPaid: 0, amountWaived: 0, balance: 4000, stamp: null,
        otherOpenVouchers: [], payments: [], siblings: [], generatedByName: 'sample', generatedAt: '2026-11-27T10:00:00Z',
    } as any));
    save('payslip.pdf', await renderToBuffer(React.createElement(PayslipPDF as any, {
        employee: { fullName: 'Sara Khan', employeeCode: '0512', jobTitle: 'Teacher', campusName: 'Gulistan-e-Johar Campus' },
        period: { start: '2026-11-01', end: '2026-11-30' },
        attendance: { scheduledWorkingDays: 22, presentDays: 21, lateDays: 1, halfDays: 0, absentDays: 1, excusedDays: 0, unpaidLeaveDays: 0, totalBreakMinutes: 0, totalLateMinutes: 12 },
        pay: { monthlyPay: 60000, dailyRate: 2727, absenceDeduction: 2727, halfDayDeduction: 0, lateDeduction: 0, breakDeduction: 0, sandwichDeduction: 0, afterLeavingDeduction: 0, consecutiveLateDeduction: 0, eobiDeduction: 370, incomeTaxDeduction: 0, securityDepositDeduction: 0, loanDeduction: 0, totalDeductions: 3097, netPay: 56903 },
        netPaid: 56903, settledAt: '2026-11-30', generatedByName: 'sample',
    }) as any));
    save('deposit-slip.pdf', await renderToBuffer(React.createElement(DepositSlipPDF as any, { data: {
        cc: 9001, fullName: 'Hamza Ali', dateOfBirth: '2015-04-02', age: '11', gender: 'Male', campusName: 'Gulistan-e-Johar Campus', academicSystem: 'Cambridge', requestedGrade: 'VI',
        depositAmount: '25,000', guardians: [{ name: 'Ali Raza', relation: 'Father', cnic: '42101-0000000-1' }], createdBy: 'sample', createdAt: '2026-11-30',
    } }) as any));
    save('transfer-order.pdf', await renderToBuffer(React.createElement(TransferOrderPDF as any, { data: {
        day: 'MONDAY', date: '30 NOVEMBER 2026', cc: 7542, gr_number: 'A-512', campus_name: 'GULISTAN-E-JOHAR', full_name: 'ALI RAZA', father_name: 'RAZA AHMED',
        class_name: 'AS', section_name: 'C', transfer_from: 'O LEVEL', transfer_to: 'A LEVEL', date_of_transfer: '30 NOVEMBER 2026',
    } }) as any));

    // The defaulters sheet's title block, as Excel and as its PDF.
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('GEJ');
    for (let c = 1; c <= 8; c++) ws.getColumn(c).width = 14;
    const line = writeTitleBlock(ws, 8, 1, { school: 'THE AMERICAN FOUNDATION SCHOOL FOR A LEVEL STUDIES', title: "AT A GLANCE CONSOLIDATED DEFAULTERS' LIST", campus: 'GULISTAN-E-JOHAR CAMPUS', session: 'SESSION 2026–2027' });
    ws.getRow(line + 1).values = ['CC', 'NAME', 'CLASS', 'SEP', 'OCT', 'NOV', 'DEC', 'TOTAL'];
    ws.getRow(line + 2).values = [7542, 'ALI RAZA', 'AS', 18995, 18995, 0, 18995, 56985];
    save('defaulters-sheet.xlsx', Buffer.from(await wb.xlsx.writeBuffer()));
    save('defaulters-sheet.pdf', await (workbookToPdf as any)(wb, 'A4', 'Defaulters'));
}
main().catch((e) => { console.error(e); process.exit(1); });
