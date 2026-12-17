/**
 * TAFSD-782: the Teacher subjects screen, through the real endpoints.
 *
 * Adding a teacher to a (campus, class, section, subject) cell creates or
 * extends their class/section link; taking them out deletes the subject row,
 * and the link with it when it was the last one (or it would read as "All
 * subjects"). An "All subjects" teacher is never changed here. The employee
 * record (GET /hr/employees/:id), the progression snapshot, the audit log and
 * the "who teaches" resolver all see the same result. Campus scope holds on
 * reads and writes; writes need `teachers.manage`.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { EmployeeStatus, Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { TeachingResolver } from '../../src/modules/teaching/teaching-resolver';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CAMPUS_B,
  CLASS_AUG,
  SECTION,
  USERS,
  YEAR,
  seedSchool,
} from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let resolver: TeachingResolver;
let admin: ReturnType<typeof client>;
let clerk: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;

const SECTION_B = 21;
const TILE = 'school-setup.subjects';
const subj: Record<string, number> = {};

type Teacher = { employee_id: number; name: string; kind: 'specific' | 'all' };
type Matrix = {
  academic_year: string;
  source: 'TREE' | 'CATALOGUE';
  campuses: { id: number; name: string }[];
  sections: {
    campus_id: number;
    section_id: number;
    section: string;
    offered: boolean;
  }[];
  subjects: { subject_id: number; label: string }[];
  cells: Record<string, Teacher[]>;
};

const cell = (campus: number, section: number, subject: number) =>
  `${campus}:${section}:${subject}`;

async function matrix(as = admin, qs = ''): Promise<Matrix> {
  return (
    await as
      .get(
        `/teacher-subjects/class-matrix?class_id=${CLASS_AUG}&year=${YEAR}${qs}`,
      )
      .expect(200)
  ).body.data;
}

const body = (
  employee: number,
  subject: string,
  campus = CAMPUS_A,
  section = SECTION,
) => ({
  employee_id: employee,
  campus_id: campus,
  class_id: CLASS_AUG,
  section_id: section,
  subject_id: subj[subject],
  year: YEAR,
});

const add = (
  employee: number,
  subject: string,
  campus = CAMPUS_A,
  section = SECTION,
  as = admin,
) =>
  as
    .post('/teacher-subjects/add')
    .send(body(employee, subject, campus, section));
const remove = (
  employee: number,
  subject: string,
  campus = CAMPUS_A,
  section = SECTION,
  as = admin,
) =>
  as
    .post('/teacher-subjects/remove')
    .send(body(employee, subject, campus, section));

/** "campus:section" -> sorted subject ids of the employee's links, from the tables. */
async function links(employeeId: number): Promise<Record<string, number[]>> {
  const rows = await prisma.employee_class_section_assignments.findMany({
    where: { employee_id: employeeId },
    select: {
      campus_id: true,
      section_id: true,
      subjects: { select: { subject_id: true } },
    },
  });
  return Object.fromEntries(
    rows.map((r) => [
      `${r.campus_id}:${r.section_id}`,
      r.subjects.map((s) => s.subject_id).sort((a, b) => a - b),
    ]),
  );
}

async function openSnapshot(employeeId: number) {
  const open = await prisma.employee_progression_periods.findFirst({
    where: { employee_id: employeeId, valid_to: null },
  });
  return {
    changeType: open?.change_type,
    classSections: (
      (open?.class_sections ?? []) as {
        campus_id: number;
        section_id: number;
        subject_ids: number[];
      }[]
    )
      .map((c) => ({
        campus_id: c.campus_id,
        section_id: c.section_id,
        subject_ids: c.subject_ids,
      }))
      .sort((a, b) => a.campus_id - b.campus_id || a.section_id - b.section_id),
  };
}

let seq = 0;
async function employee(
  name: string,
  opts: {
    campus?: number;
    status?: EmployeeStatus;
    allSubjectsAt?: [number, number][];
  } = {},
) {
  seq += 1;
  const e = await prisma.employee_profiles.create({
    data: {
      employee_code: `T782-${seq}`,
      full_name: name,
      campus_id: opts.campus ?? CAMPUS_A,
      employment_status: opts.status ?? EmployeeStatus.ACTIVE,
      monthly_pay: new Prisma.Decimal(1),
      join_date: new Date('2024-01-01'),
    },
  });
  for (const [campus, section] of opts.allSubjectsAt ?? []) {
    await prisma.employee_class_section_assignments.create({
      data: {
        employee_id: e.id,
        campus_id: campus,
        class_id: CLASS_AUG,
        section_id: section,
      },
    });
  }
  return e.id;
}

