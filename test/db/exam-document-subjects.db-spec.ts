/**
 * TAFSD-673: an A Level student's statement of entry lists only the papers of
 * their own subjects, end to end through the real guards into a real Postgres.
 *
 * Covered: an A Level schedule can't be saved with a paper that has no syllabus
 * code, or two; an issue run gives a student with subjects a document listing
 * only their subjects' papers (the pages handed to the PDF) and skips a student
 * with no subjects, and one whose subjects have no paper here, with the reason;
 * the roster shows each A Level student's subjects and what stops them; an
 * override can't hand a student without subjects the whole schedule; a class that
 * isn't A Level still gets every paper.
 */
import { DEFAULT_APP_TEXTS } from '../../src/modules/exam-documents/exam-app-texts';
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import * as examPage from '../../src/modules/exam-documents/exam-document-page';
import { bootApp, client, tokenFor } from './helpers/app';
import {
  CAMPUS_A,
  CLASS_APR,
  CLASS_AUG,
  SECTION,
  STUDENT,
  USERS,
  YEAR,
  seedSchool,
} from './helpers/fixtures';

const ECON_PHYS = 9601; // A Level, Economics and Physics
const NO_SUBJECTS = 9602; // A Level, nothing recorded
const CS_ONLY = 9603; // A Level, Computer Science, which has no paper on the schedule

let app: INestApplication;
let prisma: PrismaService;
let admin: ReturnType<typeof client>;
let scheduleId: number;

const binary = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

/** The papers on each page the last PDF was built from, by C.C. */
const pagePapers = jest.spyOn(examPage, 'buildExamDocPage');
function papersByStudent(): Map<number, string[]> {
  return new Map(
    pagePapers.mock.calls.map(([input]) => [
      input.student.cc,
      input.schedule.papers
        .filter((p) => p.class_id === input.classId)
        .map((p) => p.subject),
    ]),
  );
}

const paper = (
  class_id: number,
  day: string,
  subject: string,
  code: string | null,
) => ({
  class_id,
  paper_date: new Date(`2026-12-${day}T00:00:00Z`),
  time_text: '8:00 – 11:30',
  subject,
  code,
});

