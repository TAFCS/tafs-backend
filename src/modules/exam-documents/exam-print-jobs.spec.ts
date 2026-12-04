import { BadRequestException } from '@nestjs/common';
import { karachiInstant, runOptionLabel } from './exam-print-jobs.service';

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

/** TAFSD-650: the run number tells apart two runs made in the same minute for the same class. */
describe('runOptionLabel', () => {
    const base = { label: 'IX – A', created_at: new Date('2026-12-04T10:41:00Z'), auto_date: null, issued: 1, reprinted: 0, exam_schedules: { title: 'MID-TERM' } };

    it('leads with the run number', () => {
        expect(runOptionLabel({ ...base, id: 15 })).toBe('Run #15 · MID-TERM · IX – A · 04 Dec 2026, 15:41 · 1 document');
        expect(runOptionLabel({ ...base, id: 16 })).not.toBe(runOptionLabel({ ...base, id: 15 }));
    });

    it('leaves the time off the day\'s auto-release report and counts reprints', () => {
        expect(runOptionLabel({ ...base, id: 3, label: 'Auto-release, 4 Dec 2026', auto_date: new Date('2026-12-04'), issued: 2, reprinted: 1 })).toBe(
            'Run #3 · MID-TERM · Auto-release, 4 Dec 2026 · 3 documents',
        );
    });
});
