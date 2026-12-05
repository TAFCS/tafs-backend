/**
 * TAFSD-673: A Level students each take their own subjects, so their statement of
 * entry lists only the papers of those subjects. A paper belongs to a subject by
 * its syllabus code, the 4 digits before " / " in the paper's code ("9708 / 12"),
 * matched against the Cambridge code of the subjects the student is enrolled in
 * that year (student_subject_enrollments, the timetable's teaching groups).
 * Every other class keeps all of its class's papers. Pure, so the service and
 * the specs share it.
 */

const A_LEVEL = /a\s*-?\s*level/i;
const SYLLABUS = /\d{4}/g;

/** Whether a class's documents carry only each student's own subjects (AS, A2). */
export function isSubjectClass(
  academicSystem: string | null | undefined,
): boolean {
  return A_LEVEL.test(academicSystem ?? '');
}

/** Every 4-digit syllabus code in a paper's code: ["9708"] for "9708 / 12". */
export function syllabusCodes(code: string | null | undefined): string[] {
  return (code ?? '').match(SYLLABUS) ?? [];
}

/** The paper's syllabus code, when it names exactly one. */
export function syllabusOf(code: string | null | undefined): string | null {
  const all = syllabusCodes(code);
  return all.length === 1 ? all[0] : null;
}

/**
 * The papers one student's document lists. `subjects` is null for a class whose
 * students all sit every paper; otherwise only papers of those syllabus codes.
 */
export function papersForStudent<
  P extends { class_id: number; code: string | null },
>(
  papers: readonly P[],
  classId: number,
  subjects: ReadonlySet<string> | null,
): P[] {
  const mine = papers.filter((p) => p.class_id === classId);
  if (!subjects) return mine;
  return mine.filter((p) => {
    const syllabus = syllabusOf(p.code);
    return syllabus != null && subjects.has(syllabus);
  });
}

export type SubjectSkipCode = 'NO_SUBJECTS' | 'NO_SUBJECT_PAPERS';

/**
 * Why an A Level student gets no document: no subjects recorded for the year, or
 * none of them has a paper on this schedule. Null when they have papers to sit.
 */
export function subjectSkip(
  subjects: ReadonlySet<string> | undefined,
  classPapers: readonly { code: string | null }[],
): { code: SubjectSkipCode; reason: string } | null {
  if (!subjects?.size) {
    return {
      code: 'NO_SUBJECTS',
      reason:
        'No subjects recorded for this year. Add them in HR > Teaching Groups.',
    };
  }
  const scheduled = new Set(
    classPapers
      .map((p) => syllabusOf(p.code))
      .filter((c): c is string => c != null),
  );
  if (![...subjects].some((s) => scheduled.has(s))) {
    return {
      code: 'NO_SUBJECT_PAPERS',
      reason: `None of their subjects (${[...subjects].sort().join(', ')}) has a paper on this schedule`,
    };
  }
  return null;
}

/**
 * Why a schedule's A Level papers can't be saved: each needs a code that names
 * exactly one syllabus, or a student's document would silently drop it. Null when
 * every one does.
 */
export function subjectPaperError(
  papers: readonly {
    class_id: number;
    subject: string;
    code?: string | null;
    paper_date: string;
  }[],
  subjectClasses: ReadonlyMap<number, string>,
): string | null {
  for (const p of papers) {
    const className = subjectClasses.get(p.class_id);
    if (className == null) continue;
    const codes = syllabusCodes(p.code);
    const what = `${className} ${p.subject.trim() || 'paper'} on ${p.paper_date.slice(0, 10)}`;
    if (codes.length === 0) {
      return `Give ${what} its syllabus / component code, like 9708 / 12. A Level documents list each student's papers by it.`;
    }
    if (codes.length > 1) {
      return `${what} names ${codes.length} syllabus codes (${codes.join(', ')}). Put each A Level subject's paper on its own row.`;
    }
  }
  return null;
}

/** How many subjects an A Level student takes at most; the sample front page assumes that many. */
export const MOST_SUBJECTS = 4;

/**
 * A class's papers for the schedule editor's sample front page. An A Level
 * student sits only their own subjects, so the sample takes the papers of the
 * MOST_SUBJECTS subjects with the most papers: the longest list a student's
 * document can realistically carry, not the whole schedule.
 */
export function samplePapers<
  P extends { class_id: number; code?: string | null },
>(papers: readonly P[], classId: number, subjectClass: boolean): P[] {
  const mine = papers.filter((p) => p.class_id === classId);
  if (!subjectClass) return mine;
  const count = new Map<string, number>();
  for (const p of mine) {
    const s = syllabusOf(p.code);
    if (s) count.set(s, (count.get(s) ?? 0) + 1);
  }
  const kept = new Set(
    [...count.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MOST_SUBJECTS)
      .map(([s]) => s),
  );
  return mine.filter((p) => kept.has(syllabusOf(p.code) ?? ''));
}
