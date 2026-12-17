/**
 * TAFSD-777: the subjects a teacher teaches in each class/section assignment.
 *
 * Saving an employee through the real endpoints keeps the subjects: the update
 * path deletes and recreates the assignments, and a payload without
 * `subject_ids` (older clients, the import scripts) keeps what each
 * (class, section) had. The progression snapshot carries them. Then the
 * "who teaches" resolver is run against the same rows, teaching groups included.
 *
 * Each link also has its own campus: the employee's home campus unless given,
 * kept on a resave, resolved at that campus. The migration's backfill is
 * replayed against a table put back into its pre-migration shape.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { StaffRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { currentAcademicYear } from '../../src/common/utils/academic-labels';
import { TeachingResolver } from '../../src/modules/teaching/teaching-resolver';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CAMPUS_B,
  CLASS_APR,
  CLASS_AUG,
  SECTION,
  STUDENT,
  USERS,
  seedSchool,
} from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let resolver: TeachingResolver;

const YEAR = currentAcademicYear();
const SECTION_B = 21;
const TEACHER_USER = {
  id: 'db-777-teacher',
  username: 'db777.teacher',
  role: StaffRole.TEACHER,
};

const admin = () => client(app, tokenFor(jwt, USERS.admin));

let MATHS: number;
let PHYSICS: number;
let ENGLISH: number;
let URDU: number;

async function createEmployee(
  name: string,
  assignments: unknown[],
  campusId = CAMPUS_A,
): Promise<number> {
  const res = await admin().post('/hr/employees').send({
    full_name: name,
    campus_id: campusId,
    class_section_assignments: assignments,
  });
  expect(res.status).toBe(201);
  return res.body.data.id;
}

async function patchEmployee(id: number, body: Record<string, unknown>) {
  return admin().patch(`/hr/employees/${id}`).send(body);
}

/** "class:section" -> sorted subject ids, read straight from the tables. */
async function subjectsByPair(
  employeeId: number,
): Promise<Record<string, number[]>> {
  const rows = await prisma.employee_class_section_assignments.findMany({
    where: { employee_id: employeeId },
    select: {
      class_id: true,
      section_id: true,
      subjects: { select: { subject_id: true } },
    },
  });
  return Object.fromEntries(
    rows.map((r) => [
      `${r.class_id}:${r.section_id}`,
      r.subjects.map((s) => s.subject_id).sort((a, b) => a - b),
    ]),
  );
}

beforeAll(async () => {
  ({ app, prisma, jwt } = await bootApp());
  await seedSchool(prisma);
  resolver = new TeachingResolver(prisma);
  await prisma.sections.create({ data: { id: SECTION_B, description: 'B' } });
  await prisma.users.create({
    data: {
      ...TEACHER_USER,
      full_name: 'Teacher 777',
      password_hash: 'x',
      is_active: true,
    },
  });
});

// The catalogue and trees are not cleared by seedSchool, so this spec leaves
// them empty for the next one (subject-trees.db-spec creates the same names).
const clearOwnTables = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "employee_progression_periods", "employee_profiles", "exam_runs", "subject_trees", "subjects" RESTART IDENTITY CASCADE',
  );

beforeEach(async () => {
  await clearOwnTables();
  const mk = (name: string) =>
    prisma.subjects.create({ data: { name } }).then((s) => s.id);
  MATHS = await mk('MATHEMATICS');
  PHYSICS = await mk('PHYSICS');
  ENGLISH = await mk('ENGLISH');
  URDU = await mk('URDU');
});

afterAll(async () => {
  if (prisma) await clearOwnTables();
  await prisma?.users.deleteMany({ where: { id: TEACHER_USER.id } });
  await app?.close();
});

