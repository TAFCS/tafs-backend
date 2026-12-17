/**
 * TAFSD-787 step 1: a saved mark always shows.
 *
 * An AS student keeps every lesson they were marked in, in roll call and in the
 * parent app, after they drop the subject, leave the school or the timetable
 * moves. On the Teaching Groups page, removing an AS/A2 student from a subject
 * covers its theory and practical groups together.
 *
 * Students join through the API, so their tick and their group place both exist.
 * The file holds whether a group's list is stored or worked out from the ticks
 * (step 2).
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CLASS_AUG,
  SECTION,
  USERS,
  seedSchool,
} from './helpers/fixtures';

const AS = 20;
const FAMILY = 787;
const KEEPS = 7001;
const DROPS = 7002;
const UNMARKED = 7003;
const LEAVES = 7004;
const ALL = [KEEPS, DROPS, UNMARKED, LEAVES];

// 2026-11-02 is a Monday.
const MONDAY = '2026-11-02';
const WEDNESDAY = '2026-11-04';
const SATURDAY = '2026-11-07';
const SUNDAY = '2026-11-08';
const MONTH = '2026-11';

/** The year the parent app reads today's timetable for. */
const now = new Date();
const startYear =
  now.getUTCMonth() >= 7 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
const YEAR = `${startYear}-${startYear + 1}`;

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let parent: ReturnType<typeof client>;
let biology: number;
let maths: number;
let teacher: number;
let practicalTeacher: number;
let theory: number;
let practical: number;
let mathsGroup: number;
const node: Record<string, number> = {};

type Mark = 'PRESENT' | 'ABSENT' | 'LATE' | 'EXCUSED';
type Period = {
  block_number: number;
  start_time: string | null;
  subject: { name: string } | null;
  teacher: { full_name: string } | null;
  status: string;
};
type Day = {
  date: string;
  status: string | null;
  periods: Period[];
  holiday_type: string | null;
};

const enrol = (groupId: number, students: number[]) =>
  admin
    .post(`/teaching-groups/${groupId}/enrollments`)
    .send({ student_ids: students, academic_year: YEAR })
    .expect(201);
const removeFrom = (groupId: number, student: number) =>
  admin
    .delete(`/teaching-groups/${groupId}/enrollments/${student}`)
    .expect(200);
/** Takes a student out of Biology, whichever groups still hold them. */
async function dropBiology(student: number) {
  for (const g of [theory, practical]) {
    await admin.delete(`/teaching-groups/${g}/enrollments/${student}`);
  }
}
const inGroup = async (groupId: number) =>
  (
    await prisma.student_subject_enrollments.findMany({
      where: { teaching_group_id: groupId },
      select: { student_id: true },
      orderBy: { student_id: 'asc' },
    })
  ).map((r) => r.student_id);
const openTick = (student: number, nodeId: number) =>
  prisma.student_subject_choices.count({
    where: { student_id: student, node_id: nodeId, ends_on: null },
  });

/** A submitted lesson, recorded the way roll call leaves it. */
async function lesson(
  groupId: number,
  date: string,
  period: number,
  marks: Record<number, Mark>,
  extra: Partial<Prisma.attendance_roll_sessionsUncheckedCreateInput> = {},
) {
  const group = await prisma.teaching_groups.findUniqueOrThrow({
    where: { id: groupId },
  });
  return prisma.attendance_roll_sessions.create({
    data: {
      campus_id: CAMPUS_A,
      class_id: AS,
      teaching_group_id: groupId,
      session_date: new Date(date),
      period,
      status: 'SUBMITTED',
      snapshot_subject_id: group.subject_id,
      snapshot_employee_id: group.employee_id,
      attendance_roll_records: {
        create: Object.entries(marks).map(([cc, status]) => ({
          student_cc: Number(cc),
          status,
        })),
      },
      ...extra,
    },
  });
}

