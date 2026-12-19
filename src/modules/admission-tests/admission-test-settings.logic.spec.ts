import { TILES_MANIFEST } from '../access/tiles.manifest';
import { planAdmissionTestSeed } from './admission-test-seed';
import {
  describeSetupChange,
  matchDiscipline,
  normaliseDisciplines,
  normaliseSubjects,
  orphanedDisciplineRows,
} from './admission-test-settings.logic';

describe('TAFSD-749 admission test settings logic', () => {
  describe('normaliseDisciplines', () => {
    it('trims, collapses spaces, drops blanks and case-insensitive repeats, keeps order', () => {
      expect(
        normaliseDisciplines([
          '  Pre-Engineering ',
          'pre-engineering',
          '',
          'Pre  Medical',
          'Commerce',
        ]),
      ).toEqual(['Pre-Engineering', 'Pre Medical', 'Commerce']);
    });
    it('treats null as no disciplines', () => {
      expect(normaliseDisciplines(null)).toEqual([]);
    });
  });

  it('matchDiscipline finds the stored spelling', () => {
    expect(matchDiscipline(['Computer', 'Biology'], ' biology ')).toBe(
      'Biology',
    );
    expect(matchDiscipline(['Computer'], 'Commerce')).toBeUndefined();
  });

  describe('normaliseSubjects', () => {
    it('orders by sort, renumbers from 0 and nulls a blank syllabus', () => {
      const r = normaliseSubjects([
        { subject_id: 3, max_marks: 50, sort: 5, syllabus_text: '  ' },
        {
          subject_id: 1,
          max_marks: 100,
          sort: 1,
          syllabus_text: 'Ch 1-4\r\nGrammar',
        },
      ]);
      expect(r).toEqual({
        ok: true,
        rows: [
          {
            subject_id: 1,
            max_marks: 100,
            syllabus_text: 'Ch 1-4\nGrammar',
            sort: 0,
          },
          { subject_id: 3, max_marks: 50, syllabus_text: null, sort: 1 },
        ],
      });
    });
    it('keeps the order given when no sort is sent', () => {
      const r = normaliseSubjects([
        { subject_id: 9, max_marks: 10 },
        { subject_id: 2, max_marks: 10 },
      ]);
      expect(r.ok && r.rows.map((x) => x.subject_id)).toEqual([9, 2]);
    });
    it('refuses a subject listed twice', () => {
      expect(
        normaliseSubjects([
          { subject_id: 1, max_marks: 10 },
          { subject_id: 1, max_marks: 20 },
        ]).ok,
      ).toBe(false);
    });
    it('refuses zero max marks', () => {
      expect(normaliseSubjects([{ subject_id: 1, max_marks: 0 }]).ok).toBe(
        false,
      );
    });
  });

  it('orphanedDisciplineRows: own setups whose discipline left the list', () => {
    const rows = [
      { id: 1, discipline: null },
      { id: 2, discipline: 'Computer' },
      { id: 3, discipline: 'Biology' },
    ];
    expect(orphanedDisciplineRows(rows, ['computer']).map((r) => r.id)).toEqual(
      [3],
    );
  });

  describe('describeSetupChange', () => {
    const base = {
      result_mode: 'MARKS',
      pass_mark: 40,
      disciplines: ['Computer'],
      subjects: [
        { name: 'ENGLISH', max_marks: 100, syllabus: null },
        { name: 'MATHEMATICS', max_marks: 100, syllabus: 'Ch 1' },
      ],
    };
    it('describes a first save', () => {
      expect(describeSetupChange(null, base)).toBe(
        'Set up: marks; pass mark 40%; subjects ENGLISH 100, MATHEMATICS 100; disciplines Computer.',
      );
    });
    it('lists each kind of change', () => {
      const after = {
        result_mode: 'MARKS',
        pass_mark: 50,
        disciplines: ['Computer', 'Biology'],
        subjects: [
          { name: 'MATHEMATICS', max_marks: 75, syllabus: 'Ch 1-2' },
          { name: 'URDU', max_marks: 50, syllabus: null },
        ],
      };
      expect(describeSetupChange(base, after)).toBe(
        'pass mark 40 → 50; disciplines Computer → Computer, Biology; added URDU 50; removed ENGLISH; max marks MATHEMATICS 100 → 75; syllabus edited for MATHEMATICS.',
      );
    });
    it('notices a reorder', () => {
      const after = { ...base, subjects: [...base.subjects].reverse() };
      expect(describeSetupChange(base, after)).toBe('subjects reordered.');
    });
    it('says when nothing changed', () => {
      expect(describeSetupChange(base, base)).toBe('Saved with no changes.');
    });
  });

  describe('tile student.admission_tests', () => {
    const tile = TILES_MANIFEST.find(
      (t) => t.id === 'student.admission_tests',
    )!;
    it('has the six agreed actions, and only view comes with the tile', () => {
      expect(tile.actions!.map((a) => a.id)).toEqual([
        'view',
        'book',
        'record_results',
        'issue_offer',
        'manage_settings',
        'override',
      ]);
      expect(tile.actions!.filter((a) => a.default).map((a) => a.id)).toEqual([
        'view',
      ]);
    });
    it('has no legacy capability bridge, so nobody holds it by default', () => {
      expect(tile.legacyFullAccessCapabilities).toBeUndefined();
      expect(tile.capabilities).toEqual(['students.admission_tests.view']);
      const others = TILES_MANIFEST.filter((t) => t.id !== tile.id).flatMap(
        (t) => [...t.capabilities, ...(t.legacyFullAccessCapabilities ?? [])],
      );
      expect(others).not.toContain('students.admission_tests.view');
    });
  });
});