const clearOwnTables = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "employee_progression_periods", "employee_profiles", "exam_runs", "subject_trees", "subjects" RESTART IDENTITY CASCADE',
  );

beforeAll(async () => {
  ({ app, prisma, jwt } = await bootApp());
  await seedSchool(prisma);
  await clearOwnTables();
  resolver = new TeachingResolver(prisma);
  admin = client(app, tokenFor(jwt, USERS.admin));
  await prisma.sections.create({ data: { id: SECTION_B, description: 'B' } });
  await prisma.campus_sections.createMany({
    data: [
      { campus_id: CAMPUS_A, class_id: CLASS_AUG, section_id: SECTION },
      { campus_id: CAMPUS_A, class_id: CLASS_AUG, section_id: SECTION_B },
      { campus_id: CAMPUS_B, class_id: CLASS_AUG, section_id: SECTION },
    ],
  });

  // clerk (scoped to campus A): Subjects with "Set subject teachers". viewer: the tile only.
  for (const u of [USERS.clerk, USERS.viewer]) {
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
      user_id: USERS.clerk.id,
      tile_id: TILE,
      action_id: 'teachers.manage',
      allow: true,
      granted_by: USERS.admin.id,
    },
  });
  clerk = client(app, tokenFor(jwt, USERS.clerk));
  viewer = client(app, tokenFor(jwt, USERS.viewer));

  for (const name of [
    'MATHEMATICS',
    'PHYSICS',
    'ENGLISH',
    'PAPER ONLY',
    'NOT IN TREE',
  ]) {
    subj[name] = (await prisma.subjects.create({ data: { name } })).id;
  }
  // Class VI's tree: Mathematics, Physics and English at the top; PAPER ONLY under English.
  const tree = await prisma.subject_trees.create({
    data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG },
  });
  let order = 0;
  const top = async (name: string) =>
    (
      await prisma.subject_tree_nodes.create({
        data: { tree_id: tree.id, subject_id: subj[name], sort_order: order++ },
      })
    ).id;
  await top('MATHEMATICS');
  await top('PHYSICS');
  const english = await top('ENGLISH');
  await prisma.subject_tree_nodes.create({
    data: {
      tree_id: tree.id,
      parent_id: english,
      subject_id: subj['PAPER ONLY'],
      sort_order: order++,
    },
  });
});

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "employee_progression_periods", "employee_class_section_subjects", "employee_class_section_assignments", "employee_profiles" RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  if (prisma) await clearOwnTables();
  await app?.close();
});

