/**
 * TAFSD-652: sample challans for each diagonal stamp, through the same render code
 * the services use. Made-up student, no database.
 *   npx ts-node --transpile-only scripts/voucher-stamp-samples.ts <outDir>
 */
/* eslint-disable */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { renderVoucherPdf } from '../src/modules/voucher-pdf/render-voucher-pdf';

const OUT = process.argv[2] || path.join(os.tmpdir(), 'voucher-stamp-samples');
fs.mkdirSync(OUT, { recursive: true });

const base = {
    voucherNumber: '15454',
    student: { cc: 7542, classId: 20, fullName: 'Ali Raza', fatherName: 'Raza Ahmed', gender: 'Male', grNumber: 'A-512', className: 'AS', sectionName: 'C' },
    campusName: 'Gulistan-e-Johar Campus', academicYear: '2026-2027', month: 'December',
    issueDate: '2026-11-27', dueDate: '2026-12-08', validityDate: '2026-12-10',
    bank: { name: 'United Bank Limited', title: 'THE AMERICAN FOUNDATION SCHOOL', account: '0000-1234567', iban: 'PK00UNIL0000000001234567', address: 'Gulistan-e-Jauhar, Karachi' },
    feeHeads: [
        { description: 'Monthly Tuition Fee', amount: 18995, netAmount: 18995, feeDate: '2026-10-01' },
        { description: 'Monthly Tuition Fee', amount: 18995, netAmount: 18995, feeDate: '2026-11-01' },
        { description: 'Monthly Tuition Fee', amount: 18995, netAmount: 18995, feeDate: '2026-12-01' },
    ],
    totalAmount: 56985, lateFeeAmount: 1000, reprintFeeAmount: 0,
    generatedByName: 'sample', generatedAt: new Date('2026-11-27T10:00:00Z'),
};

const samples: [string, object][] = [
    ['1 Pay immediately voucher.pdf', { payImmediate: true }],
    ['2 Repeat pay immediately voucher.pdf', { payImmediate: true, payImmediateRepeat: true }],
    ['3 Pay immediately + revised voucher.pdf', { payImmediate: true, revised: true }],
    ['4 Revised voucher.pdf', { revised: true }],
];

(async () => {
    for (const [file, flags] of samples) {
        const buf = await renderVoucherPdf({ ...base, ...flags } as any);
        fs.writeFileSync(path.join(OUT, file), buf);
        console.log(file, buf.length);
    }
})().catch((e) => { console.error(e); process.exit(1); });