describe('TAFSD-749 seed plan', () => {
  const catalogue = new Set([
    'ENGLISH',
    'MATHEMATICS',
    'SCIENCE',
    'COMPUTER SCIENCE',
    'COMPUTER STUDIES',
    'URDU',
  ]);
  const classes = [
    { id: 4, class_code: 'JR-I', segment_code: 'JUNIOR_CAMBRIDGE' },
    { id: 9, class_code: 'SR-I', segment_code: 'SENIOR_CAMBRIDGE' },
    { id: 12, class_code: 'O-I', segment_code: 'OLEVELS' },
    { id: 15, class_code: 'VI', segment_code: 'SECONDARY' },
    { id: 18, class_code: 'IX', segment_code: 'SECONDARY' },
    { id: 1, class_code: 'EY-I', segment_code: 'EARLY_YEARS' },
  ];
  const plan = planAdmissionTestSeed(classes, catalogue, new Set([1]));
  const of = (code: string) => plan.find((r) => r.class_code === code)!;

  it('leaves a class that already has a test alone', () => {
    expect(plan.find((r) => r.class_id === 1)).toBeUndefined();
  });
  it('gives junior classes the four subjects without Urdu', () => {
    expect(of('JR-I').subjects).toEqual([
      'ENGLISH',
      'MATHEMATICS',
      'SCIENCE',
      'COMPUTER SCIENCE',
    ]);
  });
  it('adds Urdu from SR-I and VI, with Computer Studies in the Secondary wing', () => {
    expect(of('SR-I').subjects).toContain('URDU');
    expect(of('VI').subjects).toEqual([
      'ENGLISH',
      'MATHEMATICS',
      'SCIENCE',
      'COMPUTER STUDIES',
      'URDU',
    ]);
  });
  it('gives O-I and IX their prod disciplines', () => {
    expect(of('O-I').disciplines).toEqual([
      'Pre-Engineering',
      'Pre-Medical',
      'Commerce',
    ]);
    expect(of('IX').disciplines).toEqual(['Computer', 'Biology']);
    expect(of('VI').disciplines).toEqual([]);
  });
  it('names a subject the catalogue lacks instead of inventing it', () => {
    const p = planAdmissionTestSeed(
      [classes[0]],
      new Set(['ENGLISH']),
      new Set(),
    );
    expect(p[0].subjects).toEqual(['ENGLISH']);
    expect(p[0].missing).toEqual([
      'MATHEMATICS',
      'SCIENCE',
      'COMPUTER SCIENCE',
    ]);
  });
});