describe('TAFSD-782: the class matrix', () => {
  it("rows are the class's sections by campus, columns its subjects (and parts with a catalogue subject), cells who teaches", async () => {
    const sara = await employee('SARA');
    const omar = await employee('OMAR', {
      allSubjectsAt: [[CAMPUS_A, SECTION]],
    });
    const left = await employee('GONE', { status: EmployeeStatus.LEFT });
    await add(sara, 'MATHEMATICS').expect(201);
    // A stray link where the class does not run at that campus.
    await prisma.employee_class_section_assignments.create({
      data: {
        employee_id: sara,
        campus_id: CAMPUS_B,
        class_id: CLASS_AUG,
        section_id: SECTION_B,
      },
    });
    await prisma.employee_class_section_assignments.create({
      data: {
        employee_id: left,
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
      },
    });

    const m = await matrix();
    expect(m.source).toBe('TREE');
    // TAFSD-787: a part with its own catalogue subject is a column too, after its subject.
    expect(m.subjects.map((s) => s.label)).toEqual([
      'MATHEMATICS',
      'PHYSICS',
      'ENGLISH',
      'PAPER ONLY',
    ]);
    expect(m.campuses.map((c) => c.id)).toEqual([CAMPUS_A, CAMPUS_B]);
    expect(
      m.sections.map((s) => [s.campus_id, s.section_id, s.offered]),
    ).toEqual([
      [CAMPUS_A, SECTION, true],
      [CAMPUS_A, SECTION_B, true],
      [CAMPUS_B, SECTION, true],
      [CAMPUS_B, SECTION_B, false],
    ]);
    expect(m.cells[cell(CAMPUS_A, SECTION, subj.MATHEMATICS)]).toEqual([
      { employee_id: sara, name: 'SARA', kind: 'specific' },
      { employee_id: omar, name: 'OMAR', kind: 'all' },
    ]);
    // Omar (All subjects) shows in every cell of his section; the LEFT teacher nowhere.
    expect(m.cells[cell(CAMPUS_A, SECTION, subj.ENGLISH)]).toEqual([
      { employee_id: omar, name: 'OMAR', kind: 'all' },
    ]);
    expect(m.cells[cell(CAMPUS_A, SECTION_B, subj.MATHEMATICS)]).toEqual([]);
    expect(m.cells[cell(CAMPUS_B, SECTION_B, subj.MATHEMATICS)]).toEqual([
      { employee_id: sara, name: 'SARA', kind: 'all' },
    ]);

    const onlyB = await matrix(admin, `&campus_ids=${CAMPUS_B}`);
    expect(onlyB.sections.every((s) => s.campus_id === CAMPUS_B)).toBe(true);
    expect(onlyB.campuses.map((c) => c.id)).toEqual([CAMPUS_A, CAMPUS_B]);
  });
});

