import { ForbiddenException } from '@nestjs/common';
import { Prisma, student_status } from '@prisma/client';
import { isDepartureStatus } from '../constants/student-return-mode.constant';

/**
 * TAFSD-758: what the parent app knows about a child who is no longer enrolled.
 * Every rule about departed children lives here so the profile, attendance,
 * pushes, exam documents and notices agree.
 *
 * Departed = LEFT, EXPELLED or GRADUATED (`isDepartureStatus`). GRADUATED is the
 * ALUMNI kind; LEFT and EXPELLED are the LEFT kind (the app words EXPELLED
 * differently, the rules don't). Readmission puts the status back to ENROLLED,
 * so a returning child leaves this state on their own.
 */
export type DepartureKind = 'LEFT' | 'ALUMNI';

export interface StudentDeparture {
  status: 'LEFT' | 'EXPELLED' | 'GRADUATED';
  kind: DepartureKind;
  /** Karachi date of the open progression period for this status, else `graduated_at`. */
  left_on: string | null;
  /** The class a graduate finished, e.g. "A2". */
  graduated_class: string | null;
  /** "Class of 2026": the end year of `graduated_academic_year`, else the year of `left_on`. */
  graduated_year: number | null;
  /**
   * TAFSD-776: a graduate with any voucher of their own still owed (UNPAID,
   * OVERDUE, PARTIALLY_PAID, EXPIRED) has the alumni portal and their old
   * records locked. Always false for LEFT / EXPELLED. Live, never stored.
   */
  alumni_locked: boolean;
  /** What the graduate still owes on those vouchers, as the Fees tab counts it. 0 when not locked. */
  alumni_dues: number;
}

/** Voucher statuses that still owe money and so lock a graduate's alumni portal. */
export const ALUMNI_LOCKING_VOUCHER_STATUSES = [
  'UNPAID',
  'OVERDUE',
  'PARTIALLY_PAID',
  'EXPIRED',
] as const;

export function departureKind(
  status: string | null | undefined,
): DepartureKind | null {
  if (!isDepartureStatus(status)) return null;
  return status === 'GRADUATED' ? 'ALUMNI' : 'LEFT';
}

