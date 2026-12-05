import {
  configuredGrNumber,
  grFormatErrorForSeries,
  normalizeGrForSeries,
  seriesForCampusRow,
} from './gr-number.util';

const johar = (campusPrefix: string | null, tafsalPrefix: string | null) => ({
  id: 1,
  campus_name: 'Gulistan-e-Johar Campus',
  gr_prefix: campusPrefix,
  sub_campuses: [
    { id: 1, name: 'Campus 2', gr_prefix: null, sub_campus_classes: [] },
    {
      id: 4,
      name: 'TAFSAL',
      gr_prefix: tafsalPrefix,
      sub_campus_classes: [
        { class_id: 20, classes: { academic_system: 'A-Level' } },
        { class_id: 21, classes: { academic_system: 'A-Level' } },
      ],
    },
  ],
});

describe('TAFSD-672 G.R. series resolution', () => {
  it('stays on the legacy series while nothing is configured', () => {
    expect(seriesForCampusRow(johar(null, null), { classId: 5 })).toMatchObject(
      { mode: 'LEGACY', prefix: '' },
    );
    expect(
      seriesForCampusRow(johar(null, null), { classId: 20, isALevel: true }),
    ).toMatchObject({ mode: 'LEGACY', prefix: 'A-' });
  });

  it("uses the sub-campus covering the class, else the campus's prefix", () => {
    const c = johar('K-1-', 'K-2-');
    expect(seriesForCampusRow(c, { classId: 5 })).toMatchObject({
      mode: 'CONFIGURED',
      prefix: 'K-1-',
      source: 'CAMPUS',
    });
    expect(seriesForCampusRow(c, { classId: 21 })).toMatchObject({
      prefix: 'K-2-',
      source: 'SUB_CAMPUS',
      subCampus: { name: 'TAFSAL' },
    });
  });

  it('lets a sub-campus inherit the campus prefix', () => {
    expect(
      seriesForCampusRow(johar('K-1-', null), { classId: 20 }),
    ).toMatchObject({ prefix: 'K-1-', source: 'SUB_CAMPUS' });
  });

  it('sends an A-Level student with no class yet to the A-Level sub-campus', () => {
    expect(
      seriesForCampusRow(johar('K-1-', 'K-2-'), { isALevel: true }),
    ).toMatchObject({ prefix: 'K-2-' });
    expect(seriesForCampusRow(johar('K-1-', 'K-2-'), {})).toMatchObject({
      prefix: 'K-1-',
    });
  });

  it('formats, parses and validates configured G.R.s', () => {
    const s = seriesForCampusRow(johar('K-1-', 'K-2-'), { classId: 5 });
    expect(normalizeGrForSeries(s, '6582')).toBe('K-1-6582');
    expect(normalizeGrForSeries(s, 'k1-6582')).toBe('K-1-6582');
    expect(normalizeGrForSeries(s, 'K-1-6582')).toBe('K-1-6582');
    expect(configuredGrNumber('K-1-', 'K-1-6582')).toBe(6582);
    expect(configuredGrNumber('K-1-', 'K-10-5')).toBeNull();
    expect(grFormatErrorForSeries(s, 'K-1-6582')).toBeNull();
    expect(grFormatErrorForSeries(s, '6582')).toMatch(/K-1-/);
  });
});