async function slot(groupId: number, dayOfWeek: number, block: number) {
  const group = await prisma.teaching_groups.findUniqueOrThrow({
    where: { id: groupId },
  });
  const timetable = await prisma.timetables.create({
    data: {
      campus_id: CAMPUS_A,
      class_id: AS,
      teaching_group_id: groupId,
      academic_year: YEAR,
      effective_from: new Date('2026-08-01'),
    },
  });
  return prisma.timetable_slots.create({
    data: {
      timetable_id: timetable.id,
      day_of_week: dayOfWeek,
      block_number: block,
      subject_id: group.subject_id,
      employee_id: group.employee_id,
    },
  });
}

const open = async (id: number) =>
  (await admin.get(`/attendance/roll-sessions/${id}`).expect(200)).body
    .data as {
    status: string;
    roster: { student: { cc: number }; record: { status: string } | null }[];
  };
const rosterOf = async (id: number) =>
  (await open(id)).roster.map((r) => [r.student.cc, r.record?.status ?? null]);

async function day(student: number, date: string): Promise<Day> {
  const res = await parent
    .get(`/app/student/${student}/attendance-history?month=${MONTH}`)
    .expect(200);
  const body = res.body.data ?? res.body;
  return (body.days as Day[]).find((d) => d.date === date)!;
}
const lessonsOn = async (student: number, date: string) =>
  (await day(student, date)).periods.map((p) => [
    p.block_number,
    p.subject?.name,
    p.status,
  ]);

beforeAll(async () => {
  ({ app, prisma, jwt } = await bootApp());
  await seedSchool(prisma);
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "subject_trees", "teaching_groups", "subjects", "employee_profiles", "class_timetable_periods" RESTART IDENTITY CASCADE',
  );
  admin = client(app, tokenFor(jwt, USERS.admin));
  parent = client(
    app,
    jwt.sign({ sub: FAMILY, familyId: FAMILY, userType: 'PARENT' }),
  );

  await prisma.classes.create({
    data: {
      id: AS,
      description: 'AS',
      class_code: 'AS',
      academic_system: 'A-Level',
    },
  });
  await prisma.campus_classes.create({
    data: { campus_id: CAMPUS_A, class_id: AS },
  });
  await prisma.families.create({
    data: { id: FAMILY, household_name: 'Lesson Lists', password_hash: 'x' },
  });
  biology = (await prisma.subjects.create({ data: { name: 'BIOLOGY' } })).id;
  maths = (await prisma.subjects.create({ data: { name: 'MATHEMATICS' } })).id;
  const employee = (code: string, name: string) =>
    prisma.employee_profiles.create({
      data: {
        employee_code: code,
        full_name: name,
        campus_id: CAMPUS_A,
        monthly_pay: new Prisma.Decimal(1),
        join_date: new Date('2024-01-01'),
      },
    });
  teacher = (await employee('T787A', 'Theory Teacher')).id;
  practicalTeacher = (await employee('T787B', 'Practical Teacher')).id;

  const tree = async (classId: number) =>
    prisma.subject_trees.create({
      data: {
        academic_year: YEAR,
        kind: 'CLASS',
        class_id: classId,
        nodes: {
          create: [biology, maths].map((subject_id) => ({
            subject_id,
            is_compulsory: false,
          })),
        },
      },
      include: { nodes: true },
    });
  for (const n of (await tree(AS)).nodes) {
    node[n.subject_id === biology ? 'BIOLOGY' : 'MATHS'] = n.id;
  }
  for (const n of (await tree(CLASS_AUG)).nodes) {
    if (n.subject_id === biology) node.BIOLOGY_VI = n.id;
  }
  await prisma.class_timetable_periods.createMany({
    data: [1, 2, 3, 4].map((block) => ({
      campus_id: CAMPUS_A,
      class_id: AS,
      block_number: block,
      start_time: new Date(Date.UTC(1970, 0, 1, 7 + block)),
      end_time: new Date(Date.UTC(1970, 0, 1, 7 + block, 40)),
      label: `Period ${block}`,
    })),
  });
});

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "class_session_reschedules", "attendance_roll_sessions", "timetables", "teaching_groups", "student_subject_choices" RESTART IDENTITY CASCADE',
  );
  await prisma.students.deleteMany({ where: { cc: { in: ALL } } });
  await prisma.students.createMany({
    data: ALL.map((cc) => ({
      cc,
      full_name: `Student ${cc}`,
      status: 'ENROLLED' as const,
      campus_id: CAMPUS_A,
      class_id: AS,
      section_id: SECTION,
      family_id: FAMILY,
      academic_year: YEAR,
    })),
  });
  const group = async (
    subject_id: number,
    employee_id: number,
    label?: string,
  ) =>
    (
      await prisma.teaching_groups.create({
        data: {
          campus_id: CAMPUS_A,
          class_id: AS,
          subject_id,
          employee_id,
          academic_year: YEAR,
          label,
        },
      })
    ).id;
  theory = await group(biology, teacher);
  practical = await group(biology, practicalTeacher, 'Biology Practical');
  mathsGroup = await group(maths, teacher);
  for (const g of [theory, practical, mathsGroup]) await enrol(g, ALL);
});

