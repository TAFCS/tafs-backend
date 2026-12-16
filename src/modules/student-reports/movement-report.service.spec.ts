import * as ExcelJS from 'exceljs';
import { MovementReportService } from './movement-report.service';
import { StudentReportsService } from './student-reports.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';

const CAMPUS = { campus_name: 'Gulistan-e-Jauhar Campus' };
const period = (over: Record<string, unknown>) => ({
  campus_id: 1,
  class_id: 3,
  campuses: CAMPUS,
  classes: { description: 'Class 3' },
  sections: { description: 'A' },
  ...over,
});

// 1: admitted this session, class recorded at admission. 2: admitted in 2018,
// class history only from 2026, so class not recorded. 3 left; 4 left and was
// reinstated (doesn't count).
const STUDENTS = [
  {
    cc: 1,
    full_name: 'New Student',
    gr_number: '100',
    status: 'ENROLLED',
    doa: new Date('2026-08-12T00:00:00Z'),
    campus_id: 1,
    campuses: CAMPUS,
    student_progression_periods: [
      period({ valid_from: new Date('2026-08-12T05:00:00Z') }),
    ],
  },
  {
    cc: 2,
    full_name: 'Old Student',
    gr_number: '200',
    status: 'ENROLLED',
    doa: new Date('2018-08-20T00:00:00Z'),
    campus_id: 1,
    campuses: CAMPUS,
    student_progression_periods: [
      period({ valid_from: new Date('2026-05-01T05:00:00Z'), class_id: 9 }),
    ],
  },
];
const LEFT = [
  period({
    student_cc: 3,
    change_type: 'LEFT',
    valid_from: new Date('2026-09-10T06:00:00Z'),
    valid_to: null,
    notes: 'Moved abroad',
    students: { full_name: 'Leaver', gr_number: '300', status: 'LEFT' },
  }),
  period({
    student_cc: 4,
    change_type: 'LEFT',
    valid_from: new Date('2026-09-11T06:00:00Z'),
    valid_to: new Date('2026-09-12T06:00:00Z'),
    notes: null,
    students: { full_name: 'Back Again', gr_number: '400', status: 'ENROLLED' },
  }),
];

// TAFSD-734: an enrolment recorded in bulk when history began, a promotion.
const HISTORY = [
  period({
    student_cc: 5,
    change_type: 'ENROLLED',
    changed_by: null,
    section_id: 7,
    valid_from: new Date('2026-08-12T06:00:00Z'),
    valid_to: null,
    notes: null,
    students: { full_name: 'Enrolled', gr_number: '500', status: 'ENROLLED' },
  }),
  period({
    student_cc: 6,
    change_type: 'PROMOTED',
    changed_by: 'hassan',
    campus_id: 2,
    campuses: { campus_name: 'North Nazimabad' },
    section_id: null,
    sections: null,
    valid_from: new Date('2026-08-13T06:00:00Z'),
    valid_to: null,
    notes: null,
    students: { full_name: 'Promoted', gr_number: '600', status: 'ENROLLED' },
  }),
];
// TAFSD-734: Form #1 registrations. 8 is a real soft admission; 9 was a
// legacy enrolment; 10 was admitted long before the form (an import).
const placement = {
  campus_id: 1,
  class_id: 1,
  section_id: null,
  campuses: CAMPUS,
  classes: { description: 'PN', segment_id: null },
  sections: null,
  student_progression_periods: [],
};
const APPLICATIONS = [
  {
    application_date: new Date('2026-08-14T05:00:00Z'),
    students: {
      cc: 8,
      full_name: 'Applicant',
      gr_number: null,
      status: 'SOFT_ADMISSION',
      doa: null,
      ...placement,
    },
  },
  {
    application_date: new Date('2026-08-14T05:00:00Z'),
    students: {
      cc: 9,
      full_name: 'Legacy',
      gr_number: '900',
      status: 'ENROLLED',
      doa: new Date('2026-08-14T00:00:00Z'),
      ...placement,
    },
  },
  {
    application_date: new Date('2026-08-14T05:00:00Z'),
    students: {
      cc: 10,
      full_name: 'Imported',
      gr_number: '1000',
      status: 'ENROLLED',
      doa: new Date('2019-08-01T00:00:00Z'),
      ...placement,
    },
  },
];

