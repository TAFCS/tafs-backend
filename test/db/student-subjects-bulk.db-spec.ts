/**
 * TAFSD-782: the Student subjects grid's shortcuts. One elective ticked or
 * unticked for many students in one go (column All / None, selected rows, a
 * pasted G.R. list), with the single cell's rules: skip students the subject
 * is not offered to or who are already in that state, and take students out
 * of a teaching group only when asked to.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { pktDateKey } from '../../src/common/utils/pkt-time.util';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CAMPUS_B,
  CLASS_APR,
  CLASS_AUG,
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
let clerk: ReturnType<typeof client>;

const TODAY = pktDateKey();
const subj: Record<string, number> = {};
const node: Record<string, number> = {};
let teacher: number;
const CLASS_STUDENTS = [STUDENT.A1, STUDENT.A2, STUDENT.B1];

const TABLES =
  'TRUNCATE TABLE "student_subject_choices", "subject_tree_nodes", "subject_option_groups", "subject_trees", "student_subject_enrollments", "teaching_groups", "subjects", "employee_profiles" RESTART IDENTITY CASCADE';

const openChoice = (student: number, nodeId: number) =>
  prisma.student_subject_choices.findFirst({
    where: { student_id: student, node_id: nodeId, ends_on: null },
  });

const bulk = (who: ReturnType<typeof client>, body: Record<string, unknown>) =>
  who
    .post('/subject-trees/student-subjects/bulk')
    .send({ class_id: CLASS_AUG, year: YEAR, ...body });

async function grant(userId: string) {
  await prisma.user_tile_grants.create({
    data: {
      user_id: userId,
      tile_id: 'school-setup.subjects',
      allow: true,
      granted_by: USERS.admin.id,
    },
  });
  await prisma.user_tile_action_grants.create({
    data: {
      user_id: userId,
      tile_id: 'school-setup.subjects',
      action_id: 'electives.manage',
      allow: true,
      granted_by: USERS.admin.id,
    },
  });
}

/** Audit rows are written after the response; wait for them. */
async function auditNotes(action: string, nodeId: number): Promise<string[]> {
  for (let i = 0; i < 20; i++) {
    const rows = await prisma.audit_logs.findMany({
      where: {
        entity_type: 'STUDENT_SUBJECT',
        entity_id: String(nodeId),
        action,
      },
      select: { note: true },
    });
    if (rows.length) return rows.map((r) => r.note ?? '');
    await new Promise((r) => setTimeout(r, 100));
  }
  return [];
}

beforeAll(async () => {
  ({ app, prisma, jwt } = await bootApp());
  await seedSchool(prisma);
  await prisma.$executeRawUnsafe(TABLES);
  admin = client(app, tokenFor(jwt, USERS.admin));
  // Subjects with "Set student electives", but not Teaching Groups.
  await grant(USERS.viewer.id);
  picker = client(app, tokenFor(jwt, USERS.viewer));
  // The same, scoped to campus A.
  await grant(USERS.clerk.id);
  clerk = client(app, tokenFor(jwt, USERS.clerk));

  for (const name of ['ENGLISH', 'PHYSICS', 'SINDHI']) {
    subj[name] = (await prisma.subjects.create({ data: { name } })).id;
  }
  teacher = (
    await prisma.employee_profiles.create({
      data: {
        employee_code: 'T782',
        full_name: 'Teacher Gamma',
        campus_id: CAMPUS_A,
        monthly_pay: new Prisma.Decimal(1),
        join_date: new Date('2024-01-01'),
      },
    })
  ).id;
  await prisma.campus_classes.upsert({
    where: { campus_id_class_id: { campus_id: CAMPUS_A, class_id: CLASS_AUG } },
    create: { campus_id: CAMPUS_A, class_id: CLASS_AUG },
    update: { is_active: true },
  });

  const tree = await prisma.subject_trees.create({
    data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG },
  });
  node.ENGLISH = (
    await prisma.subject_tree_nodes.create({
      data: { tree_id: tree.id, subject_id: subj.ENGLISH, sort_order: 0 },
    })
  ).id;
  node.PHYSICS = (
    await prisma.subject_tree_nodes.create({
      data: {
        tree_id: tree.id,
        subject_id: subj.PHYSICS,
        sort_order: 1,
        is_compulsory: false,
      },
    })
  ).id;
  // Sindhi: an elective campus B does not offer.
  node.SINDHI = (
    await prisma.subject_tree_nodes.create({
      data: {
        tree_id: tree.id,
        subject_id: subj.SINDHI,
        sort_order: 2,
        is_compulsory: false,
        campus_exclusions: { create: { campus_id: CAMPUS_B } },
      },
    })
  ).id;
  // Another class's elective.
  const apr = await prisma.subject_trees.create({
    data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_APR },
  });
  node.APR_PHYSICS = (
    await prisma.subject_tree_nodes.create({
      data: { tree_id: apr.id, subject_id: subj.PHYSICS, is_compulsory: false },
    })
  ).id;
});

