import { BadRequestException } from '@nestjs/common';
import { karachiInstant } from './exam-print-jobs.service';

/** TAFSD-661: the Issued documents page's "issued between" is Karachi time (UTC+5). */
describe('karachiInstant', () => {
    it('reads a date and time without a zone as Karachi time', () => {
        expect(karachiInstant('2026-12-04T09:30', false).toISOString()).toBe('2026-12-04T04:30:00.000Z');
    });

    it('takes the whole minute for an end time', () => {
        expect(karachiInstant('2026-12-04T09:30', true).toISOString()).toBe('2026-12-04T04:30:59.999Z');
    });

    it('takes the whole day for a bare date', () => {
        expect(karachiInstant('2026-12-04', false).toISOString()).toBe('2026-12-03T19:00:00.000Z');
        expect(karachiInstant('2026-12-04', true).toISOString()).toBe('2026-12-04T18:59:59.999Z');
    });

    it('keeps seconds when given', () => {
        expect(karachiInstant('2026-12-04T09:30:15', true).toISOString()).toBe('2026-12-04T04:30:15.999Z');
    });

    it('refuses anything else', () => {
        expect(() => karachiInstant('04/12/2026', false)).toThrow(BadRequestException);
        expect(() => karachiInstant('2026-13-40T99:99', false)).toThrow(BadRequestException);
    });
});
