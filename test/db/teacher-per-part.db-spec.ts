/**
 * TAFSD-787 step 3: a teacher per part.
 *
 * A teaching group can teach one part (paper) of its subject, such as an AS
 * practical (`teaching_groups.paper_node_id`; null = the whole subject). Who
 * teaches a paper: start at the paper and climb towards its subject, stopping
 * at the first level where someone is named; nobody anywhere means the
 * section's "All subjects" teachers. A section teacher can be named on a part
 * that has its own catalogue subject (English Literature), through the employee
 * form and Teacher subjects.
 *
 * Covers the database rule (one group per teacher per part), marks permission
 * through the real resolver, the employee form's choices, Teacher subjects, and
 * the data step that points the AS practical groups at their Paper 3.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { EmployeeStatus, Prisma, StaffRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { pointGroupsAtParts } from '../../scripts/tafsd787-point-groups-at-parts';
import { TeachingResolver } from '../../src/modules/teaching/teaching-resolver';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CLASS_AUG,
  SECTION,
  STUDENT,
  USERS,
  YEAR,
  seedSchool,
} from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;
let resolver: TeachingResolver;
let admin: ReturnType<typeof client>;

const SECTION_B = 21;
const subj: Record<string, number> = {};
const node: Record<string, number> = {};
let runId: number;

const clearOwnTables = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "employee_progression_periods", "employee_profiles", "exam_runs", "subject_trees", "subjects" RESTART IDENTITY CASCADE',
  );

let seq = 0;
/** An employee linked to a login of their own, so marks permission can be asked as them. */
async function teacher(
  name: string,
  links: { section: number; subjects?: string[] }[] = [],
) {
  seq += 1;
  const user = await prisma.users.create({
    data: {
      id: `db-787-${seq}`,
      username: `db787.${seq}`,
      full_name: name,
      role: StaffRole.TEACHER,
      password_hash: 'x',
      is_active: true,
    },
  });
  const e = await prisma.employee_profiles.create({
    data: {
      employee_code: `T787-${seq}`,
      full_name: name,
      campus_id: CAMPUS_A,
      employment_status: EmployeeStatus.ACTIVE,
      monthly_pay: new Prisma.Decimal(1),
      join_date: new Date('2024-01-01'),
      user_id: user.id,
    },
  });
  for (const l of links) {
    await prisma.employee_class_section_assignments.create({
      data: {
        employee_id: e.id,
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: l.section,
        subjects: {
          create: (l.subjects ?? []).map((s) => ({ subject_id: subj[s] })),
        },
      },
    });
  }
  return { id: e.id, userId: user.id };
}

function group(
  employeeId: number,
  subject: string,
  part: string | null = null,
  extra: Partial<Prisma.teaching_groupsUncheckedCreateInput> = {},
) {
  return prisma.teaching_groups.create({
    data: {
      campus_id: CAMPUS_A,
      class_id: CLASS_AUG,
      subject_id: subj[subject],
      employee_id: employeeId,
      academic_year: YEAR,
      paper_node_id: part ? node[part] : null,
      ...extra,
    },
  });
}

/** May this teacher enter marks for these parts in this section? */
async function may(t: { userId: string }, parts: string[], section = SECTION) {
  return resolver.canEnterMarksMany(
    { userId: t.userId },
    parts.map((p) => ({
      runId,
      nodeId: node[p],
      campusId: CAMPUS_A,
      sectionId: section,
    })),
  );
}

