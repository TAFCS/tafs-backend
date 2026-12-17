/**
 * TAFSD-758 / TAFSD-776: children who left, were expelled or graduated, through
 * the real app into a real Postgres.
 *
 * Families:
 * - ALL_LEFT: A1 left on 10 Nov 2026, A2 expelled with no leaving date.
 * - ALUMNI: A_APR graduated (Class of 2026, from O-Level I) and owes Rs 18,995
 *   on a released voucher, so their alumni portal and old records are locked.
 * - MIXED: B1 enrolled, GRAD graduated with nothing owed.
 *
 * Covered: the profile's `departure` for each status; the attendance cut-off and
 * the attendance notification feed; no scan push for a departed child; manual
 * exam-document release skips departed children; the notice feed and push
 * audience for the three families; the alumni lock (own dues only, each voucher
 * status, the lock flags and 403s) and the alumni endpoint's shape once unlocked.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma, ScanDirection } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { ZkAttendanceProcessorService } from '../../src/modules/attendance/zk-attendance-processor.service';
import { NoticeBoardService } from '../../src/modules/notice-board/notice-board.service';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CAMPUS_B,
  CLASS_APR,
  CLASS_AUG,
  FEE,
  STUDENT,
  USERS,
  YEAR,
  issueVoucher,
  seedSchool,
} from './helpers/fixtures';

const ALL_LEFT = 721;
const ALUMNI = 722;
const MIXED = 723;
const GRAD = 9201;
const OWED = 18995;

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let scheduleId: number;
let gradVoucherId: number;

const parent = (familyId: number) =>
  client(app, jwt.sign({ sub: familyId, familyId, userType: 'PARENT' }));
const at = (iso: string) => new Date(iso);

beforeAll(async () => {
  ({ app, prisma, jwt } = await bootApp());
  await seedSchool(prisma);
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "exam_document_notifications", "exam_documents", "exam_schedules", "notice_board_posts", "attendance_notifications", "attendance_student_daily", "student_progression_periods" RESTART IDENTITY CASCADE',
  );
  admin = client(app, tokenFor(jwt, USERS.admin));

  await prisma.families.createMany({
    data: [
      { id: ALL_LEFT, household_name: 'All Left', password_hash: 'x' },
      { id: ALUMNI, household_name: 'Alumni', password_hash: 'x' },
      { id: MIXED, household_name: 'Mixed', password_hash: 'x' },
    ],
  });
  await prisma.students.create({
    data: {
      cc: GRAD,
      full_name: 'Graduate Without Dues',
      status: 'ENROLLED',
      campus_id: CAMPUS_A,
      class_id: CLASS_AUG,
      gr_number: `GR-${GRAD}`,
      academic_year: YEAR,
    },
  });
  const fam = (cc: number, family_id: number) =>
    prisma.students.update({
      where: { cc },
      data: { family_id, academic_year: YEAR },
    });
  await fam(STUDENT.A1, ALL_LEFT);
  await fam(STUDENT.A2, ALL_LEFT);
  await fam(STUDENT.A_APR, ALUMNI);
  await fam(STUDENT.B1, MIXED);
  await fam(GRAD, MIXED);

  // An exam schedule for Class VI, campus A, issued to A1 while still enrolled.
  const schedule = await prisma.exam_schedules.create({
    data: {
      exam_schedule_campuses: { create: [{ campus_id: CAMPUS_A }] },
      academic_year: YEAR,
      title: 'FIRST SEMESTER ASSESSMENTS',
      fee_date: new Date('2026-12-01'),
      status: 'PUBLISHED',
      exam_schedule_classes: { create: [{ class_id: CLASS_AUG }] },
      exam_schedule_papers: {
        create: [
          {
            class_id: CLASS_AUG,
            paper_date: new Date('2026-12-14'),
            time_text: '8:00 – 11:30',
            subject: 'ENGLISH',
          },
        ],
      },
    },
  });
  scheduleId = schedule.id;
  const issued = await admin
    .post(`/exam-documents/schedules/${scheduleId}/documents`)
    .send({ student_ids: [STUDENT.A1] });
  expect(issued.headers['x-issued-count']).toBe('1');

  // Departures, the way the student actions record them.
  const period = (
    student_cc: number,
    change_type: string,
    valid_from: string,
    valid_to: string | null,
    extra: object = {},
  ) =>
    prisma.student_progression_periods.create({
      data: {
        student_cc,
        change_type,
        valid_from: at(valid_from),
        valid_to: valid_to ? at(valid_to) : null,
        campus_id: CAMPUS_A,
        ...extra,
      },
    });
  await period(
    STUDENT.A1,
    'ENROLLED',
    '2025-08-01T05:00:00Z',
    '2026-11-10T07:00:00Z',
    { class_id: CLASS_AUG, academic_year: YEAR },
  );
  await period(STUDENT.A1, 'LEFT', '2026-11-10T07:00:00Z', null, {
    class_id: CLASS_AUG,
    academic_year: YEAR,
  });
  await prisma.students.update({
    where: { cc: STUDENT.A1 },
    data: { status: 'LEFT' },
  });
  await prisma.students.update({
    where: { cc: STUDENT.A2 },
    data: { status: 'EXPELLED' },
  });

  await period(
    STUDENT.A_APR,
    'ENROLLED',
    '2024-08-01T05:00:00Z',
    '2025-08-01T05:00:00Z',
    { class_id: CLASS_AUG, academic_year: '2024-2025' },
  );
  await period(
    STUDENT.A_APR,
    'PROMOTED',
    '2025-08-01T05:00:00Z',
    '2026-07-22T05:00:00Z',
    { class_id: CLASS_APR, academic_year: '2025-2026' },
  );
  await period(STUDENT.A_APR, 'GRADUATED', '2026-07-22T05:00:00Z', null, {
    class_id: CLASS_APR,
    academic_year: YEAR,
  });
  await prisma.students.update({
    where: { cc: STUDENT.A_APR },
    data: {
      status: 'GRADUATED',
      graduated_from_class_id: CLASS_APR,
      graduated_academic_year: '2025-2026',
      doa: new Date('2024-08-01'),
    },
  });
  // 2025-26: 3 present, 1 late, 1 absent, 1 excused = 80%.
  const days: [string, 'PRESENT' | 'LATE' | 'ABSENT' | 'EXCUSED'][] = [
    ['2025-09-01', 'PRESENT'],
    ['2025-09-02', 'PRESENT'],
    ['2025-09-03', 'PRESENT'],
    ['2025-09-04', 'LATE'],
    ['2025-09-05', 'ABSENT'],
    ['2025-09-08', 'EXCUSED'],
  ];
  await prisma.attendance_student_daily.createMany({
    data: days.map(([d, status]) => ({
      student_cc: STUDENT.A_APR,
      campus_id: CAMPUS_A,
      date: new Date(d),
      status,
    })),
  });

  await period(GRAD, 'GRADUATED', '2026-07-22T05:00:00Z', null, {
    class_id: CLASS_AUG,
    academic_year: YEAR,
  });
  await prisma.students.update({
    where: { cc: GRAD },
    data: {
      status: 'GRADUATED',
      graduated_from_class_id: CLASS_AUG,
      graduated_academic_year: '2025-2026',
    },
  });

  // The graduate's own unpaid, released voucher.
  const fee = await prisma.student_fees.create({
    data: {
      student_id: STUDENT.A_APR,
      fee_type_id: FEE.MTF,
      month: 6,
      target_month: 6,
      academic_year: '2025-2026',
      amount: new Prisma.Decimal(OWED),
      amount_before_discount: new Prisma.Decimal(OWED),
      fee_date: new Date('2026-06-01'),
      status: 'NOT_ISSUED',
    },
  });
  gradVoucherId = await issueVoucher(prisma, STUDENT.A_APR, [fee.id]);
  await prisma.vouchers.update({
    where: { id: gradVoucherId },
    data: {
      released_to_parent_at: new Date(),
      total_payable_before_due: OWED,
      total_payable_after_due: OWED,
    },
  });
  // A sibling's dues never lock a graduate: B1 owes too.
  const sib = await prisma.student_fees.create({
    data: {
      student_id: STUDENT.B1,
      fee_type_id: FEE.MTF,
      month: 11,
      target_month: 11,
      academic_year: YEAR,
      amount: 5000,
      fee_date: new Date('2026-11-01'),
      status: 'NOT_ISSUED',
    },
  });
  const sibVoucher = await issueVoucher(prisma, STUDENT.B1, [sib.id]);
  await prisma.vouchers.update({
    where: { id: sibVoucher },
    data: { released_to_parent_at: new Date() },
  });
});

afterAll(async () => {
  await app?.close();
});

const departures = async (familyId: number) => {
  const res = await parent(familyId).get('/auth/parent/profile');
  expect(res.status).toBe(200);
  return Object.fromEntries(
    (res.body.data.students as any[]).map((s) => [s.cc, s.departure]),
  );
};

describe('the profile carries each child’s departure', () => {
  it('LEFT with its date, EXPELLED with none', async () => {
    const d = await departures(ALL_LEFT);
    expect(d[STUDENT.A1]).toEqual({
      status: 'LEFT',
      kind: 'LEFT',
      left_on: '2026-11-10',
      graduated_class: null,
      graduated_year: null,
      alumni_locked: false,
      alumni_dues: 0,
    });
    expect(d[STUDENT.A2]).toMatchObject({
      status: 'EXPELLED',
      kind: 'LEFT',
      left_on: null,
      alumni_locked: false,
    });
  });

  it('a graduate who owes is ALUMNI and locked with the amount the Fees tab shows', async () => {
    const d = await departures(ALUMNI);
    expect(d[STUDENT.A_APR]).toEqual({
      status: 'GRADUATED',
      kind: 'ALUMNI',
      left_on: '2026-07-22',
      graduated_class: 'O-Level I',
      graduated_year: 2026,
      alumni_locked: true,
      alumni_dues: OWED,
    });
    const summary = await parent(ALUMNI).get(
      `/fees/parent/student/${STUDENT.A_APR}/summary`,
    );
    expect(summary.body.data.outstandingBalance).toBe(OWED);
  });

  it('an enrolled child has none; a sibling’s dues do not lock a graduate', async () => {
    const d = await departures(MIXED);
    expect(d[STUDENT.B1]).toBeNull();
    expect(d[GRAD]).toMatchObject({
      kind: 'ALUMNI',
      alumni_locked: false,
      alumni_dues: 0,
      graduated_class: 'Class VI',
    });
  });
});

describe('attendance stops at the leaving date', () => {
  it('history has only days on or before it, and says when', async () => {
    const nov = await parent(ALL_LEFT).get(
      `/app/student/${STUDENT.A1}/attendance-history?month=2026-11`,
    );
    expect(nov.status).toBe(200);
    expect(nov.body.left_on).toBe('2026-11-10');
    expect(nov.body.days.map((d: any) => d.date)).toEqual(
      Array.from(
        { length: 10 },
        (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`,
      ),
    );
    const dec = await parent(ALL_LEFT).get(
      `/app/student/${STUDENT.A1}/attendance-history?month=2026-12`,
    );
    expect(dec.body.days).toEqual([]);
  });

  it('no leaving date: no cut-off', async () => {
    const res = await parent(ALL_LEFT).get(
      `/app/student/${STUDENT.A2}/attendance-history?month=2026-11`,
    );
    expect(res.body.left_on).toBeNull();
    expect(res.body.days).toHaveLength(30);
  });

  it('the notification feed drops scans after the leaving date', async () => {
    const note = (student_cc: number, scan: string) => ({
      family_id: ALL_LEFT,
      student_cc,
      direction: ScanDirection.IN,
      scan_time: at(scan),
      title: 'Arrived at School',
      body: 'x',
    });
    await prisma.attendance_notifications.createMany({
      data: [
        note(STUDENT.A1, '2026-11-10T07:30:00Z'),
        note(STUDENT.A1, '2026-11-11T07:30:00Z'),
        note(STUDENT.A2, '2026-12-01T07:30:00Z'),
      ],
    });
    const feed = await parent(ALL_LEFT).get('/attendance-notifications');
    expect(feed.status).toBe(200);
    expect(
      feed.body.data
        .map((n: any) => [n.student_cc, n.scan_time.slice(0, 10)])
        .sort(),
    ).toEqual([
      [STUDENT.A1, '2026-11-10'],
      [STUDENT.A2, '2026-12-01'],
    ]);
  });

  it('a scan sends no push for a departed child, and still does for an enrolled one', async () => {
    await prisma.attendance_notifications.deleteMany({});
    const zk = app.get(ZkAttendanceProcessorService);
    expect(
      await zk['sendScanNotification'](
        STUDENT.A1,
        { scan_time: at('2026-12-15T07:30:00Z') },
        ScanDirection.IN,
      ),
    ).toBe(false);
    expect(
      await zk['sendScanNotification'](
        GRAD,
        { scan_time: at('2026-12-15T07:30:00Z') },
        ScanDirection.IN,
      ),
    ).toBe(false);
    expect(await prisma.attendance_notifications.count()).toBe(0);
    expect(
      await zk['sendScanNotification'](
        STUDENT.B1,
        { scan_time: at('2026-12-15T07:30:00Z') },
        ScanDirection.IN,
      ),
    ).toBe(true);
    expect(
      await prisma.attendance_notifications.count({
        where: { student_cc: STUDENT.B1 },
      }),
    ).toBe(1);
  });
});

describe('manual exam-document release', () => {
  it('skips a departed child: no release row, reported with a reason', async () => {
    const res = await admin
      .post(`/exam-documents/schedules/${scheduleId}/documents/release`)
      .send({ student_ids: [STUDENT.A1] });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ released: 0, departed: 1 });
    expect(res.body.data.students).toEqual([
      {
        cc: STUDENT.A1,
        name: 'Test Student One',
        outcome: 'DEPARTED',
        reason: 'No longer enrolled (left, expelled or graduated)',
      },
    ]);
    expect(await prisma.exam_document_notifications.count()).toBe(0);
    expect(
      (
        await prisma.exam_documents.findFirstOrThrow({
          where: { student_id: STUDENT.A1 },
        })
      ).released_at,
    ).toBeNull();
  });
});

describe('notices', () => {
  let ids: Record<string, number>;
  beforeAll(async () => {
    const mk = async (
      title: string,
      over: Partial<Prisma.notice_board_postsUncheckedCreateInput> = {},
    ) =>
      (
        await prisma.notice_board_posts.create({
          data: { title, body: title, posted_by: USERS.admin.id, ...over },
        })
      ).id;
    ids = {
      schoolWide: await mk('school-wide'),
      classVI: await mk('class VI', { class_ids: [CLASS_AUG] }),
      alumni: await mk('alumni', {
        student_statuses: ['GRADUATED'],
        academic_years: [YEAR],
      }),
      enrolledA: await mk('enrolled campus A', {
        campus_ids: [CAMPUS_A],
        student_statuses: ['ENROLLED'],
        academic_years: [YEAR],
      }),
      campusB: await mk('campus B', { campus_ids: [CAMPUS_B] }),
    };
  });

  const feed = async (familyId: number) => {
    const res = await parent(familyId).get('/notice-board');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(
      Object.entries(ids).map(([k, v]) => [v, k]),
    );
    return (res.body as any[]).map((p) => byId[p.id]).sort();
  };

  it('a family whose children all left or were expelled gets none', async () => {
    expect(await feed(ALL_LEFT)).toEqual([]);
  });

  it('an alumni family gets school-wide and alumni posts', async () => {
    expect(await feed(ALUMNI)).toEqual(['alumni', 'schoolWide']);
  });

  it('a mixed family gets what its enrolled child matches, plus the graduate’s', async () => {
    expect(await feed(MIXED)).toEqual([
      'alumni',
      'campusB',
      'classVI',
      'schoolWide',
    ]);
  });

  it('the push audience follows the same rule', async () => {
    const svc = app.get(NoticeBoardService);
    const audience = async (key: string) => {
      const post = await prisma.notice_board_posts.findUniqueOrThrow({
        where: { id: ids[key] },
      });
      return (await svc['_resolveAudienceFamilyIds'](post))
        .filter((f) => [ALL_LEFT, ALUMNI, MIXED].includes(f))
        .sort();
    };
    expect(await audience('schoolWide')).toEqual([ALUMNI, MIXED]);
    expect(await audience('classVI')).toEqual([MIXED]);
    expect(await audience('alumni')).toEqual([ALUMNI, MIXED]);
    expect(await audience('enrolledA')).toEqual([]);
  });
});

describe('the alumni lock (TAFSD-776)', () => {
  let notificationId: number;
  beforeAll(async () => {
    // An exam document already sent to the graduate before they left.
    const doc = await prisma.exam_documents.create({
      data: {
        schedule_id: scheduleId,
        student_id: STUDENT.A_APR,
        doc_type: 'ADMIT_CARD',
        serial_no: 99,
        class_id: CLASS_AUG,
        campus_id: CAMPUS_A,
        issued_at: new Date(),
        issued_by: USERS.admin.username,
        released_at: new Date(),
      },
    });
    notificationId = (
      await prisma.exam_document_notifications.create({
        data: {
          family_id: ALUMNI,
          student_cc: STUDENT.A_APR,
          exam_document_id: doc.id,
          doc_type: 'ADMIT_CARD',
          title: 'Admit Card ready',
          body: 'x',
        },
      })
    ).id;
  });

  const setVoucher = (status: string) =>
    prisma.vouchers.update({ where: { id: gradVoucherId }, data: { status } });
  const locked = async () =>
    (await departures(ALUMNI))[STUDENT.A_APR].alumni_locked as boolean;

  it('403s only the alumni portal and the PDF; the lists answer 200, empty, with the lock flag', async () => {
    const p = parent(ALUMNI);
    for (const path of [
      `/app/student/${STUDENT.A_APR}/alumni`,
      `/exam-document-notifications/${notificationId}/pdf`,
    ]) {
      const res = await p.get(path);
      expect([path, res.status]).toEqual([path, 403]);
      // The error shape every build already handles, plus the amount.
      expect(res.body).toMatchObject({
        status: 403,
        code: 'ALUMNI_LOCKED',
        message: expect.stringContaining('pending fees') as string,
        data: { alumni_dues: OWED },
      });
    }

    // No 403 here: an older build reads an empty month and no cards.
    const att = await p.get(
      `/app/student/${STUDENT.A_APR}/attendance-history?month=2026-06`,
    );
    expect(att.status).toBe(200);
    expect(att.body).toMatchObject({
      days: [],
      alumni_locked: true,
      alumni_dues: OWED,
    });
    expect(att.body).toHaveProperty('mode');
    expect(att.body).toHaveProperty('timings');

    const one = await p.get(
      `/exam-document-notifications?student_cc=${STUDENT.A_APR}`,
    );
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      status: 200,
      data: [],
      alumni_locked: true,
      alumni_dues: OWED,
      locked_students: [{ student_cc: STUDENT.A_APR, alumni_dues: OWED }],
    });

    // In the family list the locked graduate's cards are left out.
    const all = await p.get('/exam-document-notifications');
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ data: [], alumni_locked: false });
  });

  it('an unlocked child carries alumni_locked: false beside the usual fields', async () => {
    const att = await parent(MIXED).get(
      `/app/student/${STUDENT.B1}/attendance-history?month=2026-11`,
    );
    expect(att.status).toBe(200);
    expect(att.body).toMatchObject({ alumni_locked: false, alumni_dues: 0 });
    expect(Array.isArray(att.body.days)).toBe(true);
  });

  it('never locks fees, the ledger or the profile', async () => {
    const p = parent(ALUMNI);
    expect(
      (await p.get(`/fees/parent/student/${STUDENT.A_APR}/summary`)).status,
    ).toBe(200);
    expect((await p.get(`/app/student/${STUDENT.A_APR}/ledger`)).status).toBe(
      200,
    );
    expect((await p.get('/auth/parent/profile')).status).toBe(200);
  });

  it('each owing status locks; paid, waived and void unlock', async () => {
    for (const s of ['UNPAID', 'OVERDUE', 'PARTIALLY_PAID', 'EXPIRED']) {
      await setVoucher(s);
      expect([s, await locked()]).toEqual([s, true]);
    }
    for (const s of ['PAID', 'WAIVED', 'VOID']) {
      await setVoucher(s);
      expect([s, await locked()]).toEqual([s, false]);
    }
    await setVoucher('UNPAID');
    expect(await locked()).toBe(true);
  });

  it('a voucher held back from parents does not lock', async () => {
    await prisma.vouchers.update({
      where: { id: gradVoucherId },
      data: { released_to_parent_at: null },
    });
    try {
      expect(await locked()).toBe(false);
    } finally {
      await prisma.vouchers.update({
        where: { id: gradVoucherId },
        data: { released_to_parent_at: new Date() },
      });
    }
  });

  it('once paid, the portal opens with the card, the years at TAFS and alumni notices', async () => {
    await setVoucher('PAID');
    const res = await parent(ALUMNI).get(
      `/app/student/${STUDENT.A_APR}/alumni`,
    );
    expect(res.status).toBe(200);
    expect(res.body.card).toEqual({
      full_name: 'Test Student April',
      initials: 'TA',
      photograph_url: null,
      class_of: 2026,
      graduated_class: 'O-Level I',
      campus: 'Test Campus A',
      gr_number: `GR-${STUDENT.A_APR}`,
      graduated_on: '2026-07-22',
    });
    expect(res.body.timeline).toEqual([
      {
        kind: 'JOINED',
        date: '2024-08-01',
        academic_year: '2024-2025',
        class_name: 'Class VI',
        campus: 'Test Campus A',
        attendance_percent: null,
      },
      {
        kind: 'YEAR',
        date: '2024-08-01',
        academic_year: '2024-2025',
        class_name: 'Class VI',
        campus: 'Test Campus A',
        attendance_percent: null,
      },
      {
        kind: 'YEAR',
        date: '2025-08-01',
        academic_year: '2025-2026',
        class_name: 'O-Level I',
        campus: 'Test Campus A',
        attendance_percent: 80,
      },
      {
        kind: 'GRADUATED',
        date: '2026-07-22',
        academic_year: '2025-2026',
        class_name: 'O-Level I',
        campus: 'Test Campus A',
        attendance_percent: null,
      },
    ]);
    expect(
      (res.body.notices as any[]).map((n) => [n.title, n.for_alumni]).sort(),
    ).toEqual([
      ['alumni', true],
      ['school-wide', false],
    ]);
    // Records open again.
    expect(
      (
        await parent(ALUMNI).get(
          `/exam-document-notifications?student_cc=${STUDENT.A_APR}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await parent(ALUMNI).get(
          `/app/student/${STUDENT.A_APR}/attendance-history?month=2026-06`,
        )
      ).status,
    ).toBe(200);
  });

  it('is for graduates only', async () => {
    expect(
      (await parent(ALL_LEFT).get(`/app/student/${STUDENT.A1}/alumni`)).status,
    ).toBe(404);
    expect(
      (await parent(MIXED).get(`/app/student/${STUDENT.B1}/alumni`)).status,
    ).toBe(404);
    expect(
      (await parent(MIXED).get(`/app/student/${STUDENT.A_APR}/alumni`)).status,
    ).toBe(403);
  });
});