afterAll(async () => {
  await app?.close();
});

describe('roll call keeps everyone who has a mark on the lesson', () => {
  it('shows a student who dropped the subject, with their mark', async () => {
    const s = await lesson(theory, MONDAY, 1, {
      [KEEPS]: 'PRESENT',
      [DROPS]: 'ABSENT',
    });
    await dropBiology(DROPS);
    expect(await rosterOf(s.id)).toEqual([
      [KEEPS, 'PRESENT'],
      [DROPS, 'ABSENT'],
      [UNMARKED, null],
      [LEAVES, null],
    ]);
  });

  it('leaves out a student who dropped the subject and was never marked', async () => {
    const s = await lesson(theory, MONDAY, 1, { [KEEPS]: 'PRESENT' });
    await dropBiology(UNMARKED);
    expect((await rosterOf(s.id)).map(([cc]) => cc)).toEqual([
      KEEPS,
      DROPS,
      LEAVES,
    ]);
  });

  it('shows a student who has since left the school', async () => {
    const s = await lesson(theory, MONDAY, 1, {
      [KEEPS]: 'PRESENT',
      [LEAVES]: 'PRESENT',
    });
    await prisma.students.update({
      where: { cc: LEAVES },
      data: { status: 'LEFT' },
    });
    expect(await rosterOf(s.id)).toContainEqual([LEAVES, 'PRESENT']);
  });

  it('lets a dropped student’s saved mark be corrected', async () => {
    const s = await lesson(theory, MONDAY, 1, { [DROPS]: 'ABSENT' });
    await dropBiology(DROPS);
    await admin
      .put(`/attendance/roll-sessions/${s.id}`)
      .send({ records: [{ student_cc: DROPS, status: 'PRESENT' }] })
      .expect(200);
    expect(await rosterOf(s.id)).toContainEqual([DROPS, 'PRESENT']);
  });

  it('still refuses a mark for someone who neither takes the subject nor was marked', async () => {
    const s = await lesson(theory, MONDAY, 1, { [KEEPS]: 'PRESENT' });
    await dropBiology(UNMARKED);
    await admin
      .put(`/attendance/roll-sessions/${s.id}`)
      .send({ records: [{ student_cc: UNMARKED, status: 'PRESENT' }] })
      .expect(400);
  });

  it('does not let a dropped student’s mark stand in for one that is missing', async () => {
    const s = await lesson(
      theory,
      MONDAY,
      1,
      { [DROPS]: 'PRESENT' },
      { status: 'DRAFT' },
    );
    await dropBiology(DROPS);
    const mark = (ccs: number[], submit: boolean) =>
      admin.put(`/attendance/roll-sessions/${s.id}`).send({
        records: ccs.map((student_cc) => ({ student_cc, status: 'PRESENT' })),
        submit,
      });
    // Three take Biology; two of them plus the dropped student make three marks.
    const refused = await mark([KEEPS, LEAVES], true).expect(400);
    expect(JSON.stringify(refused.body)).toContain(
      'All 4 students must be marked before submitting (3 marked)',
    );
    expect((await open(s.id)).status).toBe('DRAFT');
    await mark([UNMARKED], true).expect(200);
    expect((await open(s.id)).status).toBe('SUBMITTED');
  });

  it('carries a makeup mark to the missed lesson when the student drops before it is submitted', async () => {
    const monday = await slot(theory, 1, 1);
    const makeup = await lesson(
      theory,
      WEDNESDAY,
      3,
      {
        [KEEPS]: 'PRESENT',
        [DROPS]: 'PRESENT',
        [UNMARKED]: 'ABSENT',
        [LEAVES]: 'PRESENT',
      },
      { status: 'DRAFT', session_kind: 'MAKEUP' },
    );
    const booking = await prisma.class_session_reschedules.create({
      data: {
        teaching_group_id: theory,
        source_timetable_slot_id: monday.id,
        source_date: new Date(MONDAY),
        makeup_date: new Date(WEDNESDAY),
        makeup_period: 3,
        makeup_roll_session_id: makeup.id,
      },
    });
    await dropBiology(DROPS);
    await admin
      .put(`/attendance/roll-sessions/${makeup.id}`)
      .send({ submit: true })
      .expect(200);
    const { source_roll_session_id } =
      await prisma.class_session_reschedules.findUniqueOrThrow({
        where: { id: booking.id },
      });
    const missed = await prisma.attendance_roll_records.findMany({
      where: { session_id: source_roll_session_id! },
      orderBy: { student_cc: 'asc' },
    });
    expect(missed.map((r) => [r.student_cc, r.status])).toEqual([
      [KEEPS, 'EXCUSED'],
      [DROPS, 'EXCUSED'],
      [UNMARKED, 'ABSENT'],
      [LEAVES, 'EXCUSED'],
    ]);
  });
});