function service(extra: typeof STUDENTS = []) {
  const prisma = {
    students: {
      findMany: jest.fn(
        (args: {
          where: { AND: Array<{ doa?: { gte: Date; lte: Date } }> };
        }) => {
          const doa = args.where.AND[1].doa!;
          return Promise.resolve(
            [...STUDENTS, ...extra].filter(
              (s) => s.doa >= doa.gte && s.doa <= doa.lte,
            ),
          );
        },
      ),
    },
    student_progression_periods: {
      findMany: jest.fn(
        (args: { where: { change_type: string | { in: string[] } } }) => {
          const ct = args.where.change_type;
          if (ct === 'REINSTATED')
            return Promise.resolve([
              { student_cc: 4, valid_from: new Date('2026-09-12T06:00:00Z') },
            ]);
          const types = typeof ct === 'string' ? [ct] : ct.in;
          return Promise.resolve(
            [...LEFT, ...HISTORY].filter((p) =>
              types.includes(
                (p as unknown as { change_type: string }).change_type,
              ),
            ),
          );
        },
      ),
      aggregate: jest.fn().mockResolvedValue({
        _min: { valid_from: new Date('2026-05-29T06:00:00Z') },
      }),
    },
    campuses: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 1,
          campus_name: 'Gulistan-e-Jauhar Campus',
          campus_code: 'GEJ',
        },
      ]),
    },
    classes: { findMany: jest.fn().mockResolvedValue([]) },
    sections: { findMany: jest.fn().mockResolvedValue([]) },
    student_admissions: { findMany: jest.fn().mockResolvedValue(APPLICATIONS) },
    audit_logs: {
      findMany: jest.fn().mockResolvedValue([{ student_id: 9 }]),
    },
    campus_classes: {
      findMany: jest.fn().mockResolvedValue([
        { campus_id: 1, class_id: 3, classes: { description: 'Class 3' } },
        { campus_id: 1, class_id: 1, classes: { description: 'PN' } },
        { campus_id: 2, class_id: 3, classes: { description: 'Class 3' } },
      ]),
    },
  };
  const students = { buildStudentsWhere: jest.fn().mockResolvedValue({}) };
  const reports = new StudentReportsService(prisma as any, students as any);
  const scope = { canSeeStudent: () => true };
  return new MovementReportService(
    prisma as any,
    students as any,
    reports,
    scope as any,
  );
}
const user = {
  sub: 'u',
  username: 'aawaiz',
  fullName: 'Aawaiz Ali',
} as unknown as IJwtStaffPayload;

describe('TAFSD-453: MovementReportService', () => {
  it('counts admissions in the class joined, and leavers not reinstated', async () => {
    const g = await service().movement(
      { from: '2026-08-01', to: '2026-10-31', period: 'session' },
      user,
    );
    expect(g.rows.map((r) => [r.level, r.label, r.total])).toEqual([
      ['campus', 'Gulistan-e-Jauhar Campus', 0],
      ['class', 'Class 3', 0],
    ]);
    expect(g.totals.counts).toEqual({
      '2026-2027~in': 1,
      '2026-2027~out': 1,
      '2026-2027~net': 0,
    });
    expect(g.notes).toEqual([]);
  });

  it('shows old admissions as class not recorded, and says when leaving dates start', async () => {
    const g = await service().movement(
      { from: '2018-08-01', to: '2026-10-31', period: 'session' },
      user,
    );
    expect(g.rows.map((r) => r.label)).toContain('Class not recorded');
    expect(g.notes).toHaveLength(2);
    expect(g.notes[1]).toContain('29-05-2026');
  });

  it('lists the students behind a cell', async () => {
    const r = await service().cellStudents(
      { from: '2026-08-01', to: '2026-10-31', column: '2026-09~out' },
      user,
    );
    expect(r.items.map((i) => [i.cc, i.type_label, i.note])).toEqual([
      [3, 'Left', 'Moved abroad'],
    ]);
  });

  it('rejects more than 36 months', async () => {
    await expect(
      service().movement({ from: '2020-01-01', to: '2026-10-31' }, user),
    ).rejects.toThrow(/most one report shows is 36/);
  });

  it('exports the counts and the list in the school format', async () => {
    const svc = service();
    for (const part of ['summary', 'list'] as const) {
      const file = await svc.export(
        { from: '2026-08-01', to: '2026-10-31', part },
        user,
      );
      expect(file.filename).toMatch(
        part === 'list'
          ? /^admissions-withdrawals-list-2026-08-01-to-2026-10-31/
          : /^admissions-withdrawals-2026-08-01-to-2026-10-31/,
      );
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(file.buffer as any);
      const text: string[] = [];
      wb.worksheets[0].eachRow((r) =>
        text.push(
          (r.values as unknown[])
            .filter((v) => v != null && v !== '')
            .join(' | '),
        ),
      );
      const all = text.join('\n');
      expect(all).toContain('ADMISSIONS AND WITHDRAWALS REPORT');
      expect(all).toContain('FROM 1 AUGUST 2026 TO 31 OCTOBER 2026');
      expect(all).toContain('SESSION 2026–2027');
      if (part === 'list') {
        expect(all).toContain('MOVED ABROAD');
        expect(all).toContain('NEW STUDENT');
        expect(all).not.toContain('BACK AGAIN');
      } else {
        expect(all).toContain('AUG 2026');
        expect(all).toContain('NET');
      }
    }
  });

  it('names every session a long range covers in the heading', async () => {
    const file = await service().export(
      { from: '2018-08-01', to: '2026-10-31', period: 'session' },
      user,
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer as any);
    const text: string[] = [];
    wb.worksheets[0].eachRow((r) =>
      text.push(
        (r.values as unknown[])
          .filter((v) => v != null && v !== '')
          .join(' | '),
      ),
    );
    expect(text.join('\n')).toContain('SESSIONS 2018–2019 TO 2026–2027');
  });
});