beforeAll(async () => {
  let jwt: JwtService;
  ({ app, prisma, jwt } = await bootApp());
  await seedSchool(prisma);
  admin = client(app, tokenFor(jwt, USERS.admin));

  // The April class plays AS.
  await prisma.classes.update({
    where: { id: CLASS_APR },
    data: { academic_system: 'A-Level' },
  });
  for (const class_id of [CLASS_AUG, CLASS_APR]) {
    await prisma.campus_classes.upsert({
      where: { campus_id_class_id: { campus_id: CAMPUS_A, class_id } },
      create: { campus_id: CAMPUS_A, class_id },
      update: { is_active: true },
    });
  }
  for (const [cc, name] of [
    [ECON_PHYS, 'Econ Phys'],
    [NO_SUBJECTS, 'No Subjects'],
    [CS_ONLY, 'Cs Only'],
  ] as const) {
    await prisma.students.create({
      data: {
        cc,
        full_name: `Test ${name}`,
        status: 'ENROLLED',
        campus_id: CAMPUS_A,
        class_id: CLASS_APR,
        section_id: SECTION,
        gr_number: `A-${cc}`,
      },
    });
  }

  // Subjects reach students through the timetable's teaching groups. seedSchool leaves these tables alone.
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "student_subject_enrollments", "teaching_groups", "subjects", "employee_profiles" RESTART IDENTITY CASCADE',
  );
  const teacher = await prisma.employee_profiles.create({
    data: {
      employee_code: 'T673',
      full_name: 'Teacher 673',
      campus_id: CAMPUS_A,
      monthly_pay: new Prisma.Decimal(1),
      join_date: new Date('2024-01-01'),
    },
  });
  const subject = async (code: string, name: string) =>
    prisma.subjects.create({
      data: { code, name, academic_system: 'A-Level' },
    });
  const group = async (subjectId: number) =>
    prisma.teaching_groups.create({
      data: {
        campus_id: CAMPUS_A,
        class_id: CLASS_APR,
        subject_id: subjectId,
        employee_id: teacher.id,
        academic_year: YEAR,
      },
    });
  const econ = await group((await subject('9708', 'ECONOMICS')).id);
  const phys = await group((await subject('9702', 'PHYSICS')).id);
  const cs = await group((await subject('9618', 'COMPUTER SCIENCE')).id);
  await prisma.student_subject_enrollments.createMany({
    data: [
      {
        student_id: ECON_PHYS,
        teaching_group_id: econ.id,
        academic_year: YEAR,
      },
      {
        student_id: ECON_PHYS,
        teaching_group_id: phys.id,
        academic_year: YEAR,
      },
      { student_id: CS_ONLY, teaching_group_id: cs.id, academic_year: YEAR },
      // Another year's subject never counts.
      {
        student_id: NO_SUBJECTS,
        teaching_group_id: econ.id,
        academic_year: '2025-2026',
      },
    ],
  });

  const schedule = await prisma.exam_schedules.create({
    data: {
      exam_schedule_campuses: { create: [{ campus_id: CAMPUS_A }] },
      academic_year: YEAR,
      title: 'PRE - MOCK ASSESSMENTS',
      fee_date: new Date('2026-12-01'),
      status: 'PUBLISHED',
      exam_schedule_classes: {
        create: [{ class_id: CLASS_APR }, { class_id: CLASS_AUG }],
      },
      exam_schedule_papers: {
        create: [
          paper(CLASS_APR, '07', 'BIOLOGY PRACTICAL', '9700 / 33'),
          paper(CLASS_APR, '14', 'ECONOMICS MCQ', '9708 / 12'),
          paper(CLASS_APR, '15', 'PHYSICS THEORY', '9702 / 22'),
          paper(CLASS_APR, '16', 'ECONOMICS THEORY', '9708 / 22'),
          paper(CLASS_AUG, '14', 'ENGLISH LANGUAGE', null),
          paper(CLASS_AUG, '15', 'MATHEMATICS', null),
        ],
      },
    },
  });
  scheduleId = schedule.id;
});

afterAll(async () => {
  await app?.close();
});

beforeEach(async () => {
  pagePapers.mockClear();
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "exam_document_runs", "exam_documents", "audit_logs" RESTART IDENTITY CASCADE',
  );
});

const issue = (student_ids: number[]) =>
  admin
    .post(`/exam-documents/schedules/${scheduleId}/documents`)
    .send({ student_ids })
    .buffer(true)
    .parse(binary);

describe('saving an A Level schedule', () => {
  const body = (papers: object[]) => ({
    ...DEFAULT_APP_TEXTS,
    campus_ids: [CAMPUS_A],
    academic_year: YEAR,
    title: 'PRE - MOCK ASSESSMENTS',
    fee_date: '2026-12-01',
    class_ids: [CLASS_APR],
    notes: [],
    papers,
  });
  const p = (code: string | null, subject = 'ECONOMICS MCQ') => ({
    class_id: CLASS_APR,
    paper_date: '2026-12-14',
    time_text: '8:00',
    subject,
    code,
  });

  it('refuses a paper with no syllabus code, or with two', async () => {
    const none = await admin
      .post('/exam-documents/schedules')
      .send(body([p(null)]));
    expect(none.status).toBe(400);
    expect(none.body.message).toMatch(
      /Give .*ECONOMICS MCQ on 2026-12-14 its syllabus \/ component code/,
    );

    const two = await admin
      .post('/exam-documents/schedules')
      .send(body([p('9700 / 34 / 9701 / 34', 'BIOLOGY / CHEMISTRY')]));
    expect(two.status).toBe(400);
    expect(two.body.message).toMatch(/names 2 syllabus codes/);
  });

  it('saves when every paper names its syllabus', async () => {
    const ok = await admin
      .post('/exam-documents/schedules')
      .send(body([p('9708 / 12')]));
    expect(ok.status).toBe(201);
  });
});

