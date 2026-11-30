import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { MAX_UPLOAD_BYTES, checkImageOrPdfUpload, checkImageUpload, sniffUpload } from './upload-file-check.util';

/** TAFSD-576: an upload's type comes from its bytes, never its name or the client's Content-Type. */

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const PDF = Buffer.from('%PDF-1.7\n');
const HTML = Buffer.from('<html><script>alert(1)</script></html>');

const file = (buffer: Buffer, originalname = 'x.jpg', mimetype = 'image/jpeg', size = buffer.length) =>
  ({ buffer, originalname, mimetype, size }) as Express.Multer.File;

describe('sniffUpload', () => {
  it('recognises JPEG, PNG, WebP and PDF by their first bytes', () => {
    expect(sniffUpload(JPEG)).toEqual({ ext: 'jpg', mime: 'image/jpeg' });
    expect(sniffUpload(PNG)).toEqual({ ext: 'png', mime: 'image/png' });
    expect(sniffUpload(WEBP)).toEqual({ ext: 'webp', mime: 'image/webp' });
    expect(sniffUpload(PDF)).toEqual({ ext: 'pdf', mime: 'application/pdf' });
  });

  it('knows nothing else, including a RIFF file that is not WebP and an empty file', () => {
    expect(sniffUpload(HTML)).toBeNull();
    expect(sniffUpload(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]))).toBeNull();
    expect(sniffUpload(Buffer.alloc(0))).toBeNull();
    expect(sniffUpload(Buffer.from([0xff, 0xd8]))).toBeNull();
  });
});

describe('checkImageUpload', () => {
  it('returns the type from the bytes, whatever the name and Content-Type say', () => {
    expect(checkImageUpload(file(PNG, 'photo.html', 'text/html'))).toEqual({ ext: 'png', mime: 'image/png' });
  });

  it('refuses a web page sent as an image, and a PDF', () => {
    expect(() => checkImageUpload(file(HTML, 'a.jpg', 'image/jpeg'))).toThrow(BadRequestException);
    expect(() => checkImageUpload(file(PDF, 'a.pdf', 'application/pdf'))).toThrow(BadRequestException);
  });

  it('refuses a file over the size limit', () => {
    expect(() => checkImageUpload(file(JPEG, 'a.jpg', 'image/jpeg', MAX_UPLOAD_BYTES + 1))).toThrow(PayloadTooLargeException);
    expect(checkImageUpload(file(JPEG, 'a.jpg', 'image/jpeg', MAX_UPLOAD_BYTES)).ext).toBe('jpg');
  });
});

describe('checkImageOrPdfUpload (leave attachments)', () => {
  it('takes an image or a PDF and nothing else', () => {
    expect(checkImageOrPdfUpload(file(PDF, 'note.pdf', 'application/pdf')).ext).toBe('pdf');
    expect(checkImageOrPdfUpload(file(JPEG)).ext).toBe('jpg');
    expect(() => checkImageOrPdfUpload(file(HTML, 'note.pdf', 'application/pdf'))).toThrow(BadRequestException);
  });
});