describe('the parent app keeps every lesson the child was marked in', () => {
  it('shows a lesson of a subject the child has dropped, with its time, subject and teacher', async () => {
    await slot(theory, 1, 1);
    await slot(mathsGroup, 1, 2);
    await lesson(theory, MONDAY, 1, { [DROPS]: 'ABSENT', [KEEPS]: 'PRESENT' });
    await lesson(mathsGroup, MONDAY, 2, {
      [DROPS]: 'PRESENT',
      [KEEPS]: 'PRESENT',
    });
    await dropBiology(DROPS);
    const monday = await day(DROPS, MONDAY);
    expect(
      monday.periods.map((p) => [p.block_number, p.subject?.name, p.status]),
    ).toEqual([
      [1, 'BIOLOGY', 'ABSENT'],
      [2, 'MATHEMATICS', 'PRESENT'],
    ]);
    expect(monday.periods[0].teacher?.full_name).toBe('Theory Teacher');
    expect(monday.periods[0].start_time).toContain('T08:00');
    expect(monday.status).toBe('ABSENT');
  });

  it('shows a lesson once the timetable has moved to another day', async () => {
    await slot(theory, 3, 1);
    await lesson(theory, MONDAY, 1, { [KEEPS]: 'PRESENT' });
    expect(await lessonsOn(KEEPS, MONDAY)).toEqual([[1, 'BIOLOGY', 'PRESENT']]);
    expect((await day(KEEPS, MONDAY)).status).toBe('PRESENT');
  });

  it('shows the lessons of a child who has left', async () => {
    await slot(theory, 1, 1);
    await lesson(theory, MONDAY, 1, { [LEAVES]: 'PRESENT' });
    await dropBiology(LEAVES);
    await prisma.students.update({
      where: { cc: LEAVES },
      data: { status: 'LEFT' },
    });
    expect(await lessonsOn(LEAVES, MONDAY)).toEqual([
      [1, 'BIOLOGY', 'PRESENT'],
    ]);
  });

  it('shows each lesson once, and none the child has no mark for', async () => {
    await slot(theory, 1, 1);
    await lesson(theory, MONDAY, 1, { [KEEPS]: 'PRESENT' });
    await lesson(theory, WEDNESDAY, 1, { [DROPS]: 'PRESENT' });
    expect(await lessonsOn(KEEPS, MONDAY)).toEqual([[1, 'BIOLOGY', 'PRESENT']]);
    expect(await lessonsOn(KEEPS, WEDNESDAY)).toEqual([]);
  });

  it('shows the child’s own mark when the group met twice in one period', async () => {
    const monday = await slot(theory, 1, 1);
    await lesson(theory, MONDAY, 1, { [KEEPS]: 'PRESENT' });
    await lesson(
      theory,
      MONDAY,
      1,
      { [DROPS]: 'PRESENT' },
      { timetable_slot_id: monday.id },
    );
    expect(await lessonsOn(KEEPS, MONDAY)).toEqual([[1, 'BIOLOGY', 'PRESENT']]);
    expect(await lessonsOn(DROPS, MONDAY)).toEqual([[1, 'BIOLOGY', 'PRESENT']]);
  });

  it('calls a day Present when the child was present and another lesson is not marked', async () => {
    await slot(theory, 1, 1);
    await slot(mathsGroup, 1, 2);
    await lesson(theory, MONDAY, 1, { [KEEPS]: 'PRESENT' });
    expect(await lessonsOn(KEEPS, MONDAY)).toEqual([
      [1, 'BIOLOGY', 'PRESENT'],
      [2, 'MATHEMATICS', 'NOT_MARKED'],
    ]);
    // EXCUSED is drawn as a holiday in the parent app.
    expect((await day(KEEPS, MONDAY)).status).toBe('PRESENT');
  });

  it('leaves the other day statuses as they were', async () => {
    await slot(theory, 1, 1);
    await slot(mathsGroup, 1, 2);
    expect((await day(KEEPS, MONDAY)).status).toBeNull();
    const bio = await lesson(theory, MONDAY, 1, { [KEEPS]: 'EXCUSED' });
    expect((await day(KEEPS, MONDAY)).status).toBe('EXCUSED');
    await lesson(mathsGroup, MONDAY, 2, { [KEEPS]: 'ABSENT' });
    expect((await day(KEEPS, MONDAY)).status).toBe('ABSENT');
    await prisma.attendance_roll_records.updateMany({
      where: { session_id: bio.id },
      data: { status: 'LATE' },
    });
    await prisma.attendance_roll_records.updateMany({
      where: { student_cc: KEEPS, status: 'ABSENT' },
      data: { status: 'PRESENT' },
    });
    expect((await day(KEEPS, MONDAY)).status).toBe('LATE');
  });

  it('keeps a declared holiday a holiday', async () => {
    await slot(theory, 1, 1);
    await lesson(theory, MONDAY, 1, { [KEEPS]: 'ABSENT' });
    await prisma.academic_calendar_days.create({
      data: {
        campus_id: CAMPUS_A,
        date: new Date(MONDAY),
        applies_to: 'STUDENT',
        day_type: 'HOLIDAY',
        description: 'Rain',
      },
    });
    try {
      const monday = await day(KEEPS, MONDAY);
      expect([monday.holiday_type, monday.status, monday.periods]).toEqual([
        'HOLIDAY',
        null,
        [],
      ]);
    } finally {
      await prisma.academic_calendar_days.deleteMany({});
    }
  });
});

