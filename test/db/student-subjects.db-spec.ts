/**
 * TAFSD-778: Subjects is the record of who takes what. Teaching groups write to
 * it (enrol opens a choice, leaving or deactivating ends it unless another
 * active group of that subject holds the student), the Student subjects grid
 * ticks and unticks, and the one-off backfill copies old enrolments, once.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { pktDateKey } from '../../src/common/utils/pkt-time.util';
import { backfillChoicesFromEnrollments } from '../../src/modules/subject-trees/student-subjects.backfill';
import { StudentSubjectsService } from '../../src/modules/subject-trees/student-subjects.service';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CLASS_AUG,
  CLASS_APR,
  STUDENT,
  USERS,
  YEAR,
  seedSchool,
} from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let admin: ReturnType<typeof client>;
let picker: ReturnType<typeof client>;

const TODAY = pktDateKey();
const subj: Record<string, number> = {};
const node: Record<string, number> = {};
let teacherA: number;
let teacherB: number;

type Grid = {
  electives: { id: number; label: string }[];
  compulsory: { id: number; label: string }[];
  warnings: { code: string }[];
  students: {
    cc: number;
    ticked: number[];
    groups: Record<number, { group_id: number; teacher: string }[]>;
    option_groups: { picked: number; ok: boolean }[];
  }[];
  sections: { id: number }[];
  campuses: { id: number }[];
};

const openChoice = (student: number, nodeId: number) =>
  prisma.student_subject_choices.findFirst({
    where: { student_id: student, node_id: nodeId, ends_on: null },
  });

async function group(subject: string, employee: number, classId = CLASS_AUG) {
  return prisma.teaching_groups.create({
    data: {
      campus_id: CAMPUS_A,
      class_id: classId,
      subject_id: subj[subject],
      employee_id: employee,
      academic_year: YEAR,
    },
  });
}

async function grid(qs = ''): Promise<Grid> {
  return (
    await admin
      .get(
        `/subject-trees/student-subjects/grid?class_id=${CLASS_AUG}&year=${YEAR}${qs}`,
      )
      .expect(200)
  ).body.data;
}

beforeAll(async () => {
  ({ app, prisma, jwt } = await bootApp());
  await seedSchool(prisma);
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "student_subject_choices", "subject_tree_nodes", "subject_option_groups", "subject_trees", "student_subject_enrollments", "teaching_groups", "subjects", "employee_profiles" RESTART IDENTITY CASCADE',
  );
  admin = client(app, tokenFor(jwt, USERS.admin));
  // Holds Subjects with "Set student electives", but not Teaching Groups.
  await prisma.user_tile_grants.create({
    data: {
      user_id: USERS.viewer.id,
      tile_id: 'school-setup.subjects',
      allow: true,
      granted_by: USERS.admin.id,
    },
  });
  await prisma.user_tile_action_grants.create({
    data: {
      user_id: USERS.viewer.id,
      tile_id: 'school-setup.subjects',
      action_id: 'electives.manage',
      allow: true,
      granted_by: USERS.admin.id,
    },
  });
  picker = client(app, tokenFor(jwt, USERS.viewer));

  for (const name of [
    'ENGLISH',
    'PHYSICS',
    'CHEMISTRY',
    'BIOLOGY',
    'URDU',
    'ARABIC',
  ]) {
    subj[name] = (await prisma.subjects.create({ data: { name } })).id;
  }
  const mk = (code: string, name: string) =>
    prisma.employee_profiles.create({
      data: {
        employee_code: code,
        full_name: name,
        campus_id: CAMPUS_A,
        monthly_pay: new Prisma.Decimal(1),
        join_date: new Date('2024-01-01'),
      },
    });
  teacherA = (await mk('T778A', 'Teacher Alpha')).id;
  teacherB = (await mk('T778B', 'Teacher Beta')).id;
  await prisma.campus_classes.upsert({
    where: { campus_id_class_id: { campus_id: CAMPUS_A, class_id: CLASS_AUG } },
    create: { campus_id: CAMPUS_A, class_id: CLASS_AUG },
    update: { is_active: true },
  });

  // Class VI tree: English (compulsory, with a paper), Physics + Chemistry (electives),
  // Biology (compulsory but in an option group with Chemistry), Urdu (compulsory).
  const tree = await prisma.subject_trees.create({
    data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG },
  });
  const og = await prisma.subject_option_groups.create({
    data: { tree_id: tree.id, name: 'Science', pick_count: 1 },
  });
  const add = async (
    name: string,
    data: Partial<Prisma.subject_tree_nodesUncheckedCreateInput> = {},
  ) => {
    node[name] = (
      await prisma.subject_tree_nodes.create({
        data: {
          tree_id: tree.id,
          subject_id: subj[name],
          sort_order: Object.keys(node).length,
          ...data,
        },
      })
    ).id;
  };
  await add('ENGLISH');
  node.ENGLISH_P1 = (
    await prisma.subject_tree_nodes.create({
      data: {
        tree_id: tree.id,
        parent_id: node.ENGLISH,
        paper_name: 'Paper 1',
      },
    })
  ).id;
  await add('PHYSICS', { is_compulsory: false });
  await add('CHEMISTRY', { is_compulsory: false, option_group_id: og.id });
  await add('BIOLOGY', { option_group_id: og.id });
  await add('URDU');

  // O-Level I (CLASS_APR): a tree whose subjects are all compulsory, with a teaching group (AS today).
  const apr = await prisma.subject_trees.create({
    data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_APR },
  });
  await prisma.subject_tree_nodes.create({
    data: { tree_id: apr.id, subject_id: subj.PHYSICS },
  });
});

afterAll(async () => {
  await prisma?.$executeRawUnsafe(
    'TRUNCATE TABLE "student_subject_choices", "subject_tree_nodes", "subject_option_groups", "subject_trees", "student_subject_enrollments", "teaching_groups", "subjects", "employee_profiles" RESTART IDENTITY CASCADE',
  );
  await prisma?.user_tile_action_grants.deleteMany({
    where: { tile_id: 'school-setup.subjects' },
  });
  await prisma?.user_tile_grants.deleteMany({
    where: { tile_id: 'school-setup.subjects' },
  });
  await app?.close();
});

describe('teaching groups write to Subjects', () => {
  it('enrolling opens a choice for the group subject, from today', async () => {
    const g = await group('PHYSICS', teacherA);
    await admin
      .post(`/teaching-groups/${g.id}/enrollments`)
      .send({ student_ids: [STUDENT.A1, STUDENT.A2], academic_year: YEAR })
      .expect(201);
    const c = await openChoice(STUDENT.A1, node.PHYSICS);
    expect(c).not.toBeNull();
    expect(c!.starts_on.toISOString().slice(0, 10)).toBe(TODAY);
    // Enrolling again does not open a second one.
    await admin
      .post(`/teaching-groups/${g.id}/enrollments`)
      .send({ student_ids: [STUDENT.A1], academic_year: YEAR })
      .expect(201);
    expect(
      await prisma.student_subject_choices.count({
        where: { student_id: STUDENT.A1, node_id: node.PHYSICS },
      }),
    ).toBe(1);
  });

  it('leaving ends the choice unless another active group of that subject holds the student', async () => {
    const [g1] = await prisma.teaching_groups.findMany({
      where: { subject_id: subj.PHYSICS, class_id: CLASS_AUG },
    });
    const g2 = await group('PHYSICS', teacherB);
    await admin
      .post(`/teaching-groups/${g2.id}/enrollments`)
      .send({ student_ids: [STUDENT.A1], academic_year: YEAR })
      .expect(201);

    // A1 is in both: leaving one keeps the choice.
    await admin
      .delete(`/teaching-groups/${g1.id}/enrollments/${STUDENT.A1}`)
      .expect(200);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).not.toBeNull();
    // Leaving the last one ends it today.
    const res = await admin
      .delete(`/teaching-groups/${g2.id}/enrollments/${STUDENT.A1}`)
      .expect(200);
    expect(res.body.data.choice_ended).toBe(true);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).toBeNull();
    const ended = await prisma.student_subject_choices.findFirst({
      where: { student_id: STUDENT.A1, node_id: node.PHYSICS },
    });
    expect(ended!.ends_on!.toISOString().slice(0, 10)).toBe(TODAY);

    // Re-enrolling the same day reopens that row instead of adding one.
    await admin
      .post(`/teaching-groups/${g2.id}/enrollments`)
      .send({ student_ids: [STUDENT.A1], academic_year: YEAR })
      .expect(201);
    expect(
      await prisma.student_subject_choices.count({
        where: { student_id: STUDENT.A1, node_id: node.PHYSICS },
      }),
    ).toBe(1);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).not.toBeNull();
  });

  it("deactivating a group ends its students' choices; reactivating reopens them", async () => {
    const g = await group('CHEMISTRY', teacherA);
    await admin
      .post(`/teaching-groups/${g.id}/enrollments`)
      .send({ student_ids: [STUDENT.A2], academic_year: YEAR })
      .expect(201);
    expect(await openChoice(STUDENT.A2, node.CHEMISTRY)).not.toBeNull();
    // Has enrolments, so DELETE deactivates.
    expect(
      (await admin.delete(`/teaching-groups/${g.id}`).expect(200)).body.data,
    ).toEqual({ deactivated: true });
    expect(await openChoice(STUDENT.A2, node.CHEMISTRY)).toBeNull();
    await admin
      .patch(`/teaching-groups/${g.id}`)
      .send({ is_active: true })
      .expect(200);
    expect(await openChoice(STUDENT.A2, node.CHEMISTRY)).not.toBeNull();
    await admin
      .patch(`/teaching-groups/${g.id}`)
      .send({ is_active: false })
      .expect(200);
    expect(await openChoice(STUDENT.A2, node.CHEMISTRY)).toBeNull();
  });

  it('a subject the class tree lacks writes no choice and still enrols', async () => {
    const g = await group('ARABIC', teacherA);
    await admin
      .post(`/teaching-groups/${g.id}/enrollments`)
      .send({ student_ids: [STUDENT.A2], academic_year: YEAR })
      .expect(201);
    expect(
      await prisma.student_subject_enrollments.count({
        where: { teaching_group_id: g.id },
      }),
    ).toBe(1);
    expect(
      await prisma.student_subject_choices.count({
        where: {
          student_id: STUDENT.A2,
          subject_tree_nodes: { subject_id: subj.ARABIC },
        },
      }),
    ).toBe(0);
  });
});

describe('Student subjects grid', () => {
  it('lists electives (not compulsory, or in an option group) across the top', async () => {
    const g = await grid();
    expect(g.electives.map((e) => e.label)).toEqual([
      'PHYSICS',
      'CHEMISTRY',
      'BIOLOGY',
    ]);
    expect(g.compulsory.map((e) => e.label)).toEqual(['ENGLISH', 'URDU']);
    expect(g.warnings).toEqual([]);
    const a1 = g.students.find((s) => s.cc === STUDENT.A1)!;
    expect(a1.ticked).toEqual([node.PHYSICS]);
    expect(a1.groups[node.PHYSICS].map((x) => x.teacher)).toEqual([
      'Teacher Beta',
    ]);
    // Science: picks 0 of 1.
    expect(a1.option_groups[0]).toMatchObject({ picked: 0, ok: false });
  });

  it('searches on the server and filters by several campuses and sections', async () => {
    expect(
      (await grid(`&q=GR-${STUDENT.A2}`)).students.map((s) => s.cc),
    ).toEqual([STUDENT.A2]);
    expect((await grid('&q=Campus B')).students.map((s) => s.cc)).toEqual([
      STUDENT.B1,
    ]);
    expect(
      (await grid(`&campus_ids=${CAMPUS_A}`)).students.map((s) => s.cc).sort(),
    ).toEqual([STUDENT.A1, STUDENT.A2]);
    const all = await grid();
    expect(all.campuses).toHaveLength(2);
    expect(
      (await grid(`&section_ids=${all.sections[0].id},999`)).students,
    ).toHaveLength(3);
  });

  it('a tick opens a choice today; an untick ends it today', async () => {
    await picker
      .post('/subject-trees/student-subjects/tick')
      .send({ student_id: STUDENT.B1, node_id: node.BIOLOGY })
      .expect(201);
    let b1 = (await grid()).students.find((s) => s.cc === STUDENT.B1)!;
    expect(b1.ticked).toEqual([node.BIOLOGY]);
    expect(b1.option_groups[0]).toMatchObject({ picked: 1, ok: true });
    await picker
      .post('/subject-trees/student-subjects/untick')
      .send({ student_id: STUDENT.B1, node_id: node.BIOLOGY })
      .expect(201);
    b1 = (await grid()).students.find((s) => s.cc === STUDENT.B1)!;
    expect(b1.ticked).toEqual([]);
    const c = await prisma.student_subject_choices.findFirst({
      where: { student_id: STUDENT.B1, node_id: node.BIOLOGY },
    });
    expect(c!.ends_on!.toISOString().slice(0, 10)).toBe(TODAY);
    // A compulsory subject outside any group, or a paper, is not on the grid.
    await picker
      .post('/subject-trees/student-subjects/tick')
      .send({ student_id: STUDENT.B1, node_id: node.ENGLISH })
      .expect(400);
    await picker
      .post('/subject-trees/student-subjects/tick')
      .send({ student_id: STUDENT.B1, node_id: node.ENGLISH_P1 })
      .expect(400);
  });

  it('unticking a subject held by a teaching group asks first; yes removes the enrolment and ends the choice', async () => {
    // A1 is in Teacher Beta's Physics group.
    const res = await admin
      .post('/subject-trees/student-subjects/untick')
      .send({ student_id: STUDENT.A1, node_id: node.PHYSICS })
      .expect(409);
    expect(res.body.message).toContain("Teacher Beta's");
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).not.toBeNull();
    // Someone without Teaching Groups "enrol" cannot take the student out of the group.
    await picker
      .post('/subject-trees/student-subjects/untick')
      .send({
        student_id: STUDENT.A1,
        node_id: node.PHYSICS,
        remove_from_groups: true,
      })
      .expect(403);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).not.toBeNull();

    const ok = await admin
      .post('/subject-trees/student-subjects/untick')
      .send({
        student_id: STUDENT.A1,
        node_id: node.PHYSICS,
        remove_from_groups: true,
      })
      .expect(201);
    expect(ok.body.data.removed_from_groups).toHaveLength(1);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).toBeNull();
    expect(
      await prisma.student_subject_enrollments.count({
        where: {
          student_id: STUDENT.A1,
          teaching_groups: { subject_id: subj.PHYSICS, class_id: CLASS_AUG },
        },
      }),
    ).toBe(0);
  });

  it('warns on a class with teaching groups but no electives', async () => {
    await group('PHYSICS', teacherA, CLASS_APR);
    const g: Grid = (
      await admin
        .get(
          `/subject-trees/student-subjects/grid?class_id=${CLASS_APR}&year=${YEAR}`,
        )
        .expect(200)
    ).body.data;
    expect(g.electives).toEqual([]);
    expect(g.warnings.map((w) => w.code)).toEqual(['NO_ELECTIVES_WITH_GROUPS']);
  });

  it('studentsTaking answers for a compulsory subject, its paper, an elective and a group subject', async () => {
    const svc = app.get(StudentSubjectsService);
    const ccs = [STUDENT.A1, STUDENT.A2, STUDENT.B1];
    const taking = await svc.studentsTaking(
      [node.ENGLISH, node.ENGLISH_P1, node.PHYSICS, node.BIOLOGY],
      ccs,
    );
    expect([...taking.get(node.ENGLISH)!].sort()).toEqual(ccs);
    expect([...taking.get(node.ENGLISH_P1)!].sort()).toEqual(ccs);
    // A2 is in Teacher Alpha's Physics group; A1 left; B1 never took it.
    expect([...taking.get(node.PHYSICS)!]).toEqual([STUDENT.A2]);
    // Biology is compulsory but in an option group, and B1 unticked it.
    expect([...taking.get(node.BIOLOGY)!]).toEqual([]);
    expect(await svc.takesSubject(STUDENT.A2, node.PHYSICS)).toBe(true);
  });

  it('needs the Subjects tile', async () => {
    const noTile = client(app, tokenFor(jwt, USERS.clerk));
    await noTile
      .get(`/subject-trees/student-subjects/grid?class_id=${CLASS_AUG}`)
      .expect(403);
    await noTile
      .post('/subject-trees/student-subjects/tick')
      .send({ student_id: STUDENT.A1, node_id: node.PHYSICS })
      .expect(403);
  });
});

describe('backfill of old enrolments', () => {
  it('copies enrolments into choices from their date, reports unmatched ones, and is idempotent', async () => {
    await prisma.student_subject_choices.deleteMany({});
    await prisma.student_subject_enrollments.deleteMany({});
    const urduA = await group('URDU', teacherA);
    const urduB = await group('URDU', teacherB);
    const chem = await prisma.teaching_groups.findFirstOrThrow({
      where: { subject_id: subj.CHEMISTRY },
    }); // inactive
    const arabic = await prisma.teaching_groups.findFirstOrThrow({
      where: { subject_id: subj.ARABIC },
    });
    await prisma.student_subject_enrollments.createMany({
      data: [
        // A1 in both Urdu groups: one choice, from the earlier date (PKT).
        {
          student_id: STUDENT.A1,
          teaching_group_id: urduA.id,
          academic_year: YEAR,
          created_at: new Date('2026-08-13T02:44:20Z'),
        },
        {
          student_id: STUDENT.A1,
          teaching_group_id: urduB.id,
          academic_year: YEAR,
          created_at: new Date('2026-09-01T10:00:00Z'),
        },
        // 20:00 UTC on 31 Aug is 1 Sep in Pakistan.
        {
          student_id: STUDENT.A2,
          teaching_group_id: urduA.id,
          academic_year: YEAR,
          created_at: new Date('2026-08-31T20:00:00Z'),
        },
        {
          student_id: STUDENT.A2,
          teaching_group_id: arabic.id,
          academic_year: YEAR,
          created_at: new Date('2026-08-20T05:00:00Z'),
        },
        {
          student_id: STUDENT.A2,
          teaching_group_id: chem.id,
          academic_year: YEAR,
          created_at: new Date('2026-08-20T05:00:00Z'),
        },
      ],
    });

    const dry = await backfillChoicesFromEnrollments(prisma, { apply: false });
    expect(dry).toMatchObject({
      enrollments_total: 5,
      enrollments_inactive_group: 1,
      enrollments_considered: 4,
      matched_enrollments: 3,
      pairs: 2,
      created: 0,
    });
    expect(dry.unmatched.map((u) => u.subject)).toEqual(['ARABIC']);
    expect(await prisma.student_subject_choices.count()).toBe(0);

    const first = await backfillChoicesFromEnrollments(prisma, { apply: true });
    expect(first.created).toBe(2);
    const a1 = await openChoice(STUDENT.A1, node.URDU);
    const a2 = await openChoice(STUDENT.A2, node.URDU);
    expect(a1!.starts_on.toISOString().slice(0, 10)).toBe('2026-08-13');
    expect(a2!.starts_on.toISOString().slice(0, 10)).toBe('2026-09-01');

    const second = await backfillChoicesFromEnrollments(prisma, {
      apply: true,
    });
    expect(second.created).toBe(0);
    expect(second.already_open).toHaveLength(2);
    expect(await prisma.student_subject_choices.count()).toBe(2);
  });
});