describe('TAFSD-777: saving an employee keeps the subjects', () => {
  it('create saves subjects; the employee GET returns them', async () => {
    const id = await createEmployee('T777 CREATE', [
      {
        class_id: CLASS_AUG,
        section_id: SECTION,
        subject_ids: [PHYSICS, MATHS],
      },
      { class_id: CLASS_AUG, section_id: SECTION_B },
    ]);
    expect(await subjectsByPair(id)).toEqual({
      [`${CLASS_AUG}:${SECTION}`]: [MATHS, PHYSICS].sort((a, b) => a - b),
      [`${CLASS_AUG}:${SECTION_B}`]: [],
    });

    const res = await admin().get(`/hr/employees/${id}`);
    expect(res.status).toBe(200);
    const a = res.body.data.employee_class_section_assignments.find(
      (x: { section_id: number }) => x.section_id === SECTION,
    );
    expect(
      a.subjects
        .map((s: { subjects: { name: string } }) => s.subjects.name)
        .sort(),
    ).toEqual(['MATHEMATICS', 'PHYSICS']);
  });

  it('update replaces the subjects it is sent, keeps the ones it is not, and [] means "All subjects"', async () => {
    const id = await createEmployee('T777 UPDATE', [
      { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [MATHS] },
      { class_id: CLASS_AUG, section_id: SECTION_B, subject_ids: [ENGLISH] },
      { class_id: CLASS_APR, section_id: SECTION, subject_ids: [URDU] },
    ]);

    const res = await patchEmployee(id, {
      class_section_assignments: [
        // Sent: replaced.
        { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [PHYSICS] },
        // Not sent (an older client): kept.
        { class_id: CLASS_AUG, section_id: SECTION_B },
        // Sent empty: "All subjects".
        { class_id: CLASS_APR, section_id: SECTION, subject_ids: [] },
      ],
    });
    expect(res.status).toBe(200);
    expect(await subjectsByPair(id)).toEqual({
      [`${CLASS_AUG}:${SECTION}`]: [PHYSICS],
      [`${CLASS_AUG}:${SECTION_B}`]: [ENGLISH],
      [`${CLASS_APR}:${SECTION}`]: [],
    });
  });

  it('a payload with no subject_ids anywhere (the old form, the import) keeps every subject', async () => {
    const id = await createEmployee('T777 OLD CLIENT', [
      {
        class_id: CLASS_AUG,
        section_id: SECTION,
        subject_ids: [MATHS, ENGLISH],
      },
    ]);
    const res = await patchEmployee(id, {
      class_section_assignments: [
        { class_id: CLASS_AUG, section_id: SECTION },
        { class_id: CLASS_AUG, section_id: SECTION_B },
      ],
    });
    expect(res.status).toBe(200);
    expect(await subjectsByPair(id)).toEqual({
      [`${CLASS_AUG}:${SECTION}`]: [MATHS, ENGLISH].sort((a, b) => a - b),
      [`${CLASS_AUG}:${SECTION_B}`]: [],
    });
  });

  it('saving other fields leaves the assignments and subjects alone', async () => {
    const id = await createEmployee('T777 OTHER', [
      { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [URDU] },
    ]);
    const res = await patchEmployee(id, { notes: 'unrelated edit' });
    expect(res.status).toBe(200);
    expect(await subjectsByPair(id)).toEqual({
      [`${CLASS_AUG}:${SECTION}`]: [URDU],
    });
  });

  it('the progression snapshot carries subject_ids, and a subjects change opens a new period', async () => {
    const id = await createEmployee('T777 PROGRESSION', [
      { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [MATHS] },
    ]);
    const first = await prisma.employee_progression_periods.findFirstOrThrow({
      where: { employee_id: id, valid_to: null },
    });
    expect(first.class_sections).toEqual([
      {
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
        subject_ids: [MATHS],
      },
    ]);

    // Same subjects resent: no new period.
    await patchEmployee(id, {
      class_section_assignments: [{ class_id: CLASS_AUG, section_id: SECTION }],
    });
    expect(
      await prisma.employee_progression_periods.count({
        where: { employee_id: id },
      }),
    ).toBe(1);

    await patchEmployee(id, {
      class_section_assignments: [
        {
          class_id: CLASS_AUG,
          section_id: SECTION,
          subject_ids: [MATHS, PHYSICS],
        },
      ],
    });
    const periods = await prisma.employee_progression_periods.findMany({
      where: { employee_id: id },
      orderBy: { id: 'asc' },
    });
    expect(periods).toHaveLength(2);
    expect(periods[1].valid_to).toBeNull();
    expect(periods[1].class_sections).toEqual([
      {
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
        subject_ids: [MATHS, PHYSICS].sort((a, b) => a - b),
      },
    ]);
  });

  it('refuses a (class, section) listed twice and an unknown subject, changing nothing', async () => {
    const id = await createEmployee('T777 BAD', [
      { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [MATHS] },
    ]);
    const dup = await patchEmployee(id, {
      class_section_assignments: [
        { class_id: CLASS_AUG, section_id: SECTION },
        { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [PHYSICS] },
      ],
    });
    expect(dup.status).toBe(400);
    const unknown = await patchEmployee(id, {
      class_section_assignments: [
        { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [987654] },
      ],
    });
    expect(unknown.status).toBe(400);
    expect(await subjectsByPair(id)).toEqual({
      [`${CLASS_AUG}:${SECTION}`]: [MATHS],
    });
  });

  it('a subject a teacher is linked to is switched off, never deleted', async () => {
    await createEmployee('T777 SUBJECT IN USE', [
      { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [URDU] },
    ]);
    const res = await admin().delete(`/subject-trees/catalogue/${URDU}`);
    expect(res.status).toBe(200);
    expect(
      (await prisma.subjects.findUniqueOrThrow({ where: { id: URDU } }))
        .is_active,
    ).toBe(false);
  });
});

