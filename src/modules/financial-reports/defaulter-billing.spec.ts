import * as ExcelJS from 'exceljs';
import { FinancialReportsService } from './financial-reports.service';
import { totalMonthsUnpaid, type DefaulterBilling } from './defaulter-core';

// TAFSD-764: vouchers are no longer generated for students who haven't paid,
// so the report shows when each was last billed, what is due but not billed,
// and every unpaid month together.

const billing = (b: Partial<DefaulterBilling>): DefaulterBilling => ({
  last_billed_month: '2026-11',
  current_unpaid: false,
  billed_unpaid_months: [],
  not_billed_months: [],
  not_billed_amount: 0,
  ...b,
});

describe('totalMonthsUnpaid (TAFSD-764)', () => {
  it('Dec voucher, Dec unpaid: 1', () => {
    expect(totalMonthsUnpaid(0, billing({ last_billed_month: '2026-12', billed_unpaid_months: ['2026-12'] }))).toBe(1);
  });

  it('Nov voucher unpaid, Dec held back: 2', () => {
    expect(totalMonthsUnpaid(0, billing({ billed_unpaid_months: ['2026-11'], not_billed_months: ['2026-12'] }))).toBe(2);
  });

  it('Nov voucher carrying Oct arrears, Dec held back: 3', () => {
    expect(totalMonthsUnpaid(1, billing({ billed_unpaid_months: ['2026-11'], not_billed_months: ['2026-12'] }))).toBe(3);
  });

  it('a month partly billed (split balance head) and partly not is one month', () => {
    expect(totalMonthsUnpaid(0, billing({ billed_unpaid_months: ['2026-12'], not_billed_months: ['2026-12'] }))).toBe(1);
  });

  it('a balance voucher holding only a future head: 0', () => {
    expect(totalMonthsUnpaid(0, billing({ last_billed_month: '2026-12' }))).toBe(0);
  });

  it('no voucher on or before as_of: months_behind alone', () => {
    expect(totalMonthsUnpaid(2, undefined)).toBe(2);
  });
});

const NOV = 2026 * 12 + 10;
const DEC = 2026 * 12 + 11;

function build() {
  const service = new FinancialReportsService({} as any, {} as any, {} as any);
  const s = service as any;
  s.loadDefaulterOwedMonths = jest.fn(
    async () =>
      new Map([
        [101, new Map([[DEC, { owed: 15000, partial: false, heads: [{ name: 'Tuition', owed: 15000, partial: false }] }]])],
        [102, new Map([[NOV, { owed: 15000, partial: false, heads: [{ name: 'Tuition', owed: 15000, partial: false }] }]])],
      ]),
  );
  s.loadSiblingGrNumbers = jest.fn(async () => new Map());
  s.loadDefaulterContacts = jest.fn(async () => new Map());
  s.loadDefaulterFilterNames = jest.fn(async () => ({ campuses: [], classes: [], sections: [], segments: [] }));
  const base = {
    campus: 'Gulistan-e-Johar Campus', campus_code: 'GEJ', class_id: 16, class_name: 'VII', section: 'A',
    student_status: 'ENROLLED', category: 'EXPIRING',
  };
  const items = [
    { ...base, cc: 101, gr_number: '101', student_name: 'S101', last_billed_month: '2026-12', last_billed_label: 'Dec 26',
      not_billed_labels: [], not_billed_amount: 0, months_unpaid_total: 1 },
    { ...base, cc: 102, gr_number: '102', student_name: 'S102', last_billed_month: '2026-11', last_billed_label: 'Nov 26',
      not_billed_labels: ['Dec 26'], not_billed_amount: 15000, months_unpaid_total: 2 },
  ];
  return (query: Record<string, unknown>) =>
    s.buildDefaultersStudentReport(items, '2026-12-15', { strip_months: 2, ...query }, 'x');
}

async function sheetOf(file: { buffer: Buffer }) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(file.buffer as any);
  const ws = wb.worksheets[0];
  let hdr = 1;
  while (ws.getCell(hdr, 1).value !== 'S#' && hdr < 40) hdr++;
  const row = (r: number) => (ws.getRow(r).values as unknown[]).slice(1);
  const texts: string[] = [];
  ws.eachRow((r) => r.eachCell((c) => texts.push(String(c.value ?? ''))));
  return { hdr, row, texts };
}

describe('defaulters export: billing columns (TAFSD-764)', () => {
  it('leaves the standard sheet without them when no columns are picked', async () => {
    const { hdr, row } = await sheetOf(await build()({ format: 'xlsx' }));
    expect(row(hdr)).not.toContain('LAST BILLED');
    expect(row(hdr)).not.toContain('NOT BILLED YET');
    expect(row(hdr)).not.toContain('MONTHS UNPAID');
  });

  it('notes months not billed yet in REMARKS on the standard sheet', async () => {
    const { hdr, row } = await sheetOf(await build()({ format: 'xlsx' }));
    const remarksAt = row(hdr).indexOf('REMARKS');
    expect(String(row(hdr + 2)[remarksAt])).toContain('NOT BILLED YET: DEC 26');
    expect(String(row(hdr + 1)[remarksAt] ?? '')).not.toContain('NOT BILLED YET');
  });

  it('writes the picked billing columns', async () => {
    const { hdr, row } = await sheetOf(
      await build()({ format: 'xlsx', columns: ['sno', 'name', 'last_billed', 'not_billed', 'months_unpaid', 'amount'] }),
    );
    expect(row(hdr)).toEqual(['S#', 'STUDENT NAME', 'LAST BILLED', 'NOT BILLED YET', 'MONTHS UNPAID', 'DEFAULTING AMOUNT']);
    expect(row(hdr + 1)).toEqual([1, 'S101', 'DEC 26', undefined, 1, 15000]);
    expect(row(hdr + 2)).toEqual([2, 'S102', 'NOV 26', 'DEC 26 (15000)', 2, 15000]);
  });

  it('groups by last billed month, held back longest first', async () => {
    const { texts } = await sheetOf(await build()({ format: 'xlsx', group_by: 'last_billed' }));
    const nov = texts.indexOf('LAST BILLED NOV 26 · 1 STUDENT');
    const dec = texts.indexOf('LAST BILLED DEC 26 · 1 STUDENT');
    expect(nov).toBeGreaterThan(-1);
    expect(dec).toBeGreaterThan(nov);
  });

  it('CSV carries the same columns', async () => {
    const file = await build()({ format: 'csv', columns: ['cc', 'last_billed', 'not_billed', 'months_unpaid'] });
    const [header, , second] = file.buffer.toString('utf8').replace('﻿', '').split('\n');
    expect(header).toBe('Campus,C.C.,Last Billed,Not Billed Yet,Months Unpaid');
    expect(second).toContain('102,NOV 26,DEC 26 (15000),2');
  });
});
