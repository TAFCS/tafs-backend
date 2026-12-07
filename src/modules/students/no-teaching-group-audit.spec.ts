import { noTeachingGroupWhere } from './no-teaching-group-audit';

// TAFSD-692: the "No teaching group" Data Audit's filter.
describe('noTeachingGroupWhere', () => {
  const DEC_2026 = new Date('2026-12-07T10:00:00Z');
  const classes = [
    { id: 1, academic_system: 'Secondary', term_start_month: 4 },
    { id: 2, academic_system: 'Cambridge', term_start_month: 8 },
    { id: 20, academic_system: 'A-Level', term_start_month: 8 },
    { id: 21, academic_system: 'A-Level', term_start_month: 8 },
  ];

  it('limits to A Level classes with no active enrolment for the current session', () => {
    expect(noTeachingGroupWhere(classes, DEC_2026)).toEqual({
      OR: [
        {
          class_id: { in: [20, 21] },
          student_subject_enrollments: {
            none: { academic_year: '2026-2027', teaching_groups: { is_active: true } },
          },
        },
      ],
    });
  });

  it("uses each class's own session start", () => {
    const where = noTeachingGroupWhere(
      [
        { id: 20, academic_system: 'A-Level', term_start_month: 8 },
        { id: 30, academic_system: 'A Level', term_start_month: 4 },
      ],
      new Date('2026-06-01T00:00:00Z'),
    );
    expect(where.OR).toEqual([
      expect.objectContaining({ class_id: { in: [20] }, student_subject_enrollments: { none: expect.objectContaining({ academic_year: '2025-2026' }) } }),
      expect.objectContaining({ class_id: { in: [30] }, student_subject_enrollments: { none: expect.objectContaining({ academic_year: '2026-2027' }) } }),
    ]);
  });

  it('matches nobody, not everybody, without an A Level class', () => {
    expect(noTeachingGroupWhere(classes.slice(0, 2), DEC_2026)).toEqual({ cc: { in: [] } });
  });
});
