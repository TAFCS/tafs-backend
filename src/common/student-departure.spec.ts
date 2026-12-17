import {
  AlumniLockedException,
  NoticeAudience,
  NoticeChild,
  departureKind,
  endYearOfAcademicYear,
  isOnOrBeforeLeaving,
  karachiDateKey,
  noticeMatchesChild,
  noticePostWhereForChild,
  noticeStudentWhereForPost,
  toDeparture,
} from './student-departure';
import { releaseOutcome } from '../modules/exam-documents/exam-document-release';

// TAFSD-758 / TAFSD-776: the rules for children who left, were expelled or graduated.

const row = (
  over: Partial<Parameters<typeof toDeparture>[0]> = {},
): Parameters<typeof toDeparture>[0] => ({
  status: 'LEFT',
  graduated_at: null,
  graduated_academic_year: null,
  graduated_class: null,
  period_from: null,
  period_class: null,
  owing_vouchers: 0,
  dues: 0,
  ...over,
});

describe('departure kind and dates', () => {
  it('LEFT and EXPELLED are LEFT, GRADUATED is ALUMNI, others are not departed', () => {
    expect(departureKind('LEFT')).toBe('LEFT');
    expect(departureKind('EXPELLED')).toBe('LEFT');
    expect(departureKind('GRADUATED')).toBe('ALUMNI');
    for (const s of [
      'ENROLLED',
      'QUICK_ADMISSION',
      'SOFT_ADMISSION',
      null,
      undefined,
    ]) {
      expect(departureKind(s)).toBeNull();
    }
    expect(toDeparture(row({ status: 'ENROLLED' }))).toBeNull();
  });

  it('the leaving date is the Karachi date of the open period', () => {
    // 20:30 UTC on 14 Dec is 01:30 on 15 Dec in Karachi.
    expect(karachiDateKey(new Date('2026-12-14T20:30:00Z'))).toBe('2026-12-15');
    expect(karachiDateKey(new Date('2026-12-14T13:00:00Z'))).toBe('2026-12-14');
    expect(
      toDeparture(row({ period_from: new Date('2026-12-14T08:00:00Z') }))!
        .left_on,
    ).toBe('2026-12-14');
  });

  it('falls back to graduated_at, else no date', () => {
    expect(
      toDeparture(
        row({
          status: 'GRADUATED',
          graduated_at: new Date('2026-07-22T00:00:00Z'),
        }),
      )!.left_on,
    ).toBe('2026-07-22');
    expect(toDeparture(row({ status: 'EXPELLED' }))!.left_on).toBeNull();
  });

  it('a day counts while it is on or before the leaving date; no date cuts nothing', () => {
    expect(isOnOrBeforeLeaving('2026-12-14', '2026-12-14')).toBe(true);
    expect(isOnOrBeforeLeaving('2026-12-15', '2026-12-14')).toBe(false);
    expect(isOnOrBeforeLeaving('2030-01-01', null)).toBe(true);
  });

  it('"Class of" is the end year of the graduating academic year, else the year of leaving', () => {
    expect(endYearOfAcademicYear('2025-2026')).toBe(2026);
    expect(endYearOfAcademicYear('2025-26')).toBe(2026);
    expect(endYearOfAcademicYear('2026')).toBe(2026);
    expect(endYearOfAcademicYear('junk')).toBeNull();
    const grad = toDeparture(
      row({
        status: 'GRADUATED',
        graduated_academic_year: '2025-2026',
        graduated_class: 'A2',
        period_from: new Date('2026-07-22T06:00:00Z'),
      }),
    )!;
    expect(grad).toMatchObject({
      kind: 'ALUMNI',
      graduated_year: 2026,
      graduated_class: 'A2',
      left_on: '2026-07-22',
    });
    expect(
      toDeparture(
        row({
          status: 'GRADUATED',
          period_from: new Date('2027-04-26T06:00:00Z'),
          period_class: 'X',
        }),
      )!,
    ).toMatchObject({ graduated_year: 2027, graduated_class: 'X' });
  });

  it('LEFT / EXPELLED carry no class-of fields', () => {
    expect(
      toDeparture(
        row({
          status: 'LEFT',
          graduated_class: 'X',
          graduated_academic_year: '2025-2026',
        }),
      ),
    ).toMatchObject({
      graduated_class: null,
      graduated_year: null,
    });
  });
});

describe('the alumni lock (TAFSD-776)', () => {
  it('locks a graduate with an owing voucher and a balance, with the amount', () => {
    expect(
      toDeparture(
        row({ status: 'GRADUATED', owing_vouchers: 1, dues: '12500.00' }),
      ),
    ).toMatchObject({
      alumni_locked: true,
      alumni_dues: 12500,
    });
  });

  it('never locks LEFT or EXPELLED, whatever they owe', () => {
    for (const status of ['LEFT', 'EXPELLED']) {
      expect(
        toDeparture(row({ status, owing_vouchers: 3, dues: 90000 })),
      ).toMatchObject({
        alumni_locked: false,
        alumni_dues: 0,
      });
    }
  });

  it('unlocks once nothing is owed (paid, waived or void vouchers are not counted by the query)', () => {
    expect(
      toDeparture(row({ status: 'GRADUATED', owing_vouchers: 0, dues: null })),
    ).toMatchObject({
      alumni_locked: false,
      alumni_dues: 0,
    });
    // A voucher still marked UNPAID whose heads are all settled owes nothing.
    expect(
      toDeparture(row({ status: 'GRADUATED', owing_vouchers: 1, dues: 0 }))!
        .alumni_locked,
    ).toBe(false);
  });

  it('the 403 carries the code and the amount', () => {
    const e = new AlumniLockedException(4200);
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse()).toMatchObject({
      code: 'ALUMNI_LOCKED',
      data: { alumni_dues: 4200 },
    });
  });
});