async function prismaError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'allowed';
  } catch (e) {
    return e instanceof Prisma.PrismaClientKnownRequestError
      ? e.code
      : String(e);
  }
}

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
    ],
  });

  for (const name of [
    'PHYSICS',
    'MATHEMATICS',
    'ENGLISH',
    'ENGLISH LITERATURE',
    'DROPPED PART',
    'UNTAUGHT PART',
  ]) {
    subj[name] = (await prisma.subjects.create({ data: { name } })).id;
  }

  // The class tree: Physics with three papers (Paper 3 is the practical),
  // Mathematics, and English with Literature (its own catalogue subject) and a
  // Poetry paper under Literature. Two parts with a catalogue subject that the
  // class does not teach: one removed, one not taught.
  const tree = await prisma.subject_trees.create({
    data: { academic_year: YEAR, kind: 'CLASS', class_id: CLASS_AUG },
  });
  let order = 0;
  const add = async (
    key: string,
    data: Partial<Prisma.subject_tree_nodesUncheckedCreateInput>,
  ) => {
    node[key] = (
      await prisma.subject_tree_nodes.create({
        data: { tree_id: tree.id, sort_order: order++, ...data },
      })
    ).id;
  };
  await add('PHYSICS', { subject_id: subj.PHYSICS });
  await add('P1', {
    parent_id: node.PHYSICS,
    paper_name: 'PAPER 1 (MCQ)',
    paper_code: '9702/12',
  });
  await add('P2', {
    parent_id: node.PHYSICS,
    paper_name: 'PAPER 2',
    paper_code: '9702/22',
  });
  await add('P3', {
    parent_id: node.PHYSICS,
    paper_name: 'PAPER 3 (PRACTICAL)',
    paper_code: '9702/33',
  });
  await add('MATHS', { subject_id: subj.MATHEMATICS });
  await add('MATHS P1', {
    parent_id: node.MATHS,
    paper_name: 'PAPER 1',
    paper_code: '9709/12',
  });
  await add('ENGLISH', { subject_id: subj.ENGLISH });
  await add('LIT', {
    parent_id: node.ENGLISH,
    subject_id: subj['ENGLISH LITERATURE'],
  });
  await add('POETRY', { parent_id: node.LIT, paper_name: 'POETRY' });
  await add('DROPPED', {
    parent_id: node.ENGLISH,
    subject_id: subj['DROPPED PART'],
    is_removed: true,
  });
  await add('UNTAUGHT', {
    parent_id: node.ENGLISH,
    subject_id: subj['UNTAUGHT PART'],
    is_taught: false,
  });
  runId = (
    await prisma.exam_runs.create({
      data: { tree_id: tree.id, name: 'Mid-term' },
    })
  ).id;
});

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "employee_progression_periods", "employee_class_section_subjects", "employee_class_section_assignments", "teaching_groups", "employee_profiles" RESTART IDENTITY CASCADE',
  );
  await prisma.users.deleteMany({ where: { id: { startsWith: 'db-787-' } } });
});

afterAll(async () => {
  if (prisma) {
    await clearOwnTables();
    await prisma.users.deleteMany({ where: { id: { startsWith: 'db-787-' } } });
  }
  await app?.close();
});

describe('TAFSD-787: one group per teacher per part', () => {
  it('a teacher can have the whole subject and a part, never the same one twice; a part in use cannot be deleted', async () => {
    const t = await teacher('THEORY');
    const u = await teacher('PRACTICAL');
    await group(t.id, 'PHYSICS');
    expect(await prismaError(group(t.id, 'PHYSICS'))).toBe('P2002');
    expect(await prismaError(group(t.id, 'PHYSICS', 'P3'))).toBe('allowed');
    expect(await prismaError(group(t.id, 'PHYSICS', 'P3'))).toBe('P2002');
    expect(await prismaError(group(u.id, 'PHYSICS', 'P3'))).toBe('allowed');
    expect(await prismaError(group(t.id, 'PHYSICS', 'P2'))).toBe('allowed');
    expect(
      await prismaError(
        prisma.subject_tree_nodes.delete({ where: { id: node.P3 } }),
      ),
    ).toBe('P2003');
  });
});