describe('TAFSD-730: Admissions at a Glance', () => {
  it('counts admissions by day and class, every class a column', async () => {
    const g = await service().glance(
      { from: '2018-08-01', to: '2026-10-31', action: ['ADMITTED'] },
      user,
    );
    expect(g.columns.map((c) => c.label)).toEqual([
      'PN',
      'Class 3',
      'Class not recorded',
    ]);
    expect(g.rows.map((r) => [r.label, r.counts, r.total])).toEqual([
      ['Mon 20 Aug 2018', { 'k:none': 1 }, 1],
      ['Wed 12 Aug 2026', { 'k:3': 1 }, 1],
    ]);
    expect(g.totals.total).toBe(2);
    expect(g.notes[0]).toMatch(/Class not recorded/);
  });

  it('lists the students behind a cell', async () => {
    const r = await service().glanceStudents(
      {
        from: '2026-08-01',
        to: '2026-10-31',
        action: ['ADMITTED'],
        row: 'd:2026-08-12',
        column: 'k:3',
      },
      user,
    );
    expect(r.items.map((i) => i.cc)).toEqual([1]);
  });

  it('exports the register in the school format', async () => {
    const file = await service().exportGlance(
      { from: '2026-08-01', to: '2026-10-31', action: ['ADMITTED'] },
      user,
    );
    expect(file.filename).toMatch(
      /^admissions-at-a-glance-2026-08-01-to-2026-10-31/,
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer as any);
    const text: string[] = [];
    wb.worksheets[0].eachRow((r) =>
      text.push(
        (r.values as unknown[])
          .filter((v) => v != null && v !== '')
          .join(' | '),
      ),
    );
    const all = text.join('\n');
    expect(all).toContain('ADMISSIONS AT A GLANCE');
    expect(all).toContain('12-08-2026 | WED');
    expect(all).toContain('PN');
    expect(all).toContain('CLASS 3');
  });

  it('exports an all-campuses sheet, then a sheet per campus', async () => {
    const NORTH = { campus_name: 'North Nazimabad' };
    const file = await service([
      {
        cc: 7,
        full_name: 'North Student',
        gr_number: '700',
        status: 'ENROLLED',
        doa: new Date('2026-08-12T00:00:00Z'),
        campus_id: 2,
        campuses: NORTH,
        student_progression_periods: [
          period({
            valid_from: new Date('2026-08-12T05:00:00Z'),
            campus_id: 2,
            campuses: NORTH,
          }),
        ],
      },
    ]).exportGlance(
      { from: '2026-08-01', to: '2026-10-31', action: ['ADMITTED'] },
      user,
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer as any);
    const sheetText = (i: number) => {
      const text: string[] = [];
      wb.worksheets[i].eachRow((r) =>
        text.push(
          (r.values as unknown[])
            .filter((v) => v != null && v !== '')
            .join(' | '),
        ),
      );
      return text.join('\n');
    };
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'All Campuses',
      'GEJ',
      'North Nazimabad',
    ]);
    // All campuses: PN and Class 3 columns, both admissions on 12 Aug.
    expect(sheetText(0)).toContain('ALL CAMPUSES');
    expect(sheetText(0)).toContain('12-08-2026 | WED | 0 | 2 | 2');
    // Gulistan runs PN and Class 3; North only Class 3.
    expect(sheetText(1)).toContain('GULISTAN-E-JAUHAR CAMPUS');
    expect(sheetText(1)).toContain('12-08-2026 | WED | 0 | 1 | 1');
    expect(sheetText(2)).toContain('NORTH NAZIMABAD CAMPUS');
    expect(sheetText(2)).not.toContain('PN');
    expect(sheetText(2)).toContain('12-08-2026 | WED | 1 | 1');
  });
});