describe('TAFSD-777: Subjects choices for the form', () => {
  it('a class with a tree offers its top-level taught subjects; one without offers the catalogue', async () => {
    const tree = await prisma.subject_trees.create({
      data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG },
    });
    const physics = await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, subject_id: PHYSICS, sort_order: 2 },
    });
    await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, subject_id: MATHS, sort_order: 1 },
    });
    await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, parent_id: physics.id, paper_name: 'Paper 1' },
    });
    await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, subject_id: ENGLISH, is_removed: true },
    });
    await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, subject_id: URDU, is_taught: false },
    });

    const res = await admin()
      .get('/hr/employees/assignment-subject-options')
      .query({ class_ids: `${CLASS_AUG},${CLASS_APR}` });
    expect(res.status).toBe(200);
    const byClass = Object.fromEntries(
      res.body.data.classes.map(
        (c: {
          class_id: number;
          source: string;
          subjects: { name: string }[];
        }) => [
          c.class_id,
          { source: c.source, names: c.subjects.map((s) => s.name) },
        ],
      ),
    );
    expect(res.body.data.academic_year).toBe(YEAR);
    expect(byClass[CLASS_AUG]).toEqual({
      source: 'TREE',
      names: ['MATHEMATICS', 'PHYSICS'],
    });
    expect(byClass[CLASS_APR]).toEqual({
      source: 'CATALOGUE',
      names: ['ENGLISH', 'MATHEMATICS', 'PHYSICS', 'URDU'],
    });
  });
});