describe('TAFSD-782: add and remove', () => {
  it('add creates the link with the subject; the employee record, snapshot, audit and resolver agree', async () => {
    const sara = await employee('SARA');
    const res = await add(sara, 'MATHEMATICS').expect(201);
    expect(res.body.data.changes).toHaveLength(1);
    expect(await links(sara)).toEqual({
      [`${CAMPUS_A}:${SECTION}`]: [subj.MATHEMATICS],
    });

    const emp = (await admin.get(`/hr/employees/${sara}`).expect(200)).body
      .data;
    expect(
      emp.employee_class_section_assignments.map(
        (a: {
          campus_id: number;
          section_id: number;
          subjects: { subjects: { name: string } }[];
        }) => ({
          campus_id: a.campus_id,
          section_id: a.section_id,
          subjects: a.subjects.map((s) => s.subjects.name),
        }),
      ),
    ).toEqual([
      { campus_id: CAMPUS_A, section_id: SECTION, subjects: ['MATHEMATICS'] },
    ]);

    expect(await openSnapshot(sara)).toEqual({
      changeType: 'CLASS_REASSIGNED',
      classSections: [
        {
          campus_id: CAMPUS_A,
          section_id: SECTION,
          subject_ids: [subj.MATHEMATICS],
        },
      ],
    });
    const log = await prisma.audit_logs.findFirst({
      where: {
        entity_type: 'EMPLOYEE',
        entity_id: String(sara),
        field: 'Teacher subjects',
      },
    });
    expect(log?.note).toContain(
      'added MATHEMATICS in Class VI-A (Test Campus A)',
    );
    expect(log?.changed_by).toBe(USERS.admin.username);

    expect(
      await resolver.teachersFor({
        year: YEAR,
        campusId: CAMPUS_A,
        classId: CLASS_AUG,
        sectionId: SECTION,
        subjectId: subj.MATHEMATICS,
      }),
    ).toEqual([sara]);
  });

  it('a second subject joins the link; removing one keeps the link; removing the last deletes it', async () => {
    const sara = await employee('SARA');
    await add(sara, 'MATHEMATICS').expect(201);
    await add(sara, 'PHYSICS').expect(201);
    // Adding again changes nothing.
    const again = await add(sara, 'PHYSICS').expect(201);
    expect(again.body.data.skipped).toEqual([
      { employee_id: sara, op: 'ADD', reason: 'ALREADY_THERE' },
    ]);
    expect(await links(sara)).toEqual({
      [`${CAMPUS_A}:${SECTION}`]: [subj.MATHEMATICS, subj.PHYSICS].sort(
        (a, b) => a - b,
      ),
    });

    await remove(sara, 'MATHEMATICS').expect(201);
    expect(await links(sara)).toEqual({
      [`${CAMPUS_A}:${SECTION}`]: [subj.PHYSICS],
    });

    await remove(sara, 'PHYSICS').expect(201);
    // Not left behind as an "All subjects" link.
    expect(await links(sara)).toEqual({});
    const emp = (await admin.get(`/hr/employees/${sara}`).expect(200)).body
      .data;
    expect(emp.employee_class_section_assignments).toEqual([]);
    expect((await openSnapshot(sara)).classSections).toEqual([]);
    expect(
      (await matrix()).cells[cell(CAMPUS_A, SECTION, subj.PHYSICS)],
    ).toEqual([]);
    const notes = (
      await prisma.audit_logs.findMany({
        where: {
          entity_type: 'EMPLOYEE',
          entity_id: String(sara),
          field: 'Teacher subjects',
        },
        orderBy: { id: 'asc' },
      })
    ).map((l) => l.note);
    expect(notes[notes.length - 1]).toContain(
      'removed PHYSICS in Class VI-A (Test Campus A) (no subjects left',
    );
  });

  it('an "All subjects" teacher is untouched: add is a no-op, remove is refused', async () => {
    const omar = await employee('OMAR', {
      allSubjectsAt: [[CAMPUS_A, SECTION]],
    });
    const before = await links(omar);
    const res = await add(omar, 'MATHEMATICS').expect(201);
    expect(res.body.data.skipped).toEqual([
      { employee_id: omar, op: 'ADD', reason: 'ALL_SUBJECTS' },
    ]);
    const refused = await remove(omar, 'MATHEMATICS');
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain('All subjects');
    expect(await links(omar)).toEqual(before);
    expect(before).toEqual({ [`${CAMPUS_A}:${SECTION}`]: [] });
    expect(
      await prisma.employee_progression_periods.count({
        where: { employee_id: omar },
      }),
    ).toBe(0);
  });

  it('a specific teacher beats the "All subjects" one in the resolver, both shown in the cell', async () => {
    const omar = await employee('OMAR', {
      allSubjectsAt: [[CAMPUS_A, SECTION]],
    });
    const sara = await employee('SARA');
    await add(sara, 'ENGLISH').expect(201);
    const key = {
      year: YEAR,
      campusId: CAMPUS_A,
      classId: CLASS_AUG,
      sectionId: SECTION,
    };
    expect(
      await resolver.teachersFor({ ...key, subjectId: subj.ENGLISH }),
    ).toEqual([sara]);
    expect(
      await resolver.teachersFor({ ...key, subjectId: subj.PHYSICS }),
    ).toEqual([omar]);
  });

  it('adds are refused for a left teacher, a section the class lacks, and a subject the class does not have', async () => {
    const gone = await employee('GONE', { status: EmployeeStatus.LEFT });
    const sara = await employee('SARA');
    expect((await add(gone, 'MATHEMATICS')).status).toBe(400);
    expect((await add(sara, 'MATHEMATICS', CAMPUS_B, SECTION_B)).status).toBe(
      400,
    );
    // TAFSD-787: a part with its own catalogue subject (PAPER ONLY) may be named; a subject outside the tree may not.
    expect((await add(sara, 'NOT IN TREE')).status).toBe(400);
    expect(await links(sara)).toEqual({});
  });

  it('a stray link (section the class does not run at that campus) can still be taken out', async () => {
    const sara = await employee('SARA');
    const a = await prisma.employee_class_section_assignments.create({
      data: {
        employee_id: sara,
        campus_id: CAMPUS_B,
        class_id: CLASS_AUG,
        section_id: SECTION_B,
      },
    });
    await prisma.employee_class_section_subjects.create({
      data: { assignment_id: a.id, subject_id: subj.MATHEMATICS },
    });
    await remove(sara, 'MATHEMATICS', CAMPUS_B, SECTION_B).expect(201);
    expect(await links(sara)).toEqual({});
  });
});

