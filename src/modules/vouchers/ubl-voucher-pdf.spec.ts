jest.mock('../voucher-pdf/voucher-pdf.service', () => ({
  VoucherPdfService: class {},
}));

import { BadRequestException } from '@nestjs/common';
import { VouchersService } from './vouchers.service';
import { UBL_VOUCHER_BANK, ubl1BillPrintedConsumerNumber } from '../../utils/ubl.util';

/**
 * TAFSD-715: the UBL copy of a voucher. Same voucher, UBL's printout; it must
 * never touch the voucher row or its normal / frozen PDF columns.
 */
describe('VouchersService.generateUblPdf', () => {
  const build = (voucherRow: any) => {
    const prisma: any = {
      vouchers: {
        findUnique: jest.fn().mockResolvedValue(voucherRow),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    const storage: any = {
      upload: jest.fn().mockResolvedValue('https://cdn/uploaded_ubl.pdf'),
      getPublicUrl: jest.fn((k: string) => `https://cdn/${k}`),
    };
    const pdfService: any = { generateVoucherPdf: jest.fn().mockResolvedValue(Buffer.from('pdf')) };
    const service = new VouchersService(prisma, storage, pdfService, {} as any, {} as any, {} as any, {} as any);
    const prepare = jest.spyOn(service as any, 'prepareVoucherPdfData').mockResolvedValue({
      voucherData: {
        voucherNumber: '1226015433',
        bank: { name: 'Meezan Bank', title: 'TAFS', account: '0123', iban: 'PK00', address: 'GEJ' },
        qrUrl: 'https://cdn/vouchers/5006/GR_2026-11-01_15433.pdf',
      },
      key: 'vouchers/5006/GR_2026-11-01_15433.pdf',
      filename: 'GR_2026-11-01_15433.pdf',
    } as any);
    return { service, prisma, storage, pdfService, prepare };
  };

  it.each(['VOID', 'WAIVED'])('refuses a %s voucher without rendering', async (status) => {
    const { service, pdfService } = build({ id: 1, status, student_id: 5006 });
    await expect(service.generateUblPdf(1)).rejects.toBeInstanceOf(BadRequestException);
    expect(pdfService.generateVoucherPdf).not.toHaveBeenCalled();
  });

  it('prints the UBL bank block and plain voucher id under its own _ubl key, writing nothing', async () => {
    const { service, prisma, storage, pdfService, prepare } = build({ id: 15433, status: 'OVERDUE', student_id: 5006 });

    const result = await service.generateUblPdf(15433);

    expect(prepare).toHaveBeenCalledWith(expect.anything(), false, false, false);
    const data = pdfService.generateVoucherPdf.mock.calls[0][0];
    expect(data.bank).toEqual(UBL_VOUCHER_BANK);
    expect(data.voucherNumber).toBe('15433');
    expect(data.qrUrl).toBe('https://cdn/vouchers/5006/GR_2026-11-01_15433_ubl.pdf');
    expect(storage.upload).toHaveBeenCalledWith('vouchers/5006/GR_2026-11-01_15433_ubl.pdf', expect.any(Buffer));
    expect(result).toEqual({ pdf_url: 'https://cdn/uploaded_ubl.pdf', filename: 'GR_2026-11-01_15433_ubl.pdf', frozen: false });
    expect(prisma.vouchers.update).not.toHaveBeenCalled();
    expect(prisma.vouchers.updateMany).not.toHaveBeenCalled();
  });

  it('stamps a PAID voucher PAID', async () => {
    const { service, prepare } = build({ id: 15436, status: 'PAID', student_id: 6102 });
    await service.generateUblPdf(15436);
    expect(prepare).toHaveBeenCalledWith(expect.anything(), true, false, false);
  });
});

describe('ubl1BillPrintedConsumerNumber', () => {
  const saved = process.env.UBL_1BILL_PREFIX;
  afterEach(() => {
    if (saved === undefined) delete process.env.UBL_1BILL_PREFIX;
    else process.env.UBL_1BILL_PREFIX = saved;
  });

  it('prints Xs for the prefix until the real one is configured', () => {
    delete process.env.UBL_1BILL_PREFIX;
    expect(ubl1BillPrintedConsumerNumber(5006)).toBe('XXXXXXXXXX05006');
  });

  it('prints the real number once UBL_1BILL_PREFIX is set', () => {
    process.env.UBL_1BILL_PREFIX = '1234567890';
    expect(ubl1BillPrintedConsumerNumber(5006)).toBe('123456789005006');
  });
});