describe('TAFSD-777: the resolver against the database', () => {
  it('specific beats "All subjects", a group names the subject\'s teacher in every section, groups beat the section rule, papers resolve to their subject', async () => {
    const allSubjects = await createEmployee('T777 ALL', [
      { class_id: CLASS_AUG, section_id: SECTION },
      { class_id: CLASS_AUG, section_id: SECTION_B },
    ]);
    const physicsA = await createEmployee('T777 PHYSICS A', [
      { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [PHYSICS] },
    ]);
    const otherCampus = await createEmployee(
      'T777 CAMPUS B',
      [{ class_id: CLASS_AUG, section_id: SECTION, subject_ids: [PHYSICS] }],
      CAMPUS_B,
    );
    const groupTeacher = await createEmployee('T777 GROUP', []);
    await prisma.employee_profiles.update({
      where: { id: physicsA },
      data: { user_id: TEACHER_USER.id },
    });

    const group = await prisma.teaching_groups.create({
      data: {
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        subject_id: PHYSICS,
        employee_id: groupTeacher,
        academic_year: YEAR,
      },
    });
    await prisma.student_subject_enrollments.create({
      data: {
        student_id: STUDENT.A1,
        teaching_group_id: group.id,
        academic_year: YEAR,
      },
    });

    const base = { year: YEAR, campusId: CAMPUS_A, classId: CLASS_AUG };
    expect(
      await resolver.teachersFor({
        ...base,
        sectionId: SECTION,
        subjectId: PHYSICS,
      }),
    ).toEqual([physicsA, groupTeacher].sort((a, b) => a - b));
    expect(
      await resolver.teachersFor({
        ...base,
        sectionId: SECTION,
        subjectId: MATHS,
      }),
    ).toEqual([allSubjects]);
    expect(
      await resolver.teachersFor({
        ...base,
        sectionId: SECTION_B,
        subjectId: PHYSICS,
      }),
      // TAFSD-787: the group names Physics's teacher, so "All subjects" is not added.
    ).toEqual([groupTeacher]);
    expect(
      await resolver.teachersFor({ ...base, sectionId: 99, subjectId: MATHS }),
    ).toEqual([]);
    expect(
      await resolver.teachersFor({
        ...base,
        campusId: CAMPUS_B,
        sectionId: SECTION,
        subjectId: PHYSICS,
      }),
    ).toEqual([otherCampus]);

    const perStudent = await resolver.teacherForStudents({
      year: YEAR,
      subjectId: PHYSICS,
      studentCcs: [STUDENT.A1, STUDENT.A2],
    });
    expect(perStudent.get(STUDENT.A1)).toEqual({
      teacherIds: [groupTeacher],
      via: 'GROUP',
    });
    expect(perStudent.get(STUDENT.A2)).toEqual({
      teacherIds: [physicsA],
      via: 'SECTION',
    });

    // A run on the class tree: Physics P1 resolves through Physics.
    const tree = await prisma.subject_trees.create({
      data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG },
    });
    const physicsNode = await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, subject_id: PHYSICS },
    });
    const p1 = await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, parent_id: physicsNode.id, paper_name: 'P1' },
    });
    const mathsNode = await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, subject_id: MATHS },
    });
    const run = await prisma.exam_runs.create({
      data: { tree_id: tree.id, name: 'Mid-term' },
    });

    const user = { userId: TEACHER_USER.id };
    expect(
      await resolver.canEnterMarks(user, {
        runId: run.id,
        nodeId: p1.id,
        campusId: CAMPUS_A,
        sectionId: SECTION,
      }),
    ).toBe(true);
    expect(
      await resolver.canEnterMarks(user, {
        runId: run.id,
        nodeId: mathsNode.id,
        campusId: CAMPUS_A,
        sectionId: SECTION,
      }),
    ).toBe(false);
    expect(
      await resolver.canEnterMarks(user, {
        runId: run.id,
        nodeId: p1.id,
        campusId: CAMPUS_A,
        sectionId: SECTION_B,
      }),
    ).toBe(false);
    expect(
      await resolver.canEnterMarks(
        { ...user, enterAny: true },
        {
          runId: run.id,
          nodeId: mathsNode.id,
          campusId: CAMPUS_A,
          sectionId: SECTION_B,
        },
      ),
    ).toBe(true);

    // A teacher who has left no longer counts: the group's teacher is left.
    await prisma.employee_profiles.update({
      where: { id: physicsA },
      data: { employment_status: 'LEFT' },
    });
    expect(
      await resolver.teachersFor({
        ...base,
        sectionId: SECTION,
        subjectId: PHYSICS,
      }),
    ).toEqual([groupTeacher]);
  });
});

/** "campus:class:section" -> sorted subject ids. */
async function links(employeeId: number): Promise<Record<string, number[]>> {
  const rows = await prisma.employee_class_section_assignments.findMany({
    where: { employee_id: employeeId },
    select: {
      campus_id: true,
      class_id: true,
      section_id: true,
      subjects: { select: { subject_id: true } },
    },
  });
  return Object.fromEntries(
    rows.map((r) => [
      `${r.campus_id}:${r.class_id}:${r.section_id}`,
      r.subjects.map((x) => x.subject_id).sort((a, b) => a - b),
    ]),
  );
}