describe('TAFSD-782: same for all sections', () => {
  it('makes each target section\'s specific teachers the source\'s, leaving "All subjects" ones alone', async () => {
    const sara = await employee('SARA');
    const bilal = await employee('BILAL');
    const omar = await employee('OMAR', {
      allSubjectsAt: [[CAMPUS_A, SECTION_B]],
    });
    await add(sara, 'MATHEMATICS').expect(201);
    await add(bilal, 'MATHEMATICS', CAMPUS_A, SECTION_B).expect(201);
    await add(bilal, 'PHYSICS', CAMPUS_A, SECTION_B).expect(201);

    await admin
      .post('/teacher-subjects/copy')
      .send({
        class_id: CLASS_AUG,
        subject_id: subj.MATHEMATICS,
        year: YEAR,
        from: { campus_id: CAMPUS_A, section_id: SECTION },
        to: [
          { campus_id: CAMPUS_A, section_id: SECTION },
          { campus_id: CAMPUS_A, section_id: SECTION_B },
          { campus_id: CAMPUS_B, section_id: SECTION },
        ],
      })
      .expect(201);

    expect(await links(sara)).toEqual({
      [`${CAMPUS_A}:${SECTION}`]: [subj.MATHEMATICS],
      [`${CAMPUS_A}:${SECTION_B}`]: [subj.MATHEMATICS],
      [`${CAMPUS_B}:${SECTION}`]: [subj.MATHEMATICS],
    });
    // Bilal keeps Physics in B, loses Maths there.
    expect(await links(bilal)).toEqual({
      [`${CAMPUS_A}:${SECTION_B}`]: [subj.PHYSICS],
    });
    expect(await links(omar)).toEqual({ [`${CAMPUS_A}:${SECTION_B}`]: [] });
    expect((await openSnapshot(sara)).classSections).toHaveLength(3);
  });
});

describe('TAFSD-782: permission and scope', () => {
  it('the tile alone reads but cannot write or search', async () => {
    const sara = await employee('SARA');
    await matrix(viewer);
    expect(
      (await add(sara, 'MATHEMATICS', CAMPUS_A, SECTION, viewer)).status,
    ).toBe(403);
    expect(
      (await viewer.get('/teacher-subjects/teachers/search-simple?q=SA'))
        .status,
    ).toBe(403);
    expect(await links(sara)).toEqual({});
  });

  it('a campus-A user sees and changes campus A only', async () => {
    const sara = await employee('SARA');
    const other = await employee('OTHER CAMPUS', { campus: CAMPUS_B });
    const m = await matrix(clerk);
    expect(m.sections.every((s) => s.campus_id === CAMPUS_A)).toBe(true);
    expect(m.campuses.map((c) => c.id)).toEqual([CAMPUS_A]);
    expect(
      (
        await clerk.get(
          `/teacher-subjects/class-matrix?class_id=${CLASS_AUG}&year=${YEAR}&campus_ids=${CAMPUS_B}`,
        )
      ).status,
    ).toBe(403);

    await add(sara, 'MATHEMATICS', CAMPUS_A, SECTION, clerk).expect(201);
    expect(
      (await add(sara, 'MATHEMATICS', CAMPUS_B, SECTION, clerk)).status,
    ).toBe(403);
    // A teacher outside the user's scope cannot be added (404, not found to them).
    expect(
      (await add(other, 'MATHEMATICS', CAMPUS_A, SECTION, clerk)).status,
    ).toBe(404);

    const hits = (
      await clerk
        .get(
          `/teacher-subjects/teachers/search-simple?q=a&campus_id=${CAMPUS_A}`,
        )
        .expect(200)
    ).body.data;
    expect(hits.map((h: { id: number }) => h.id)).toEqual([sara]);
    expect(
      (
        await clerk
          .get('/teacher-subjects/teachers/search-simple?q=')
          .expect(200)
      ).body.data,
    ).toEqual([]);
  });

  it("search lists the campus's own active staff first", async () => {
    const b = await employee('ALI B', { campus: CAMPUS_B });
    const a = await employee('ALI A');
    await employee('ALI LEFT', { status: EmployeeStatus.LEFT });
    const hits = (
      await admin
        .get(
          `/teacher-subjects/teachers/search-simple?q=ali&campus_id=${CAMPUS_B}`,
        )
        .expect(200)
    ).body.data;
    expect(hits.map((h: { id: number }) => h.id)).toEqual([b, a]);
  });
});