// TAFSD-790: AS/A2 has lessons on Saturdays, which the calendar calls a weekend.
describe('the parent app treats a Saturday with lessons as a school day', () => {
  const declare = (date: string, day_type: 'HOLIDAY' | 'WEEKEND') =>
    prisma.academic_calendar_days.create({
      data: {
        campus_id: CAMPUS_A,
        date: new Date(date),
        applies_to: 'STUDENT',
        day_type,
        description: 'Declared',
      },
    });
  afterEach(async () => {
    await prisma.academic_calendar_days.deleteMany({});
  });

  it('shows a marked lesson and the day’s status, absences included', async () => {
    await slot(theory, 6, 1);
    await slot(mathsGroup, 6, 2);
    await lesson(theory, SATURDAY, 1, {
      [KEEPS]: 'PRESENT',
      [DROPS]: 'ABSENT',
    });
    await lesson(mathsGroup, SATURDAY, 2, {
      [KEEPS]: 'PRESENT',
      [DROPS]: 'PRESENT',
    });
    expect(await day(KEEPS, SATURDAY)).toMatchObject({
      status: 'PRESENT',
      holiday_type: null,
      holiday_description: null,
    });
    expect((await day(DROPS, SATURDAY)).status).toBe('ABSENT');
    expect(await lessonsOn(DROPS, SATURDAY)).toEqual([
      [1, 'BIOLOGY', 'ABSENT'],
      [2, 'MATHEMATICS', 'PRESENT'],
    ]);
  });

  it('shows a marked lesson that today’s timetable no longer has', async () => {
    await lesson(theory, SATURDAY, 1, { [KEEPS]: 'PRESENT' });
    expect(await lessonsOn(KEEPS, SATURDAY)).toEqual([
      [1, 'BIOLOGY', 'PRESENT'],
    ]);
    expect((await day(KEEPS, SATURDAY)).holiday_type).toBeNull();
  });

  it('lists a timetabled lesson that has not been marked, like any other day', async () => {
    await slot(theory, 6, 1);
    expect(await lessonsOn(KEEPS, SATURDAY)).toEqual([
      [1, 'BIOLOGY', 'NOT_MARKED'],
    ]);
    expect(await day(KEEPS, SATURDAY)).toMatchObject({
      status: null,
      holiday_type: null,
    });
  });

  it('stays a weekend for a child with no lesson that day', async () => {
    await lesson(theory, SATURDAY, 1, { [DROPS]: 'PRESENT' });
    expect(await day(KEEPS, SATURDAY)).toMatchObject({
      status: null,
      holiday_type: 'WEEKEND',
      periods: [],
    });
  });

  it.each(['HOLIDAY', 'WEEKEND'] as const)(
    'stays off when the school declares it a %s',
    async (type) => {
      await slot(theory, 6, 1);
      await lesson(theory, SATURDAY, 1, { [KEEPS]: 'ABSENT' });
      await declare(SATURDAY, type);
      expect(await day(KEEPS, SATURDAY)).toMatchObject({
        status: null,
        holiday_type: type,
        holiday_description: 'Declared',
        periods: [],
      });
    },
  );

  it('leaves Sunday a weekend', async () => {
    await slot(theory, 0, 1);
    expect(await day(KEEPS, SUNDAY)).toMatchObject({
      holiday_type: 'WEEKEND',
      periods: [],
    });
  });
});