describe('TAFSD-777: each link has its own campus', () => {
  it('an omitted campus is the home campus; a given one is kept, also on a resave without it', async () => {
    const id = await createEmployee('T777 CAMPUS', [
      { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [MATHS] },
      {
        campus_id: CAMPUS_B,
        class_id: CLASS_AUG,
        section_id: SECTION_B,
        subject_ids: [PHYSICS],
      },
    ]);
    expect(await links(id)).toEqual({
      [`${CAMPUS_A}:${CLASS_AUG}:${SECTION}`]: [MATHS],
      [`${CAMPUS_B}:${CLASS_AUG}:${SECTION_B}`]: [PHYSICS],
    });

    // An old client: no campus, no subjects. Everything stays where it was.
    const res = await patchEmployee(id, {
      class_section_assignments: [
        { class_id: CLASS_AUG, section_id: SECTION },
        { class_id: CLASS_AUG, section_id: SECTION_B },
      ],
    });
    expect(res.status).toBe(200);
    expect(await links(id)).toEqual({
      [`${CAMPUS_A}:${CLASS_AUG}:${SECTION}`]: [MATHS],
      [`${CAMPUS_B}:${CLASS_AUG}:${SECTION_B}`]: [PHYSICS],
    });

    const got = await admin().get(`/hr/employees/${id}`);
    const other = got.body.data.employee_class_section_assignments.find(
      (x: { campus_id: number }) => x.campus_id === CAMPUS_B,
    );
    expect(other.campuses.campus_name).toBe('Test Campus B');

    const period = await prisma.employee_progression_periods.findFirstOrThrow({
      where: { employee_id: id, valid_to: null },
    });
    expect(period.class_sections).toEqual(
      expect.arrayContaining([
        {
          campus_id: CAMPUS_B,
          class_id: CLASS_AUG,
          section_id: SECTION_B,
          subject_ids: [PHYSICS],
        },
      ]),
    );
  });

  it('the same class/section at two campuses is two links; twice at one campus, or an unknown campus, is a 400', async () => {
    const id = await createEmployee('T777 TWO CAMPUSES', []);
    const ok = await patchEmployee(id, {
      class_section_assignments: [
        { class_id: CLASS_AUG, section_id: SECTION, subject_ids: [] },
        {
          campus_id: CAMPUS_B,
          class_id: CLASS_AUG,
          section_id: SECTION,
          subject_ids: [],
        },
      ],
    });
    expect(ok.status).toBe(200);
    expect(Object.keys(await links(id)).sort()).toEqual([
      `${CAMPUS_A}:${CLASS_AUG}:${SECTION}`,
      `${CAMPUS_B}:${CLASS_AUG}:${SECTION}`,
    ]);

    const dup = await patchEmployee(id, {
      class_section_assignments: [
        { class_id: CLASS_AUG, section_id: SECTION_B },
        { campus_id: CAMPUS_A, class_id: CLASS_AUG, section_id: SECTION_B },
      ],
    });
    expect(dup.status).toBe(400);
    const unknown = await patchEmployee(id, {
      class_section_assignments: [
        { campus_id: 9999, class_id: CLASS_AUG, section_id: SECTION },
      ],
    });
    expect(unknown.status).toBe(400);
    expect(Object.keys(await links(id))).toHaveLength(2);
  });

  it('a link at a second campus resolves at that campus, not at home', async () => {
    const teacher = await createEmployee('T777 SECOND CAMPUS', [
      {
        campus_id: CAMPUS_B,
        class_id: CLASS_AUG,
        section_id: SECTION,
        subject_ids: [PHYSICS],
      },
    ]);
    const base = { year: YEAR, classId: CLASS_AUG, sectionId: SECTION };
    expect(
      await resolver.teachersFor({
        ...base,
        campusId: CAMPUS_B,
        subjectId: PHYSICS,
      }),
    ).toEqual([teacher]);
    expect(
      await resolver.teachersFor({
        ...base,
        campusId: CAMPUS_A,
        subjectId: PHYSICS,
      }),
    ).toEqual([]);
    // The student at campus B is taught by them; the one at campus A is not.
    const perStudent = await resolver.teacherForStudents({
      year: YEAR,
      subjectId: PHYSICS,
      studentCcs: [STUDENT.B1, STUDENT.A1],
    });
    expect(perStudent.get(STUDENT.B1)).toEqual({
      teacherIds: [teacher],
      via: 'SECTION',
    });
    expect(perStudent.get(STUDENT.A1)).toEqual({ teacherIds: [], via: 'NONE' });
  });
});

