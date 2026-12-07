import type { Prisma } from '@prisma/client';
import { currentAcademicYear } from '../../common/utils/academic-labels';
import { isSubjectClass } from '../exam-documents/exam-subjects';

/**
 * TAFSD-692: the student directory's "No teaching group" Data Audit.
 *
 * An AS / A2 student's statement of entry lists only the papers of the subjects
 * they're enrolled in (TAFSD-673), so one with no teaching group gets no papers.
 * This finds them ahead of exam time: students in an A Level class (the same
 * test exam documents use, `isSubjectClass`) with no enrolment for the class's
 * current session in a teaching group that is still active. A group someone
 * deleted after it had students is only deactivated, so its enrolments don't
 * count. Every other class never matches.
 */
export type AuditClass = {
  id: number;
  academic_system: string | null;
  term_start_month: number | null;
};

export function noTeachingGroupWhere(
  classes: readonly AuditClass[],
  now: Date = new Date(),
): Prisma.studentsWhereInput {
  // One branch per session, since an Apr-Mar and an Aug-Jul class can be in different ones.
  const byYear = new Map<string, number[]>();
  for (const c of classes) {
    if (!isSubjectClass(c.academic_system)) continue;
    const year = currentAcademicYear({ termStartMonth: c.term_start_month }, now);
    byYear.set(year, [...(byYear.get(year) ?? []), c.id]);
  }
  // No A Level class at all: match nobody, never everybody.
  if (!byYear.size) return { cc: { in: [] } };
  return {
    OR: [...byYear.entries()].map(([academic_year, ids]) => ({
      class_id: { in: ids },
      student_subject_enrollments: {
        none: { academic_year, teaching_groups: { is_active: true } },
      },
    })),
  };
}
