import {
  RenumberCampus,
  RenumberStudent,
  parseLegacyGr,
  planGrRenumber,
} from './gr-renumber.plan';

const AS = 20;
const A2 = 21;
const O3 = 14;

const campuses: RenumberCampus[] = [
  {
    id: 1,
    code: 'GEJ',
    name: 'Gulistan-e-Johar Campus',
    legacyPrefix: '',
    targetPrefix: 'K-1-',
    subCampuses: [
      {
        id: 1,
        code: 'GEJ-C2',
        name: 'Campus 2',
        targetPrefix: null,
        classIds: [],
        coversALevel: false,
      },
      {
        id: 4,
        code: 'TAFSAL',
        name: 'TAFSAL',
        targetPrefix: 'K-2-',
        classIds: [AS, A2],
        coversALevel: true,
      },
    ],
  },
  {
    id: 2,
    code: 'KNF',
    name: 'Kaneez Fatima Campus',
    legacyPrefix: 'KF-A',
    targetPrefix: 'K-4-',
    subCampuses: [],
  },
  {
    id: 3,
    code: 'NNZ',
    name: 'North Nazimabad Campus',
    legacyPrefix: 'A-N',
    targetPrefix: 'K-3-',
    subCampuses: [],
  },
];

const st = (
  cc: number,
  campus_id: number | null,
  gr: string | null,
  class_id: number | null = O3,
  status = 'ENROLLED',
): RenumberStudent => ({
  cc,
  full_name: `S${cc}`,
  status,
  campus_id,
  class_id,
  class_label: String(class_id),
  gr_number: gr,
});

describe('TAFSD-665 G.R. renumber plan', () => {
  it('keeps the number and swaps the prefix, per campus and TAFSAL', () => {
    const plan = planGrRenumber(campuses, [
      st(1, 1, '6581'),
      st(2, 1, 'A-505', A2),
      st(3, 2, 'KF-A12'),
      st(4, 3, 'A-N45'),
      st(5, 1, '18'),
      st(6, 1, 'A-540', null, 'GRADUATED'),
    ]);
    const got = Object.fromEntries(plan.rows.map((r) => [r.cc, r.new_gr]));
    expect(got).toEqual({
      1: 'K-1-6581',
      2: 'K-2-505',
      3: 'K-4-12',
      4: 'K-3-45',
      5: 'K-1-18',
      6: 'K-2-540',
    });
    expect(plan.changes).toHaveLength(6);
    expect(plan.flagged).toEqual([]);
  });

  it('summarises each series with the next number for new admissions', () => {
    const plan = planGrRenumber(campuses, [
      st(1, 1, '6581'),
      st(2, 1, '18'),
      st(3, 1, 'A-569', AS),
      st(4, 2, 'KF-A140'),
    ]);
    const by = Object.fromEntries(plan.series.map((s) => [s.prefix, s]));
    expect(by['K-1-']).toMatchObject({
      count: 2,
      min: 18,
      max: 6581,
      next: 'K-1-6582',
    });
    expect(by['K-2-']).toMatchObject({
      name: 'TAFSAL',
      count: 1,
      next: 'K-2-570',
    });
    expect(by['K-3-']).toMatchObject({ count: 0, next: 'K-3-1' });
    expect(by['K-4-']).toMatchObject({ count: 1, next: 'K-4-141' });
  });

  it('flags and leaves alone what it cannot read', () => {
    const plan = planGrRenumber(campuses, [
      st(1, 2, 'KF-UBL01'),
      st(2, 1, null, O3, 'SOFT_ADMISSION'),
      st(3, null, '77'),
    ]);
    expect(plan.changes).toEqual([]);
    expect(plan.rows.map((r) => r.flags)).toEqual([
      ['UNRECOGNISED'],
      ['NO_GR'],
      ['NO_CAMPUS'],
    ]);
  });

  it('flags a class that disagrees with the G.R. series but keeps the G.R. series', () => {
    const [r] = planGrRenumber(campuses, [st(1, 1, '7000', AS)]).rows;
    expect(r.new_gr).toBe('K-1-7000');
    expect(r.flags).toEqual(['CLASS_MISMATCH']);
  });

  it('blocks two students landing on the same new G.R.', () => {
    const plan = planGrRenumber(campuses, [
      st(1, 2, 'KF-A12'),
      st(2, 2, 'KFA12'),
    ]);
    expect(plan.blocking.map((r) => r.cc)).toEqual([1, 2]);
    expect(plan.changes).toEqual([]);
  });

  it('parses legacy G.R.s the way the old series did', () => {
    expect(parseLegacyGr('6581', '')).toEqual({ aLevel: false, num: 6581 });
    expect(parseLegacyGr('A-505', '')).toEqual({ aLevel: true, num: 505 });
    expect(parseLegacyGr('KF-A007', 'KF-A')).toEqual({ aLevel: false, num: 7 });
    expect(parseLegacyGr('A-N45', 'A-N')).toEqual({ aLevel: false, num: 45 });
    expect(parseLegacyGr('GEJ-12', '')).toBeNull();
  });
});
