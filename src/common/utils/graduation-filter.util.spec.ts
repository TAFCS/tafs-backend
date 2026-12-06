import { student_status } from '@prisma/client';
import { buildGraduationFilterWhere } from './graduation-filter.util';

describe('buildGraduationFilterWhere (TAFSD-674)', () => {
  it('returns nothing when no graduation filter is set', () => {
    expect(buildGraduationFilterWhere(undefined, undefined)).toEqual([]);
    expect(buildGraduationFilterWhere([], '')).toEqual([]);
  });

  it('keeps a single year as a plain equality', () => {
    expect(buildGraduationFilterWhere(undefined, '2025-2026')).toEqual([
      { graduated_academic_year: '2025-2026' },
      { status: student_status.GRADUATED },
    ]);
  });

  it('matches any of several comma-joined years', () => {
    expect(buildGraduationFilterWhere([7], '2024-2025,2025-2026')).toEqual([
      { graduated_from_class_id: { in: [7] } },
      { graduated_academic_year: { in: ['2024-2025', '2025-2026'] } },
      { status: student_status.GRADUATED },
    ]);
  });
});