describe('TAFSD-777: the assignment campus migration', () => {
  const dir = join(__dirname, '../../prisma/migrations');
  const migrationDir = readdirSync(dir).find((d) =>
    d.endsWith('_tafsd777_assignment_campus'),
  );
  /** The migration's statements, in order (it has no functions or DO blocks). */
  const statements = (): string[] =>
    readFileSync(join(dir, migrationDir!, 'migration.sql'), 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((x) => x.trim())
      .filter(Boolean);

  /** Put the table back the way it is on production before the migration. */
  async function toPreMigrationShape() {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "employee_class_section_assignments" RESTART IDENTITY CASCADE',
    );
    for (const sql of [
      'ALTER TABLE "employee_class_section_assignments" DROP CONSTRAINT "employee_class_section_assignments_campus_id_fkey"',
      'DROP INDEX "employee_class_section_assignments_emp_campus_class_sec_key"',
      'DROP INDEX "employee_class_section_assignments_campus_id_class_id_secti_idx"',
      'ALTER TABLE "employee_class_section_assignments" DROP COLUMN "campus_id"',
      'CREATE UNIQUE INDEX "employee_class_section_assignments_employee_id_class_id_se_key" ON "employee_class_section_assignments"("employee_id", "class_id", "section_id")',
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
  }

  async function employeeRow(code: string, campusId: number | null) {
    return (
      await prisma.employee_profiles.create({
        data: { employee_code: code, full_name: code, campus_id: campusId },
      })
    ).id;
  }

  async function oldLink(employeeId: number, sectionId: number) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "employee_class_section_assignments" (employee_id, class_id, section_id) VALUES (${employeeId}, ${CLASS_AUG}, ${sectionId})`,
    );
  }

  it('exists, and backfills every link from the home campus before making the column required', async () => {
    expect(migrationDir).toBeDefined();
    const a = await employeeRow('T777 MIG A', CAMPUS_A);
    const b = await employeeRow('T777 MIG B', CAMPUS_B);
    await toPreMigrationShape();
    await oldLink(a, SECTION);
    await oldLink(a, SECTION_B);
    await oldLink(b, SECTION);

    for (const sql of statements()) await prisma.$executeRawUnsafe(sql);

    const rows = await prisma.$queryRawUnsafe<
      { employee_id: number; campus_id: number }[]
    >(
      'SELECT employee_id, campus_id FROM "employee_class_section_assignments" ORDER BY id',
    );
    expect(rows).toEqual([
      { employee_id: a, campus_id: CAMPUS_A },
      { employee_id: a, campus_id: CAMPUS_A },
      { employee_id: b, campus_id: CAMPUS_B },
    ]);
    const [col] = await prisma.$queryRawUnsafe<{ is_nullable: string }[]>(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'employee_class_section_assignments' AND column_name = 'campus_id'`,
    );
    expect(col.is_nullable).toBe('NO');
    const indexes = await prisma.$queryRawUnsafe<{ indexname: string }[]>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'employee_class_section_assignments' ORDER BY indexname`,
    );
    expect(indexes.map((i) => i.indexname)).toEqual([
      'employee_class_section_assignments_campus_id_class_id_secti_idx',
      'employee_class_section_assignments_emp_campus_class_sec_key',
      'employee_class_section_assignments_pkey',
    ]);

    // The new key: the same class/section at a second campus is allowed.
    await prisma.employee_class_section_assignments.create({
      data: {
        employee_id: a,
        campus_id: CAMPUS_B,
        class_id: CLASS_AUG,
        section_id: SECTION,
      },
    });
  });

  it('stops, rather than guesses, when a linked employee has no home campus', async () => {
    const orphan = await employeeRow('T777 MIG NO CAMPUS', null);
    await toPreMigrationShape();
    await oldLink(orphan, SECTION);

    const all = statements();
    const notNull = all.findIndex((x) => /SET NOT NULL/.test(x));
    for (const sql of all.slice(0, notNull))
      await prisma.$executeRawUnsafe(sql);
    await expect(prisma.$executeRawUnsafe(all[notNull])).rejects.toThrow();

    // Restore the table to the schema's shape for the rest of the suite.
    await prisma.$executeRawUnsafe(
      'DELETE FROM "employee_class_section_assignments"',
    );
    for (const sql of all.slice(notNull)) await prisma.$executeRawUnsafe(sql);
  });
});