describe('manual exam-document release skips departed children', () => {
  it('reports them as DEPARTED instead of releasing', () => {
    const base = {
      found: true,
      hasDocument: true,
      releasedAt: null,
      familyId: 5,
    };
    expect(releaseOutcome({ ...base, departed: true })).toBe('DEPARTED');
    expect(releaseOutcome({ ...base, departed: false })).toBe('RELEASED');
    // Already released stays already released.
    expect(
      releaseOutcome({ ...base, releasedAt: new Date(), departed: true }),
    ).toBe('ALREADY_RELEASED');
  });
});

// ── Notice matching ───────────────────────────────────────────────────────

const post = (over: Partial<NoticeAudience> = {}): NoticeAudience => ({
  campus_ids: [],
  class_ids: [],
  section_ids: [],
  student_statuses: [],
  academic_years: [],
  ...over,
});
const kid = (status: string, over: Partial<NoticeChild> = {}): NoticeChild => ({
  status,
  campus_id: 1,
  class_id: 12,
  section_id: 2,
  academic_year: '2026-2027',
  ...over,
});

const POSTS: Record<string, NoticeAudience> = {
  schoolWide: post(),
  campusWide: post({ campus_ids: [1] }),
  otherCampus: post({ campus_ids: [2] }),
  oneClass: post({ class_ids: [12] }),
  oneYear: post({ academic_years: ['2026-2027'] }),
  enrolledOnly: post({ student_statuses: ['ENROLLED'] }),
  forAlumni: post({ student_statuses: ['GRADUATED'] }),
  forLeft: post({ student_statuses: ['LEFT', 'EXPELLED'] }),
};

const EXPECTED: Record<string, string[]> = {
  ENROLLED: ['schoolWide', 'campusWide', 'oneClass', 'oneYear', 'enrolledOnly'],
  QUICK_ADMISSION: ['schoolWide', 'campusWide', 'oneClass', 'oneYear'],
  GRADUATED: ['schoolWide', 'campusWide', 'forAlumni'],
  LEFT: ['forLeft'],
  EXPELLED: ['forLeft'],
};

// Evaluates the Prisma filters against plain rows, for the operators these builders use.
function matches(r: any, w: any): boolean {
  if (!w) return false;
  return Object.entries<any>(w).every(([k, v]) => {
    if (k === 'AND') return (v as any[]).every((x) => matches(r, x));
    if (k === 'OR') return (v as any[]).some((x) => matches(r, x));
    const val = r[k];
    if (v === null || typeof v !== 'object') return val === v;
    if ('isEmpty' in v) return (val.length === 0) === v.isEmpty;
    if ('has' in v) return val.includes(v.has);
    if ('in' in v) return v.in.includes(val);
    if ('notIn' in v) return !v.notIn.includes(val);
    throw new Error(`unhandled ${k}: ${JSON.stringify(v)}`);
  });
}

describe('noticeMatchesChild: one rule for the feed and the push audience', () => {
  for (const [status, want] of Object.entries(EXPECTED)) {
    it(`a ${status} child`, () => {
      const c = kid(status);
      const got = Object.keys(POSTS).filter((k) =>
        noticeMatchesChild(POSTS[k], c),
      );
      expect(got).toEqual(want);
      // The feed's post filter and the push's student filter agree with it.
      const feed = Object.keys(POSTS).filter((k) =>
        matches(POSTS[k], noticePostWhereForChild(c)),
      );
      expect(feed).toEqual(want);
      const push = Object.keys(POSTS).filter((k) =>
        matches(c, noticeStudentWhereForPost(POSTS[k])),
      );
      expect(push).toEqual(want);
    });
  }

  it("a campus list matches a graduate's last campus only", () => {
    expect(noticeMatchesChild(POSTS.otherCampus, kid('GRADUATED'))).toBe(false);
    expect(
      noticeMatchesChild(POSTS.campusWide, kid('GRADUATED', { campus_id: 2 })),
    ).toBe(false);
  });

  it('a post for alumni of one year still checks the year', () => {
    const p = post({
      student_statuses: ['GRADUATED'],
      academic_years: ['2027-2028'],
    });
    expect(noticeMatchesChild(p, kid('GRADUATED'))).toBe(false);
    expect(
      noticeMatchesChild(p, kid('GRADUATED', { academic_year: '2027-2028' })),
    ).toBe(true);
  });
});
