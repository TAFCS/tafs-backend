/**
 * TAFSD-749 (admission tests, step 1 of TAFSD-733): each class's test setup and
 * each campus's test-day rules, through the real endpoints and guards.
 *
 * - A class with no test reads as not set up; a saved test reloads as saved.
 * - A discipline's own subjects need the class's test and a listed discipline;
 *   dropping the discipline from the class's list removes them.
 * - Every change writes an activity log row.
 * - `view` reads, only `manage_settings` writes; campus scope holds.
 * - The subject search is server-side and returns nothing for an empty query.
 * - The seed fills only classes with no test, so a second run changes nothing.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma, StaffRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { seedAdmissionTests } from '../../src/modules/admission-tests/admission-test-seed';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CAMPUS_B,
  CLASS_APR,
  CLASS_AUG,
  USERS,
  bumpSequence,
  seedSchool,
  type SeededUser,
} from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;

const TILE = 'student.admission_tests';
const VIEWER: SeededUser = {
  id: 'db-749-viewer',
  username: 'db749.viewer',
  role: StaffRole.RECEPTIONIST,
};
const SETTER: SeededUser = {
  id: 'db-749-setter',
  username: 'db749.setter',
  role: StaffRole.RECEPTIONIST,
};
const NO_TILE: SeededUser = {
  id: 'db-749-none',
  username: 'db749.none',
  role: StaffRole.RECEPTIONIST,
};

const as = (u: SeededUser) => client(app, tokenFor(jwt, u));

type SetupView = {
  discipline: string | null;
  disciplines: string[];
  subjects: { name: string; max_marks: number }[];
};
type ClassView = {
  is_set_up: boolean;
  setup: SetupView | null;
  discipline_setups: SetupView[];
};
type ClassRow = {
  class_id: number;
  setup: { own_discipline_setups: string[] } | null;
};
type CampusRow = { campus_id: number };
type Hit = { name: string };
type Res = { body: unknown };
const classView = (r: Res) => (r.body as { data: ClassView }).data;
const classRows = (r: Res) => (r.body as { data: ClassRow[] }).data;
const campusRows = (r: Res) => (r.body as { data: CampusRow[] }).data;
const campusRow = (r: Res) => (r.body as { data: CampusRow }).data;
const hits = (r: Res) => (r.body as { data: Hit[] }).data;
const message = (r: Res) => (r.body as { message?: string }).message;

const S: Record<string, number> = {};

async function subject(name: string, is_active = true) {
  const row = await prisma.subjects.upsert({
    where: { name },
    update: { is_active },
    create: { name, is_active, subject_type: 'ACADEMIC' },
  });
  S[name] = row.id;
}

beforeAll(async () => {
  ({ app, prisma, jwt } = await bootApp());
});

afterAll(async () => {
  await app?.close();
});

beforeEach(async () => {
  await seedSchool(prisma);
  await prisma.admission_test_setups.deleteMany({});
  await prisma.admission_test_campus_rules.deleteMany({});
  // Other specs insert segments with explicit ids and leave the sequence behind, so look them up by code.
  await bumpSequence(prisma, 'segments');
  const segment = (code: string, name: string, display_order: number) =>
    prisma.segments.upsert({
      where: { code },
      update: { name, display_order },
      create: { code, name, display_order },
    });
  const sec = await segment('SECONDARY', 'SECONDARY', 1);
  const ol = await segment('OLEVELS', 'O-LEVELS', 2);
  await prisma.classes.update({
    where: { id: CLASS_AUG },
    data: { segment_id: sec.id },
  });
  await prisma.classes.update({
    where: { id: CLASS_APR },
    data: { segment_id: ol.id, class_code: 'O-I' },
  });
  for (const n of [
    'ENGLISH',
    'MATHEMATICS',
    'SCIENCE',
    'COMPUTER STUDIES',
    'COMPUTER SCIENCE',
    'URDU',
  ])
    await subject(n);
  await subject('PHYSICS');
  await subject('OLD DRAWING', false);

  for (const u of [VIEWER, SETTER, NO_TILE]) {
    await prisma.users.create({
      data: {
        id: u.id,
        username: u.username,
        full_name: u.username,
        role: u.role,
        password_hash: 'x',
        is_active: true,
      },
    });
  }
  for (const u of [VIEWER, SETTER]) {
    await prisma.user_tile_grants.create({
      data: {
        user_id: u.id,
        tile_id: TILE,
        allow: true,
        granted_by: USERS.admin.id,
      },
    });
  }
  await prisma.user_tile_action_grants.create({
    data: {
      user_id: SETTER.id,
      tile_id: TILE,
      action_id: 'manage_settings',
      allow: true,
      granted_by: USERS.admin.id,
    },
  });
  await prisma.user_scope_entries.create({
    data: { user_id: SETTER.id, dimension: 'CAMPUS', ref_id: CAMPUS_A },
  });
});

const baseBody = () => ({
  result_mode: 'MARKS',
  pass_mark: 40,
  disciplines: ['Computer', 'Biology'],
  subjects: [
    {
      subject_id: S.ENGLISH,
      max_marks: 100,
      syllabus_text: 'Comprehension, grammar',
    },
    { subject_id: S.MATHEMATICS, max_marks: 50 },
  ],
});

describe('class test setup', () => {
  it('a class with no test reads as not set up', async () => {
    const res = await as(VIEWER).get('/admission-tests/settings/classes');
    expect(res.status).toBe(200);
    const vi = classRows(res).find((c) => c.class_id === CLASS_AUG);
    expect(vi).toMatchObject({
      is_set_up: false,
      setup: null,
      segment: { name: 'SECONDARY' },
    });
  });

  it('saves, reloads and logs the class-wide test', async () => {
    const put = await as(SETTER)
      .put(`/admission-tests/settings/classes/${CLASS_AUG}`)
      .send(baseBody());
    expect(put.status).toBe(200);

    const res = await as(VIEWER).get(
      `/admission-tests/settings/classes/${CLASS_AUG}`,
    );
    expect(res.status).toBe(200);
    expect(classView(res)).toMatchObject({
      is_set_up: true,
      setup: {
        discipline: null,
        result_mode: 'MARKS',
        pass_mark: 40,
        disciplines: ['Computer', 'Biology'],
        total_marks: 150,
        subjects: [
          {
            name: 'ENGLISH',
            max_marks: 100,
            syllabus_text: 'Comprehension, grammar',
            sort: 0,
          },
          { name: 'MATHEMATICS', max_marks: 50, syllabus_text: null, sort: 1 },
        ],
      },
      discipline_setups: [],
    });

    const log = await prisma.audit_logs.findFirst({
      where: { entity_type: 'ADMISSION_TEST_SETUP' },
    });
    expect(log).toMatchObject({
      section: 'Admission tests',
      changed_by: SETTER.username,
    });
    expect(log!.note).toContain(
      'Set up: marks; pass mark 40%; subjects ENGLISH 100, MATHEMATICS 50',
    );

    // A second save replaces the subjects and logs what changed.
    const again = await as(SETTER)
      .put(`/admission-tests/settings/classes/${CLASS_AUG}`)
      .send({
        ...baseBody(),
        subjects: [
          { subject_id: S.MATHEMATICS, max_marks: 75 },
          { subject_id: S.URDU, max_marks: 50 },
        ],
      });
    expect(again.status).toBe(200);
    expect(
      classView(again).setup!.subjects.map((s) => [s.name, s.max_marks]),
    ).toEqual([
      ['MATHEMATICS', 75],
      ['URDU', 50],
    ]);
    const last = await prisma.audit_logs.findFirst({
      where: { entity_type: 'ADMISSION_TEST_SETUP' },
      orderBy: { id: 'desc' },
    });
    expect(last!.note).toContain(
      'added URDU 50; removed ENGLISH; max marks MATHEMATICS 50 → 75',
    );
  });

  it('drops the pass mark in pass/fail mode', async () => {
    const res = await as(SETTER)
      .put(`/admission-tests/settings/classes/${CLASS_AUG}`)
      .send({ ...baseBody(), result_mode: 'PASS_FAIL', pass_mark: 60 });
    expect(res.status).toBe(200);
    expect(classView(res).setup).toMatchObject({
      result_mode: 'PASS_FAIL',
      pass_mark: null,
    });
  });

  it('refuses a repeated subject, a switched-off subject and a pass mark over 100', async () => {
    const url = `/admission-tests/settings/classes/${CLASS_AUG}`;
    const twice = await as(SETTER)
      .put(url)
      .send({
        ...baseBody(),
        subjects: [
          { subject_id: S.ENGLISH, max_marks: 10 },
          { subject_id: S.ENGLISH, max_marks: 20 },
        ],
      });
    expect(twice.status).toBe(400);
    const off = await as(SETTER)
      .put(url)
      .send({
        ...baseBody(),
        subjects: [{ subject_id: S['OLD DRAWING'], max_marks: 10 }],
      });
    expect(off.status).toBe(400);
    expect(message(off)).toContain('OLD DRAWING');
    const high = await as(SETTER)
      .put(url)
      .send({ ...baseBody(), pass_mark: 120 });
    expect(high.status).toBe(400);
    expect(await prisma.admission_test_setups.count()).toBe(0);
  });

  it("a discipline's own subjects need a listed discipline, and go when it leaves the list", async () => {
    const url = `/admission-tests/settings/classes/${CLASS_AUG}`;
    const before = await as(SETTER)
      .put(url)
      .send({ ...baseBody(), discipline: 'Computer' });
    expect(before.status).toBe(400); // the class has no test yet

    await as(SETTER).put(url).send(baseBody()).expect(200);
    const unknown = await as(SETTER)
      .put(url)
      .send({ ...baseBody(), discipline: 'Commerce' });
    expect(unknown.status).toBe(400);

    const own = await as(SETTER)
      .put(url)
      .send({
        discipline: 'computer',
        result_mode: 'MARKS',
        subjects: [
          {
            subject_id: S['COMPUTER STUDIES'],
            max_marks: 100,
            syllabus_text: 'Scratch',
          },
        ],
      });
    expect(own.status).toBe(200);
    expect(classView(own).discipline_setups).toHaveLength(1);
    expect(classView(own).discipline_setups[0]).toMatchObject({
      discipline: 'Computer',
      subjects: [{ name: 'COMPUTER STUDIES', syllabus_text: 'Scratch' }],
    });
    // The class-wide row keeps its subjects and discipline list.
    expect(classView(own).setup!.disciplines).toEqual(['Computer', 'Biology']);

    const listed = await as(VIEWER).get('/admission-tests/settings/classes');
    expect(
      classRows(listed).find((c) => c.class_id === CLASS_AUG)!.setup!
        .own_discipline_setups,
    ).toEqual(['Computer']);

    const dropped = await as(SETTER)
      .put(url)
      .send({ ...baseBody(), disciplines: ['Biology'] });
    expect(dropped.status).toBe(200);
    expect(classView(dropped).discipline_setups).toEqual([]);
    const log = await prisma.audit_logs.findFirst({
      where: { entity_type: 'ADMISSION_TEST_SETUP' },
      orderBy: { id: 'desc' },
    });
    expect(log!.note).toContain('Removed the own subjects of Computer');
  });

  it('removes a discipline row, then the whole test', async () => {
    const url = `/admission-tests/settings/classes/${CLASS_AUG}`;
    await as(SETTER).put(url).send(baseBody()).expect(200);
    await as(SETTER)
      .put(url)
      .send({
        discipline: 'Biology',
        result_mode: 'MARKS',
        subjects: [{ subject_id: S.SCIENCE, max_marks: 100 }],
      })
      .expect(200);

    const one = await as(SETTER).delete(`${url}?discipline=Biology`);
    expect(one.status).toBe(200);
    expect(classView(one)).toMatchObject({
      is_set_up: true,
      discipline_setups: [],
    });

    const all = await as(SETTER).delete(url);
    expect(all.status).toBe(200);
    expect(classView(all)).toMatchObject({ is_set_up: false, setup: null });
    expect(await prisma.admission_test_setup_subjects.count()).toBe(0);
    expect(
      await prisma.audit_logs.count({
        where: { entity_type: 'ADMISSION_TEST_SETUP', action: 'DELETED' },
      }),
    ).toBe(2);
  });

  it('the database keeps one class-wide test per class', async () => {
    await prisma.admission_test_setups.create({
      data: { class_id: CLASS_AUG },
    });
    await expect(
      prisma.admission_test_setups.create({ data: { class_id: CLASS_AUG } }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    // Discipline rows of the same class are fine.
    await prisma.admission_test_setups.create({
      data: { class_id: CLASS_AUG, discipline: 'Computer' },
    });
  });
});

describe('access', () => {
  it('view reads but cannot write; no tile, no read', async () => {
    const put = await as(VIEWER)
      .put(`/admission-tests/settings/classes/${CLASS_AUG}`)
      .send(baseBody());
    expect(put.status).toBe(403);
    const rule = await as(VIEWER)
      .put(`/admission-tests/settings/campuses/${CAMPUS_A}`)
      .send({ min_gap_days: 2, test_time: '10:00' });
    expect(rule.status).toBe(403);
    const search = await as(VIEWER).get(
      '/admission-tests/subjects/search-simple?q=mat',
    );
    expect(search.status).toBe(403);
    const none = await as(NO_TILE).get('/admission-tests/settings/classes');
    expect(none.status).toBe(403);
  });
});

describe('campus rules', () => {
  it('reads the defaults, saves, reloads and logs', async () => {
    await prisma.campuses.update({
      where: { id: CAMPUS_A },
      data: { address: 'Plot 12, Block 7, Gulistan-e-Johar' },
    });
    const res = await as(VIEWER).get('/admission-tests/settings/campuses');
    expect(res.status).toBe(200);
    expect(campusRows(res).find((c) => c.campus_id === CAMPUS_A)).toMatchObject(
      {
        is_default: true,
        min_gap_days: 3,
        test_time: '09:00',
        venue: null,
        venue_effective: 'Plot 12, Block 7, Gulistan-e-Johar',
        max_per_saturday: null,
      },
    );

    const put = await as(SETTER)
      .put(`/admission-tests/settings/campuses/${CAMPUS_A}`)
      .send({
        min_gap_days: 5,
        test_time: '10:30',
        venue: 'Main hall',
        max_per_saturday: 40,
        instructions_text: 'Bring a pencil and eraser.',
      });
    expect(put.status).toBe(200);
    const again = await as(SETTER).get('/admission-tests/settings/campuses');
    expect(campusRows(again)).toHaveLength(1); // scoped to campus A
    expect(campusRows(again)[0]).toMatchObject({
      is_default: false,
      min_gap_days: 5,
      test_time: '10:30',
      venue: 'Main hall',
      venue_effective: 'Main hall',
      max_per_saturday: 40,
      instructions_text: 'Bring a pencil and eraser.',
    });
    const log = await prisma.audit_logs.findFirst({
      where: { entity_type: 'ADMISSION_TEST_CAMPUS_RULE' },
    });
    expect(log!.note).toBe(
      'Admission test rules Test Campus A: gap 3 → 5 days; time 09:00 → 10:30; venue campus address → Main hall; cap none → 40; instructions edited.',
    );

    // Blank venue and no cap go back to the campus address and no cap.
    const back = await as(SETTER)
      .put(`/admission-tests/settings/campuses/${CAMPUS_A}`)
      .send({
        min_gap_days: 5,
        test_time: '10:30',
        venue: '  ',
        max_per_saturday: null,
      });
    expect(campusRow(back)).toMatchObject({
      venue: null,
      venue_effective: 'Plot 12, Block 7, Gulistan-e-Johar',
      max_per_saturday: null,
    });
  });

  it('refuses a campus outside scope and a bad time', async () => {
    const out = await as(SETTER)
      .put(`/admission-tests/settings/campuses/${CAMPUS_B}`)
      .send({ min_gap_days: 3, test_time: '09:00' });
    expect(out.status).toBe(403);
    const bad = await as(SETTER)
      .put(`/admission-tests/settings/campuses/${CAMPUS_A}`)
      .send({ min_gap_days: 3, test_time: '9am' });
    expect(bad.status).toBe(400);
    expect(await prisma.admission_test_campus_rules.count()).toBe(0);
  });
});

describe('subject search', () => {
  it('searches active catalogue subjects on the server; empty q returns nothing', async () => {
    const empty = await as(SETTER).get(
      '/admission-tests/subjects/search-simple?q=',
    );
    expect(hits(empty)).toEqual([]);
    const res = await as(SETTER).get(
      '/admission-tests/subjects/search-simple?q=mat',
    );
    expect(res.status).toBe(200);
    expect(hits(res).map((s) => s.name)).toEqual(['MATHEMATICS']);
    expect(Object.keys(hits(res)[0]).sort()).toEqual([
      'code',
      'id',
      'name',
      'subject_type',
    ]);
    const off = await as(SETTER).get(
      '/admission-tests/subjects/search-simple?q=drawing',
    );
    expect(hits(off)).toEqual([]);
  });
});

describe('seed', () => {
  it('fills only classes with no test, so a second run changes nothing', async () => {
    // Staff already set up VI by hand; the seed must leave it alone.
    await as(SETTER)
      .put(`/admission-tests/settings/classes/${CLASS_AUG}`)
      .send({
        result_mode: 'PASS_FAIL',
        subjects: [{ subject_id: S.PHYSICS, max_marks: 20 }],
      })
      .expect(200);

    const dry = await seedAdmissionTests(prisma, {
      apply: false,
      by: 'seed:test',
    });
    expect(dry.map((r) => r.class_code)).toEqual(['O-I']);
    expect(await prisma.admission_test_setups.count()).toBe(1);

    const plan = await seedAdmissionTests(prisma, {
      apply: true,
      by: 'seed:test',
    });
    expect(plan).toHaveLength(1);
    const ol = await as(VIEWER).get(
      `/admission-tests/settings/classes/${CLASS_APR}`,
    );
    expect(classView(ol).setup).toMatchObject({
      result_mode: 'MARKS',
      pass_mark: null,
      disciplines: ['Pre-Engineering', 'Pre-Medical', 'Commerce'],
      subjects: [
        'ENGLISH',
        'MATHEMATICS',
        'SCIENCE',
        'COMPUTER SCIENCE',
        'URDU',
      ].map((name) => ({ name, max_marks: 100, syllabus_text: null })),
    });
    const vi = await as(VIEWER).get(
      `/admission-tests/settings/classes/${CLASS_AUG}`,
    );
    expect(classView(vi).setup!.subjects.map((s) => s.name)).toEqual([
      'PHYSICS',
    ]);

    const second = await seedAdmissionTests(prisma, {
      apply: true,
      by: 'seed:test',
    });
    expect(second).toEqual([]);
    expect(await prisma.admission_test_setups.count()).toBe(2);
    expect(await prisma.admission_test_setup_subjects.count()).toBe(6);
  });
});
