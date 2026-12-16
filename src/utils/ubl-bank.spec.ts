import { isUblBank, ubl1BillPrintedConsumerNumber, voucherNumberFor } from './ubl.util';

/**
 * TAFSD-715: a voucher issued with the UBL bank account prints in UBL's layout.
 * The layout switches on the bank name, so the bank row's name must be recognised.
 */
describe('UBL bank account', () => {
  it.each(['United Bank Limited (UBL)', 'UBL', 'united bank limited'])('recognises %s as UBL', (name) => {
    expect(isUblBank(name)).toBe(true);
  });

  it.each(['Meezan Bank', 'BANK AL HABIB'])('does not treat %s as UBL', (name) => {
    expect(isUblBank(name)).toBe(false);
  });

  it('numbers a UBL voucher by its plain id', () => {
    expect(voucherNumberFor(15433, new Date('2026-12-01'), 'United Bank Limited (UBL)')).toBe('15433');
  });
});

describe('ubl1BillPrintedConsumerNumber', () => {
  const saved = process.env.UBL_1BILL_PREFIX;
  afterEach(() => {
    if (saved === undefined) delete process.env.UBL_1BILL_PREFIX;
    else process.env.UBL_1BILL_PREFIX = saved;
  });

  it('prints the full number with the prefix UBL issued (TAFSD-773)', () => {
    delete process.env.UBL_1BILL_PREFIX;
    expect(ubl1BillPrintedConsumerNumber(5006)).toBe('111001226505006');
  });

  it('prints the real number once UBL_1BILL_PREFIX is set', () => {
    process.env.UBL_1BILL_PREFIX = '1234567890';
    expect(ubl1BillPrintedConsumerNumber(5006)).toBe('123456789005006');
  });
});