/** YYYY-MM-DD in Asia/Karachi (UTC+5, no DST) for a stored UTC instant. */
export function karachiDateKey(at: Date): string {
  return new Date(at.getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** "2025-2026" / "2025-26" / "2026" → 2026. Null when it can't be read. */
export function endYearOfAcademicYear(
  academicYear: string | null | undefined,
): number | null {
  const m = (academicYear ?? '')
    .trim()
    .match(/^(\d{4})(?:\s*[-/]\s*(\d{2}|\d{4}))?$/);
  if (!m) return null;
  if (!m[2]) return Number(m[1]);
  if (m[2].length === 4) return Number(m[2]);
  return Number(m[1].slice(0, 2) + m[2]);
}

/** The day after `left_on` at UTC midnight, the first instant a cut-off hides. */
export function dayAfter(leftOn: string): Date {
  const d = new Date(`${leftOn}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

/** True when a YYYY-MM-DD day is still inside the child's time at school. */
export function isOnOrBeforeLeaving(
  dateKey: string,
  leftOn: string | null,
): boolean {
  return leftOn == null || dateKey <= leftOn;
}

type DepartureRow = {
  cc: number;
  status: string;
  graduated_at: Date | null;
  graduated_academic_year: string | null;
  graduated_class: string | null;
  period_from: Date | null;
  period_class: string | null;
  owing_vouchers: number;
  dues: Prisma.Decimal | number | string | null;
};

/** Shapes one row of `departureFor`'s query. Pure, for the unit spec. */
export function toDeparture(
  row: Omit<DepartureRow, 'cc'>,
): StudentDeparture | null {
  const kind = departureKind(row.status);
  if (!kind) return null;
  const leftOn = row.period_from
    ? karachiDateKey(row.period_from)
    : row.graduated_at
      ? row.graduated_at.toISOString().slice(0, 10)
      : null;
  const alumni = kind === 'ALUMNI';
  const dues = alumni ? Math.round(Number(row.dues ?? 0)) : 0;
  const locked = alumni && row.owing_vouchers > 0 && dues > 0;
  return {
    status: row.status as StudentDeparture['status'],
    kind,
    left_on: leftOn,
    graduated_class: alumni
      ? (row.graduated_class ?? row.period_class ?? null)
      : null,
    graduated_year: alumni
      ? (endYearOfAcademicYear(row.graduated_academic_year) ??
        (leftOn ? Number(leftOn.slice(0, 4)) : null))
      : null,
    alumni_locked: locked,
    alumni_dues: locked ? dues : 0,
  };
}

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * The departure of each student, in one query. A student who is not departed
 * (or not found) maps to null.
 *
 * The graduate's dues mirror `VouchersService.normalizeVoucher`'s
 * `total_balance` for each owing voucher the parent can see (released to the
 * app): unpaid non-waived heads, less unused discount, plus the unpaid late fee
 * once the due date has passed (Karachi), plus unpaid arrear surcharges. So the
 * amount matches the Fees tab's outstanding balance for that child.
 */
export async function departureFor(
  db: Db,
  ccs: number[],
): Promise<Map<number, StudentDeparture | null>> {
  const out = new Map<number, StudentDeparture | null>(
    ccs.map((cc) => [cc, null]),
  );
  const ids = [...new Set(ccs.filter((cc) => Number.isInteger(cc)))];
  if (!ids.length) return out;

  const rows = await db.$queryRaw<DepartureRow[]>(Prisma.sql`
    SELECT s.cc,
           s.status::text AS status,
           s.graduated_at,
           s.graduated_academic_year,
           gc.description AS graduated_class,
           p.valid_from AS period_from,
           pc.description AS period_class,
           COALESCE(d.owing_vouchers, 0)::int AS owing_vouchers,
           COALESCE(d.dues, 0) AS dues
      FROM students s
      LEFT JOIN classes gc ON gc.id = s.graduated_from_class_id
      LEFT JOIN LATERAL (
        SELECT pp.valid_from, pp.class_id
          FROM student_progression_periods pp
         WHERE pp.student_cc = s.cc AND pp.valid_to IS NULL AND pp.change_type = s.status::text
         ORDER BY pp.valid_from DESC
         LIMIT 1
      ) p ON true
      LEFT JOIN classes pc ON pc.id = p.class_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS owing_vouchers, SUM(vb.balance) AS dues
          FROM (
            SELECT GREATEST(h.rem - h.disc, 0)
                   + CASE WHEN (now() AT TIME ZONE 'Asia/Karachi')::date > v.due_date
                          THEN GREATEST(GREATEST(COALESCE(v.total_payable_after_due, 0) - COALESCE(v.total_payable_before_due, 0), 0)
                                        - COALESCE(v.late_fee_deposited, 0), 0)
                          ELSE 0 END
                   + COALESCE(sc.rem, 0) AS balance
              FROM vouchers v
              LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(CASE WHEN NOT sf.is_discount AND NOT vh.waived AND sf.status IS DISTINCT FROM 'WAIVED'
                                         THEN GREATEST(COALESCE(sf.amount, sf.amount_before_discount, 0) - COALESCE(sf.amount_paid, 0), 0)
                                         ELSE 0 END), 0) AS rem,
                       COALESCE(SUM(CASE WHEN sf.is_discount
                                         THEN GREATEST(COALESCE(sf.amount, 0) - COALESCE(sf.amount_paid, 0), 0)
                                         ELSE 0 END), 0) AS disc
                  FROM voucher_heads vh
                  JOIN student_fees sf ON sf.id = vh.student_fee_id
                 WHERE vh.voucher_id = v.id
              ) h ON true
              LEFT JOIN LATERAL (
                SELECT GREATEST(SUM(a.amount) - SUM(a.amount_paid), 0) AS rem
                  FROM voucher_arrear_surcharges a
                 WHERE a.voucher_id = v.id AND NOT a.waived
              ) sc ON true
             WHERE v.student_id = s.cc
               AND v.released_to_parent_at IS NOT NULL
               AND v.status IN (${Prisma.join([...ALUMNI_LOCKING_VOUCHER_STATUSES])})
          ) vb
      ) d ON s.status = 'GRADUATED'
     WHERE s.cc IN (${Prisma.join(ids)})
       AND s.status IN ('LEFT', 'EXPELLED', 'GRADUATED')
  `);

  for (const r of rows)
    out.set(
      Number(r.cc),
      toDeparture({ ...r, owing_vouchers: Number(r.owing_vouchers) }),
    );
  return out;
}

/** One student's departure, or null when enrolled. */
export async function departureOf(
  db: Db,
  cc: number,
): Promise<StudentDeparture | null> {
  return (await departureFor(db, [cc])).get(cc) ?? null;
}

export const ALUMNI_LOCKED = 'ALUMNI_LOCKED';

/**
 * 403 for a graduate's locked records. The body carries `code: ALUMNI_LOCKED`
 * and `data.alumni_dues` (see HttpExceptionFilter), so the app can say how much
 * clears it.
 */
export class AlumniLockedException extends ForbiddenException {
  constructor(alumniDues: number) {
    super({
      code: ALUMNI_LOCKED,
      message: `Clear Rs ${alumniDues.toLocaleString('en-US')} in pending fees to unlock these records.`,
      data: { alumni_dues: alumniDues },
    });
  }
}

/** Throws AlumniLockedException when this student is a locked graduate. */
export async function assertNotAlumniLocked(
  db: Db,
  cc: number,
): Promise<StudentDeparture | null> {
  const dep = await departureOf(db, cc);
  if (dep?.alumni_locked) throw new AlumniLockedException(dep.alumni_dues);
  return dep;
}

// ── Notices (TAFSD-758 §6) ─────────────────────────────────────────────────

export type NoticeAudience = {
  campus_ids: number[];
  class_ids: number[];
  section_ids: number[];
  student_statuses: string[];
  academic_years: string[];
};

export type NoticeChild = {
  status: string | null;
  campus_id: number | null;
  class_id: number | null;
  section_id: number | null;
  academic_year: string | null;
};

/** No class, section or year list and no status list. A campus list may be set. */
export function isSchoolWideForAlumni(post: NoticeAudience): boolean {
  return (
    post.class_ids.length === 0 &&
    post.section_ids.length === 0 &&
    post.academic_years.length === 0 &&
    post.student_statuses.length === 0
  );
}

/** Today's rule for one child: every list the post sets must contain the child's value. */
function matchesEveryList(post: NoticeAudience, c: NoticeChild): boolean {
  const hit = <T>(list: T[], v: T | null) =>
    list.length === 0 || (v != null && list.includes(v));
  return (
    hit(post.campus_ids, c.campus_id) &&
    hit(post.class_ids, c.class_id) &&
    hit(post.section_ids, c.section_id) &&
    hit(post.student_statuses, c.status) &&
    hit(post.academic_years, c.academic_year)
  );
}

/**
 * Whether a scoped (not per-student) notice reaches this child. One rule for
 * the feed and the push audience:
 * - a child who is not departed matches as before;
 * - a post whose `student_statuses` names the child's departure status matches
 *   them as before (explicit targeting wins);
 * - otherwise a graduate matches only a school-wide post (a campus list matches
 *   their last campus);
 * - otherwise a LEFT / EXPELLED child matches nothing.
 */
export function noticeMatchesChild(
  post: NoticeAudience,
  c: NoticeChild,
): boolean {
  if (!isDepartureStatus(c.status)) return matchesEveryList(post, c);
  if (post.student_statuses.includes(c.status!))
    return matchesEveryList(post, c);
  if (c.status === 'GRADUATED' && isSchoolWideForAlumni(post))
    return matchesEveryList(post, c);
  return false;
}

type PostWhere = Prisma.notice_board_postsWhereInput;
const listHas = (empty: PostWhere, has: PostWhere | null): PostWhere => ({
  OR: has ? [empty, has] : [empty],
});

function everyListWhere(c: NoticeChild): PostWhere[] {
  return [
    listHas(
      { campus_ids: { isEmpty: true } },
      c.campus_id ? { campus_ids: { has: c.campus_id } } : null,
    ),
    listHas(
      { class_ids: { isEmpty: true } },
      c.class_id ? { class_ids: { has: c.class_id } } : null,
    ),
    listHas(
      { section_ids: { isEmpty: true } },
      c.section_id ? { section_ids: { has: c.section_id } } : null,
    ),
    listHas(
      { student_statuses: { isEmpty: true } },
      c.status
        ? { student_statuses: { has: c.status as student_status } }
        : null,
    ),
    listHas(
      { academic_years: { isEmpty: true } },
      c.academic_year ? { academic_years: { has: c.academic_year } } : null,
    ),
  ];
}

/** `noticeMatchesChild` as a Prisma filter on posts, for the family feed. Null = matches nothing. */
export function noticePostWhereForChild(c: NoticeChild): PostWhere | null {
  if (!isDepartureStatus(c.status)) return { AND: everyListWhere(c) };
  const status = c.status as student_status;
  const explicit: PostWhere = {
    AND: [{ student_statuses: { has: status } }, ...everyListWhere(c)],
  };
  if (status !== 'GRADUATED') return explicit;
  const schoolWide: PostWhere = {
    AND: [
      { class_ids: { isEmpty: true } },
      { section_ids: { isEmpty: true } },
      { academic_years: { isEmpty: true } },
      { student_statuses: { isEmpty: true } },
      listHas(
        { campus_ids: { isEmpty: true } },
        c.campus_id ? { campus_ids: { has: c.campus_id } } : null,
      ),
    ],
  };
  return { OR: [explicit, schoolWide] };
}

/** `noticeMatchesChild` as a Prisma filter on students, for the push audience. */
export function noticeStudentWhereForPost(
  post: NoticeAudience,
): Prisma.studentsWhereInput {
  const lists: Prisma.studentsWhereInput[] = [
    post.campus_ids.length ? { campus_id: { in: post.campus_ids } } : {},
    post.class_ids.length ? { class_id: { in: post.class_ids } } : {},
    post.section_ids.length ? { section_id: { in: post.section_ids } } : {},
    post.student_statuses.length
      ? { status: { in: post.student_statuses as student_status[] } }
      : {},
    post.academic_years.length
      ? { academic_year: { in: post.academic_years } }
      : {},
  ];
  const departed = ['LEFT', 'EXPELLED', 'GRADUATED'] as student_status[];
  const explicitDeparted = post.student_statuses.filter((s) =>
    isDepartureStatus(s),
  ) as student_status[];
  const or: Prisma.studentsWhereInput[] = [
    { AND: [{ status: { notIn: departed } }, ...lists] },
  ];
  if (explicitDeparted.length)
    or.push({ AND: [{ status: { in: explicitDeparted } }, ...lists] });
  if (isSchoolWideForAlumni(post))
    or.push({ AND: [{ status: 'GRADUATED' }, ...lists] });
  return { OR: or };
}