describe('removing a student on the Teaching Groups page', () => {
  it.each([
    ['theory', () => theory],
    ['practical', () => practical],
  ])(
    'from %s takes an AS student out of both Biology groups and ends the tick',
    async (_name, groupId) => {
      const res = await removeFrom(groupId(), DROPS);
      expect(res.body.data).toEqual({
        removed: true,
        choice_ended: true,
        also_left: [theory, practical].filter((g) => g !== groupId()),
      });
      expect(await inGroup(theory)).toEqual([KEEPS, UNMARKED, LEAVES]);
      expect(await inGroup(practical)).toEqual([KEEPS, UNMARKED, LEAVES]);
      expect(await openTick(DROPS, node.BIOLOGY)).toBe(0);
      // Nobody else, and no other subject.
      expect(await inGroup(mathsGroup)).toEqual(ALL);
      expect(await openTick(DROPS, node.MATHS)).toBe(1);
      expect(await openTick(KEEPS, node.BIOLOGY)).toBe(1);
    },
  );

  it('keeps other classes as they are: two groups of a subject there hold different students', async () => {
    const [a, b] = await Promise.all(
      [teacher, practicalTeacher].map((employee_id) =>
        prisma.teaching_groups.create({
          data: {
            campus_id: CAMPUS_A,
            class_id: CLASS_AUG,
            subject_id: biology,
            employee_id,
            academic_year: YEAR,
          },
        }),
      ),
    );
    await prisma.students.update({
      where: { cc: DROPS },
      data: { class_id: CLASS_AUG },
    });
    await enrol(a.id, [DROPS]);
    await enrol(b.id, [DROPS]);
    await removeFrom(a.id, DROPS);
    expect(await inGroup(b.id)).toEqual([DROPS]);
    expect(await openTick(DROPS, node.BIOLOGY_VI)).toBe(1);
  });
});