describe('TAFSD-787: who may enter marks for a part', () => {
  it('practical teacher has Paper 3 in every section; theory teacher has Papers 1 and 2', async () => {
    const all = await teacher('ALL SUBJECTS', [{ section: SECTION }]);
    const theory = await teacher('THEORY');
    const practical = await teacher('PRACTICAL');
    await group(theory.id, 'PHYSICS');
    await group(practical.id, 'PHYSICS', 'P3', { label: 'Physics Practical' });

    expect(await may(practical, ['P3', 'P1', 'P2', 'PHYSICS'])).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(await may(practical, ['P3'], SECTION_B)).toEqual([true]);
    expect(await may(theory, ['P1', 'P2', 'P3', 'PHYSICS'])).toEqual([
      true,
      true,
      false,
      true,
    ]);
    // The section's "All subjects" teacher no longer has Physics: it is named.
    expect(await may(all, ['P1', 'P3', 'MATHS P1'])).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('Paper 3 falls to the theory teacher when its group is switched off or its teacher has left', async () => {
    const theory = await teacher('THEORY');
    const practical = await teacher('PRACTICAL');
    await group(theory.id, 'PHYSICS');
    const p = await group(practical.id, 'PHYSICS', 'P3');

    await prisma.teaching_groups.update({
      where: { id: p.id },
      data: { is_active: false },
    });
    expect(await may(theory, ['P3'])).toEqual([true]);
    expect(await may(practical, ['P3'])).toEqual([false]);

    await prisma.teaching_groups.update({
      where: { id: p.id },
      data: { is_active: true },
    });
    await prisma.employee_profiles.update({
      where: { id: practical.id },
      data: { employment_status: EmployeeStatus.LEFT },
    });
    expect(await may(theory, ['P3'])).toEqual([true]);
  });

  it('nobody named anywhere: the section\'s "All subjects" teacher, in that section only', async () => {
    const all = await teacher('ALL SUBJECTS', [{ section: SECTION }]);
    const left = await teacher('LEFT');
    await group(left.id, 'PHYSICS');
    await prisma.employee_profiles.update({
      where: { id: left.id },
      data: { employment_status: EmployeeStatus.LEFT },
    });
    expect(await may(all, ['P3', 'P1'])).toEqual([true, true]);
    expect(await may(all, ['P3'], SECTION_B)).toEqual([false]);
  });

  it('a section teacher named on Literature has Literature and Poetry in that section; English stays with its own teacher', async () => {
    const lit = await teacher('LIT A', [
      { section: SECTION, subjects: ['ENGLISH LITERATURE'] },
    ]);
    const english = await teacher('ENGLISH A', [
      { section: SECTION, subjects: ['ENGLISH'] },
    ]);
    expect(await may(lit, ['LIT', 'POETRY', 'ENGLISH'])).toEqual([
      true,
      true,
      false,
    ]);
    expect(await may(lit, ['LIT'], SECTION_B)).toEqual([false]);
    expect(await may(english, ['ENGLISH', 'LIT'])).toEqual([true, false]);
  });

  it('teachersFor (the subject level) ignores part groups', async () => {
    const all = await teacher('ALL SUBJECTS', [{ section: SECTION }]);
    const practical = await teacher('PRACTICAL');
    await group(practical.id, 'PHYSICS', 'P3');
    expect(
      await resolver.teachersFor({
        year: YEAR,
        campusId: CAMPUS_A,
        classId: CLASS_AUG,
        sectionId: SECTION,
        subjectId: subj.PHYSICS,
      }),
    ).toEqual([all.id]);
  });
});

type Option = { id: number; name: string; part_of: number | null };
type Matrix = {
  subjects: { subject_id: number; label: string; part_of: number | null }[];
  cells: Record<string, unknown[]>;
  groups: Record<string, unknown[]>;
};
async function matrix(): Promise<Matrix> {
  const res = await admin
    .get(`/teacher-subjects/class-matrix?class_id=${CLASS_AUG}&year=${YEAR}`)
    .expect(200);
  return (res.body as { data: Matrix }).data;
}

describe('TAFSD-787: naming a section teacher on a part', () => {
  it('the employee form offers parts with their own catalogue subject, each after its subject', async () => {
    const res = await admin
      .get('/hr/employees/assignment-subject-options')
      .query({ class_ids: `${CLASS_AUG}`, year: YEAR })
      .expect(200);
    const options = (
      res.body as { data: { classes: { subjects: Option[] }[] } }
    ).data.classes[0].subjects;
    expect(options.map((o) => [o.name, o.part_of])).toEqual([
      ['PHYSICS', null],
      ['MATHEMATICS', null],
      ['ENGLISH', null],
      ['ENGLISH LITERATURE', subj.ENGLISH],
    ]);
  });

  it('Teacher subjects names a teacher on Literature: the matrix shows the part, the resolver agrees', async () => {
    const lit = await teacher('LIT A');
    await admin
      .post('/teacher-subjects/add')
      .send({
        employee_id: lit.id,
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
        subject_id: subj['ENGLISH LITERATURE'],
        year: YEAR,
      })
      .expect(201);
    // A part the class has removed is still refused.
    await admin
      .post('/teacher-subjects/add')
      .send({
        employee_id: lit.id,
        campus_id: CAMPUS_A,
        class_id: CLASS_AUG,
        section_id: SECTION,
        subject_id: subj['DROPPED PART'],
        year: YEAR,
      })
      .expect(400);

    const m = await matrix();
    expect(m.subjects.map((s) => [s.label, s.part_of])).toEqual([
      ['PHYSICS', null],
      ['MATHEMATICS', null],
      ['ENGLISH', null],
      ['ENGLISH LITERATURE', subj.ENGLISH],
    ]);
    expect(
      m.cells[`${CAMPUS_A}:${SECTION}:${subj['ENGLISH LITERATURE']}`],
    ).toEqual([{ employee_id: lit.id, name: 'LIT A', kind: 'specific' }]);
    expect(await may(lit, ['LIT', 'POETRY', 'ENGLISH'])).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("a part group shows in its subject's cell with the part's name", async () => {
    const theory = await teacher('THEORY');
    const practical = await teacher('PRACTICAL');
    const t = await group(theory.id, 'PHYSICS');
    const p = await group(practical.id, 'PHYSICS', 'P3', {
      label: 'Physics Practical',
    });
    for (const g of [t, p])
      for (const cc of [STUDENT.A1, STUDENT.A2])
        await prisma.student_subject_enrollments.create({
          data: {
            student_id: cc,
            teaching_group_id: g.id,
            academic_year: YEAR,
          },
        });

    const m = await matrix();
    expect(m.groups[`${CAMPUS_A}:${SECTION}:${subj.PHYSICS}`]).toEqual([
      {
        group_id: p.id,
        employee_id: practical.id,
        name: 'PRACTICAL',
        label: 'Physics Practical',
        paper_node_id: node.P3,
        part: 'PAPER 3 (PRACTICAL)',
        students: 2,
      },
      {
        group_id: t.id,
        employee_id: theory.id,
        name: 'THEORY',
        label: null,
        paper_node_id: null,
        part: null,
        students: 2,
      },
    ]);
  });
});

describe('TAFSD-787: pointing the AS practical groups at their Paper 3 (data step)', () => {
  it('a dry run writes nothing; applying points the group at the paper with that code; again is a no-op; undo puts it back', async () => {
    const practical = await teacher('PRACTICAL');
    const g = await group(practical.id, 'PHYSICS');
    const targets = [{ groupId: g.id, paperCode: '9702/33' }];
    const stored = async () =>
      (await prisma.teaching_groups.findUniqueOrThrow({ where: { id: g.id } }))
        .paper_node_id;

    const dry = await pointGroupsAtParts(prisma, targets, { apply: false });
    expect(dry.errors).toEqual([]);
    expect(dry.rows).toEqual([
      expect.objectContaining({
        groupId: g.id,
        from: null,
        to: node.P3,
        part: 'PAPER 3 (PRACTICAL)',
        action: 'SET',
      }),
    ]);
    expect(dry.written).toBe(0);
    expect(await stored()).toBeNull();

    const applied = await pointGroupsAtParts(prisma, targets, { apply: true });
    expect(applied.written).toBe(1);
    expect(await stored()).toBe(node.P3);

    const again = await pointGroupsAtParts(prisma, targets, { apply: true });
    expect(again.rows[0].action).toBe('ALREADY');
    expect(again.written).toBe(0);

    const undone = await pointGroupsAtParts(prisma, targets, {
      apply: true,
      undo: true,
    });
    expect(undone.written).toBe(1);
    expect(await stored()).toBeNull();
  });

  it('stops before writing anything when one code matches no paper of that subject', async () => {
    const practical = await teacher('PRACTICAL');
    const maths = await teacher('MATHS');
    const g = await group(practical.id, 'PHYSICS');
    const h = await group(maths.id, 'MATHEMATICS');
    const result = await pointGroupsAtParts(
      prisma,
      [
        { groupId: g.id, paperCode: '9702/33' },
        // A Physics paper code for the Mathematics group.
        { groupId: h.id, paperCode: '9702/22' },
        { groupId: 99999, paperCode: '9702/33' },
      ],
      { apply: true },
    );
    expect(result.errors).toHaveLength(2);
    expect(result.written).toBe(0);
    const rows = await prisma.teaching_groups.findMany({
      where: { paper_node_id: { not: null } },
    });
    expect(rows).toEqual([]);
  });
});