afterAll(async () => {
  await prisma?.$executeRawUnsafe(TABLES);
  await prisma?.user_tile_action_grants.deleteMany({
    where: { tile_id: 'school-setup.subjects' },
  });
  await prisma?.user_tile_grants.deleteMany({
    where: { tile_id: 'school-setup.subjects' },
  });
  await app?.close();
});

describe('bulk tick', () => {
  it('ticks the students who lack it and skips the ones who already take it', async () => {
    await picker
      .post('/subject-trees/student-subjects/tick')
      .send({ student_id: STUDENT.A1, node_id: node.PHYSICS })
      .expect(201);
    const res = await bulk(picker, {
      node_id: node.PHYSICS,
      action: 'tick',
      student_ccs: CLASS_STUDENTS,
    }).expect(201);
    expect(res.body.data).toMatchObject({
      action: 'tick',
      changed: 2,
      changed_ccs: [STUDENT.A2, STUDENT.B1],
      removed_from_groups: 0,
      skipped: [{ cc: STUDENT.A1, reason: 'already_ticked' }],
    });
    for (const cc of CLASS_STUDENTS) {
      const c = await openChoice(cc, node.PHYSICS);
      expect(c).not.toBeNull();
      expect(c!.starts_on.toISOString().slice(0, 10)).toBe(TODAY);
    }
    // One row each: nothing duplicated.
    expect(
      await prisma.student_subject_choices.count({
        where: { node_id: node.PHYSICS },
      }),
    ).toBe(3);
    const notes = await auditNotes('CHOICE_STARTED', node.PHYSICS);
    expect(
      notes.filter((n) => n.includes('(Student subjects grid, bulk)')),
    ).toHaveLength(2);
  });

  it('skips students whose campus does not offer the subject', async () => {
    const res = await bulk(picker, {
      node_id: node.SINDHI,
      action: 'tick',
      student_ccs: CLASS_STUDENTS,
    }).expect(201);
    expect(res.body.data.changed).toBe(2);
    expect(res.body.data.skipped).toEqual([
      { cc: STUDENT.B1, reason: 'not_offered' },
    ]);
    expect(await openChoice(STUDENT.B1, node.SINDHI)).toBeNull();
  });
});

describe('bulk untick', () => {
  it('leaves teaching-group members alone unless asked, and needs Teaching Groups to remove them', async () => {
    const g = await prisma.teaching_groups.create({
      data: {
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        subject_id: subj.PHYSICS,
        employee_id: teacher,
        academic_year: YEAR,
      },
    });
    await admin
      .post(`/teaching-groups/${g.id}/enrollments`)
      .send({ student_ids: [STUDENT.A2], academic_year: YEAR })
      .expect(201);

    // "No": untick the others, A2 stays ticked and in the group.
    const no = await bulk(picker, {
      node_id: node.PHYSICS,
      action: 'untick',
      student_ccs: CLASS_STUDENTS,
      remove_from_groups: false,
    }).expect(201);
    expect(no.body.data).toMatchObject({
      changed: 2,
      changed_ccs: [STUDENT.A1, STUDENT.B1],
      removed_from_groups: 0,
      skipped: [{ cc: STUDENT.A2, reason: 'in_teaching_group' }],
    });
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).toBeNull();
    expect(await openChoice(STUDENT.B1, node.PHYSICS)).toBeNull();
    const ended = await prisma.student_subject_choices.findFirst({
      where: { student_id: STUDENT.A1, node_id: node.PHYSICS },
    });
    expect(ended!.ends_on!.toISOString().slice(0, 10)).toBe(TODAY);
    expect(await openChoice(STUDENT.A2, node.PHYSICS)).not.toBeNull();

    // "Yes" without Teaching Groups: enrol is refused, and nothing changes.
    await bulk(picker, {
      node_id: node.PHYSICS,
      action: 'untick',
      student_ccs: CLASS_STUDENTS,
      remove_from_groups: true,
    }).expect(403);
    expect(await openChoice(STUDENT.A2, node.PHYSICS)).not.toBeNull();

    // "Yes": A2 leaves the group and the subject; the others were already off.
    const yes = await bulk(admin, {
      node_id: node.PHYSICS,
      action: 'untick',
      student_ccs: CLASS_STUDENTS,
      remove_from_groups: true,
    }).expect(201);
    expect(yes.body.data).toMatchObject({
      changed: 1,
      changed_ccs: [STUDENT.A2],
      removed_from_groups: 1,
      skipped: [
        { cc: STUDENT.A1, reason: 'not_ticked' },
        { cc: STUDENT.B1, reason: 'not_ticked' },
      ],
    });
    expect(await openChoice(STUDENT.A2, node.PHYSICS)).toBeNull();
    expect(
      await prisma.student_subject_enrollments.count({
        where: { teaching_group_id: g.id },
      }),
    ).toBe(0);
  });
});

