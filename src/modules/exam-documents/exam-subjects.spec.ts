import {
  isSubjectClass,
  papersForStudent,
  samplePapers,
  subjectPaperError,
  subjectSkip,
  syllabusOf,
} from './exam-subjects';

const AS = 20;
const OTHER = 7;
const paper = (class_id: number, code: string | null, subject = 'X') => ({
  class_id,
  code,
  subject,
  paper_date: '2026-12-14',
});

describe('TAFSD-673 A Level subjects', () => {
  it('treats only A Level classes as subject classes', () => {
    expect(isSubjectClass('A-Level')).toBe(true);
    expect(isSubjectClass('A Level')).toBe(true);
    expect(isSubjectClass('O-Level')).toBe(false);
    expect(isSubjectClass(null)).toBe(false);
  });

  it('reads the one syllabus code a paper names', () => {
    expect(syllabusOf('9708 / 12')).toBe('9708');
    expect(syllabusOf('9700/33')).toBe('9700');
    expect(syllabusOf('9708')).toBe('9708');
    expect(syllabusOf('12')).toBeNull();
    expect(syllabusOf('9700 / 34 / 9701 / 34')).toBeNull();
    expect(syllabusOf(null)).toBeNull();
  });

  it("keeps an A Level student's own subjects' papers, and every paper for any other class", () => {
    const papers = [
      paper(AS, '9708 / 12', 'ECONOMICS MCQ'),
      paper(AS, '9708 / 22', 'ECONOMICS THEORY'),
      paper(AS, '9700 / 33', 'BIOLOGY PRACTICAL'),
      paper(AS, null, 'NO CODE'),
      paper(OTHER, null, 'ENGLISH'),
    ];

    expect(
      papersForStudent(papers, AS, new Set(['9708'])).map((p) => p.subject),
    ).toEqual(['ECONOMICS MCQ', 'ECONOMICS THEORY']);
    expect(papersForStudent(papers, AS, new Set())).toEqual([]);
    expect(papersForStudent(papers, OTHER, null).map((p) => p.subject)).toEqual(
      ['ENGLISH'],
    );
  });

  it('says why an A Level student gets no document', () => {
    const papers = [paper(AS, '9708 / 12'), paper(AS, '9702 / 22')];

    expect(subjectSkip(undefined, papers)?.code).toBe('NO_SUBJECTS');
    expect(subjectSkip(new Set(), papers)?.code).toBe('NO_SUBJECTS');
    expect(subjectSkip(new Set(['9618']), papers)).toEqual({
      code: 'NO_SUBJECT_PAPERS',
      reason: 'None of their subjects (9618) has a paper on this schedule',
    });
    expect(subjectSkip(new Set(['9618', '9702']), papers)).toBeNull();
  });

  it('refuses an A Level paper with no syllabus code, or with two', () => {
    const classes = new Map([[AS, 'AS']]);

    expect(
      subjectPaperError([paper(AS, '9708 / 12'), paper(OTHER, null)], classes),
    ).toBeNull();
    expect(subjectPaperError([paper(AS, null, 'ECONOMICS')], classes)).toMatch(
      /^Give AS ECONOMICS on 2026-12-14 its syllabus/,
    );
    expect(subjectPaperError([paper(AS, '12', 'ECONOMICS')], classes)).toMatch(
      /syllabus \/ component code/,
    );
    expect(
      subjectPaperError(
        [paper(AS, '9700 / 34 / 9701 / 34', 'BIO / CHEM')],
        classes,
      ),
    ).toMatch(/names 2 syllabus codes \(9700, 9701\)/);
  });

  it('samples an A Level front page with the four subjects that have the most papers', () => {
    const papers = [
      ...['9708 / 12', '9708 / 22', '9708 / 32'].map((c) => paper(AS, c)),
      ...['9702 / 12', '9702 / 22'].map((c) => paper(AS, c)),
      ...['9700 / 12', '9700 / 22'].map((c) => paper(AS, c)),
      ...['9701 / 12', '9701 / 22'].map((c) => paper(AS, c)),
      paper(AS, '9618 / 12'),
      paper(OTHER, null),
    ];

    const sample = samplePapers(papers, AS, true);
    expect(new Set(sample.map((p) => syllabusOf(p.code)))).toEqual(
      new Set(['9708', '9702', '9700', '9701']),
    );
    expect(sample).toHaveLength(9);
    expect(samplePapers(papers, OTHER, false)).toHaveLength(1);
  });
});
