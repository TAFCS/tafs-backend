import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';

/**
 * TAFSD-576: what an uploaded photo may be. Uploads are stored public-read on
 * the CDN, so the type is decided here from the file's own bytes, never from
 * its name or the Content-Type the client sent. An `.html` file sent as
 * `text/html` used to land on the CDN as a web page.
 */

/** Largest photo or attachment accepted, in bytes. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Multer limit for the upload routes, so an oversized body is cut off early. */
export const UPLOAD_LIMITS = { fileSize: MAX_UPLOAD_BYTES };

export interface CheckedFile {
  ext: 'jpg' | 'png' | 'webp' | 'pdf';
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
}

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

/** The file's real type from its first bytes, or null if it is none we accept. */
export function sniffUpload(buf: Buffer): CheckedFile | null {
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { ext: 'jpg', mime: 'image/jpeg' };
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { ext: 'png', mime: 'image/png' };
  // RIFF....WEBP
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { ext: 'pdf', mime: 'application/pdf' }; // %PDF-
  return null;
}

function assertSize(file: Express.Multer.File) {
  const size = file.size ?? file.buffer?.length ?? 0;
  if (size > MAX_UPLOAD_BYTES) {
    throw new PayloadTooLargeException(`The file is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB`);
  }
}

/** A JPEG, PNG or WebP photo within the size limit; otherwise 400 / 413. */
export function checkImageUpload(file: Express.Multer.File): CheckedFile {
  assertSize(file);
  const found = file.buffer ? sniffUpload(file.buffer) : null;
  if (!found || found.ext === 'pdf') {
    throw new BadRequestException('Upload a JPEG, PNG or WebP image');
  }
  return found;
}

/** A photo or a PDF within the size limit (leave attachments); otherwise 400 / 413. */
export function checkImageOrPdfUpload(file: Express.Multer.File): CheckedFile {
  assertSize(file);
  const found = file.buffer ? sniffUpload(file.buffer) : null;
  if (!found) throw new BadRequestException('Upload a JPEG, PNG or WebP image, or a PDF');
  return found;
}