describe('bulk checks', () => {
  it('refuses the whole batch when a student is not in the class, or not in scope', async () => {
    await bulk(picker, {
      node_id: node.PHYSICS,
      action: 'tick',
      student_ccs: [STUDENT.A1, STUDENT.A_APR],
    }).expect(400);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).toBeNull();

    // The clerk sees campus A only.
    await bulk(clerk, {
      node_id: node.PHYSICS,
      action: 'tick',
      student_ccs: [STUDENT.A1, STUDENT.B1],
    }).expect(400);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).toBeNull();
    await bulk(clerk, {
      node_id: node.PHYSICS,
      action: 'tick',
      student_ccs: [STUDENT.A1],
    }).expect(201);
    expect(await openChoice(STUDENT.A1, node.PHYSICS)).not.toBeNull();
  });

  it("refuses a compulsory subject, another class's subject, another year and an oversized batch", async () => {
    const base = { action: 'tick', student_ccs: [STUDENT.A2] };
    await bulk(picker, { ...base, node_id: node.ENGLISH }).expect(400);
    await bulk(picker, { ...base, node_id: node.APR_PHYSICS }).expect(400);
    await bulk(picker, {
      ...base,
      node_id: node.PHYSICS,
      year: '2025-2026',
    }).expect(400);
    await bulk(picker, {
      ...base,
      node_id: node.PHYSICS,
      student_ccs: Array.from({ length: 501 }, (_, i) => i + 1),
    }).expect(400);
    await bulk(picker, {
      ...base,
      node_id: node.PHYSICS,
      action: 'flip',
    }).expect(400);
    expect(await openChoice(STUDENT.A2, node.PHYSICS)).toBeNull();
  });

  it('needs the Subjects tile with "Set student electives"', async () => {
    const noEdit = client(app, tokenFor(jwt, USERS.noEdit));
    await bulk(noEdit, {
      node_id: node.PHYSICS,
      action: 'tick',
      student_ccs: [STUDENT.A2],
    }).expect(403);
    await noEdit
      .post('/subject-trees/student-subjects/resolve-gr')
      .send({ class_id: CLASS_AUG, gr_numbers: ['GR-9001'] })
      .expect(403);
  });
});

describe('resolve pasted G.R. numbers', () => {
  it("matches the class's students loosely and lists the rest as not found", async () => {
    const res = await picker
      .post('/subject-trees/student-subjects/resolve-gr')
      .send({
        class_id: CLASS_AUG,
        gr_numbers: [
          'gr-9001',
          ' GR 9101 ',
          `GR-${STUDENT.A_APR}`,
          'nope',
          'GR-9001',
        ],
      })
      .expect(201);
    expect(res.body.data.students.map((s: { cc: number }) => s.cc)).toEqual([
      STUDENT.A1,
      STUDENT.B1,
    ]);
    expect(res.body.data.students[0]).toMatchObject({
      gr_number: 'GR-9001',
      campus_id: CAMPUS_A,
    });
    // A student of another class is not found here.
    expect(res.body.data.not_found).toEqual([`GR-${STUDENT.A_APR}`, 'nope']);
  });

  it('only finds students in scope', async () => {
    const res = await clerk
      .post('/subject-trees/student-subjects/resolve-gr')
      .send({ class_id: CLASS_AUG, gr_numbers: ['GR-9001', 'GR-9101'] })
      .expect(201);
    expect(res.body.data.students.map((s: { cc: number }) => s.cc)).toEqual([
      STUDENT.A1,
    ]);
    expect(res.body.data.not_found).toEqual(['GR-9101']);
  });
});