describe('TAFSD-734: At a Glance for every student action', () => {
  const range = { from: '2026-08-01', to: '2026-10-31' };

  it('counts every action when none is chosen, a departure undone by reinstatement left out', async () => {
    const g = await service().glance(range, user);
    expect(g.rows.map((r) => [r.date, r.total])).toEqual([
      ['2026-08-12', 2], // admitted 1, enrolled 5
      ['2026-08-13', 1], // promoted 6
      ['2026-08-14', 1], // soft admission 8 only
      ['2026-09-10', 1], // left 3 (4 was reinstated)
    ]);
    expect(g.totals.total).toBe(5);
    expect(g.actions).toHaveLength(10);
  });

  it('counts only the actions chosen, several at once', async () => {
    const g = await service().glance(
      { ...range, action: ['LEFT', 'PROMOTED'] },
      user,
    );
    expect(g.rows.map((r) => r.date)).toEqual(['2026-08-13', '2026-09-10']);
    const r = await service().glanceStudents(
      { ...range, action: ['LEFT', 'PROMOTED'] },
      user,
    );
    expect(r.items.map((i) => [i.cc, i.type_label])).toEqual([
      [6, 'Promoted'],
      [3, 'Left'],
    ]);
  });

  it('soft admissions leave out legacy students and students admitted before the form', async () => {
    const r = await service().glanceStudents(
      { ...range, action: ['SOFT_ADMISSION'] },
      user,
    );
    expect(r.items.map((i) => [i.cc, i.date, i.class_name])).toEqual([
      [8, '2026-08-14', 'PN'],
    ]);
  });

  it('says when history was recorded in bulk', async () => {
    const g = await service().glance({ ...range, action: ['ENROLLED'] }, user);
    expect(g.totals.total).toBe(1);
    expect(g.notes.join(' ')).toMatch(/1 was recorded in bulk .*12-08-2026/);
  });

  it('switches the columns to class and section, or to campus', async () => {
    const bySection = await service().glance(
      { ...range, action: ['ENROLLED', 'PROMOTED'], columns: 'section' },
      user,
    );
    expect(bySection.columns).toEqual([
      { key: 's:3:7', label: 'A', group: 'Class 3' },
      { key: 's:3:none', label: 'No section', group: 'Class 3' },
    ]);
    const byCampus = await service().glance(
      { ...range, action: ['ENROLLED', 'PROMOTED'], columns: 'campus' },
      user,
    );
    expect(byCampus.columns.map((c) => c.label)).toEqual([
      'Gulistan-e-Jauhar Campus',
      'North Nazimabad',
    ]);
    expect(byCampus.totals.counts).toEqual({ 'c:1': 1, 'c:2': 1 });
  });

  it('filters by section', async () => {
    const g = await service().glance(
      { ...range, action: ['ENROLLED', 'PROMOTED'], section_id: [7] },
      user,
    );
    expect(g.totals.total).toBe(1);
  });

  it('names the export after the one action chosen', async () => {
    const file = await service().exportGlance(
      { ...range, action: ['LEFT'], columns: 'campus' },
      user,
    );
    expect(file.filename).toMatch(/^left-at-a-glance-2026-08-01-to-2026-10-31/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer as any);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['All Campuses']);
  });
});