describe('issuing to A Level students', () => {
  it("lists only the student's own subjects' papers", async () => {
    const res = await issue([ECON_PHYS]);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['x-issued-count']).toBe('1');

    expect(papersByStudent().get(ECON_PHYS)).toEqual([
      'ECONOMICS MCQ',
      'PHYSICS THEORY',
      'ECONOMICS THEORY',
    ]);

    // A reprint lists the same papers.
    pagePapers.mockClear();
    expect((await issue([ECON_PHYS])).headers['x-reprinted-count']).toBe('1');
    expect(papersByStudent().get(ECON_PHYS)).toEqual([
      'ECONOMICS MCQ',
      'PHYSICS THEORY',
      'ECONOMICS THEORY',
    ]);
  });

  it('skips a student with no subjects, or none on the schedule, with the reason', async () => {
    const res = await admin
      .post(`/exam-documents/schedules/${scheduleId}/documents`)
      .send({ student_ids: [NO_SUBJECTS, CS_ONLY] });
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body.data).toMatchObject({ issued: 0, skipped: 2 });
    expect(await prisma.exam_documents.count()).toBe(0);

    const report = await admin.get(
      `/exam-documents/schedules/${scheduleId}/runs/${res.body.data.run_id}`,
    );
    const byCc = new Map<number, any>(
      report.body.data.students.map((s: any) => [s.cc, s]),
    );
    expect(byCc.get(NO_SUBJECTS)).toMatchObject({
      outcome: 'SKIPPED',
      reason_code: 'NO_SUBJECTS',
    });
    expect(byCc.get(CS_ONLY)).toMatchObject({
      outcome: 'SKIPPED',
      reason_code: 'NO_SUBJECT_PAPERS',
      reason: 'None of their subjects (9618) has a paper on this schedule',
    });
  });

  it('shows each A Level student their subjects on the roster, and what stops them', async () => {
    const res = await admin
      .get(`/exam-documents/schedules/${scheduleId}/students`)
      .query({ class_ids: [CLASS_APR, CLASS_AUG] });
    expect(res.status).toBe(200);
    const byCc = new Map<number, any>(
      res.body.data.rows.map((r: any) => [r.cc, r]),
    );
    expect(byCc.get(ECON_PHYS)).toMatchObject({
      subjects: [
        { code: '9702', name: 'PHYSICS' },
        { code: '9708', name: 'ECONOMICS' },
      ],
      subject_issue: null,
    });
    expect(byCc.get(NO_SUBJECTS)).toMatchObject({
      subjects: [],
      subject_issue: { code: 'NO_SUBJECTS' },
    });
    expect(byCc.get(CS_ONLY).subject_issue.code).toBe('NO_SUBJECT_PAPERS');
    expect(byCc.get(STUDENT.A2)).toMatchObject({
      subjects: null,
      subject_issue: null,
    });
  });

  it("won't override a student without subjects into the whole schedule", async () => {
    await prisma.student_fees.create({
      data: {
        student_id: NO_SUBJECTS,
        fee_type_id: 1,
        academic_year: YEAR,
        target_month: 11,
        amount: 1000,
        fee_date: new Date('2026-11-01'),
        status: 'ISSUED',
      },
    });
    const res = await admin
      .post(`/exam-documents/schedules/${scheduleId}/documents/override`)
      .send({ student_id: NO_SUBJECTS, reason: 'Paying on Monday' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/No subjects recorded/);
    await prisma.student_fees.deleteMany({
      where: { student_id: NO_SUBJECTS },
    });
  });

  it('gives a class that is not A Level every one of its papers', async () => {
    const res = await issue([STUDENT.A2]);
    expect(res.headers['x-issued-count']).toBe('1');
    expect(papersByStudent().get(STUDENT.A2)).toEqual([
      'ENGLISH LANGUAGE',
      'MATHEMATICS',
    ]);
  });
});
