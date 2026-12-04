/**
 * TAFSD-650: on the Issued documents page, filter to the documents one past issue run
 * issued or reprinted, and print them as a zip of one PDF per student, named by G.R.
 *
 * Covered: three runs (A1 issued, A2 issued, A1 reprinted) each filter to their own
 * students; the filter options list the runs that produced documents; a run whose every
 * student was skipped matches nothing; a FILTERS job on a run with output ZIP saves a zip
 * holding one PDF per student, named "GR … - name - Statement of entry.pdf", served as a zip, and
 * counts each as printed; a campus-scoped viewer filtering a run sees only their students.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import { PDFDocument } from 'pdf-lib';
import { StorageService } from '../../src/common/storage/storage.service';
import { ExamDocumentsService } from '../../src/modules/exam-documents/exam-documents.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { CAMPUS_A, CAMPUS_B, CLASS_AUG, FEE, STUDENT, USERS, YEAR, seedSchool } from './helpers/fixtures';

const TILE = 'student.exam_documents';

let app: INestApplication;
let prisma: PrismaService;
let as: Record<'admin' | 'clerk', ReturnType<typeof client>>;
let scheduleId: number;
const saved = new Map<string, Buffer>();

const binary = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
};

/** The file names in a zip, read from its central directory. */
function zipNames(buf: Buffer): string[] {
    const names: string[] = [];
    for (let i = 0; i + 46 <= buf.length; i++) {
        if (buf.readUInt32LE(i) !== 0x02014b50) continue;
        const len = buf.readUInt16LE(i + 28);
        names.push(buf.subarray(i + 46, i + 46 + len).toString('utf8'));
    }
    return names;
}

beforeAll(async () => {
    let jwt: JwtService;
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);

    const storage = app.get(StorageService);
    jest.spyOn(storage, 'uploadPrivate').mockImplementation(async (key: string, buffer: Buffer) => {
        saved.set(key, buffer);
        return key as any;
    });
    jest.spyOn(storage, 'getFile').mockImplementation(async (key: string) => ({ buffer: saved.get(key)! }) as any);

    // The DB suite stubs @react-pdf (empty buffers). Hand the print job real one-page PDFs,
    // so the merge can load them; which documents were drawn still comes from the real code.
    const docs = app.get(ExamDocumentsService);
    const real = docs.renderForPrint.bind(docs);
    jest.spyOn(docs, 'renderForPrint').mockImplementation(async (ids: number[], by: string) => {
        const out = await real(ids, by);
        const buffers = await Promise.all(
            out.buffers.map(async () => {
                const pdf = await PDFDocument.create();
                pdf.addPage();
                return Buffer.from(await pdf.save());
            }),
        );
        return { ...out, buffers };
    });

    const schedule = await prisma.exam_schedules.create({
        data: {
            exam_schedule_campuses: { create: [{ campus_id: CAMPUS_A }, { campus_id: CAMPUS_B }] },
            academic_year: YEAR,
            title: 'FIRST SEMESTER ASSESSMENTS',
            fee_date: new Date('2026-12-01'),
            status: 'PUBLISHED',
            exam_schedule_classes: { create: [{ class_id: CLASS_AUG }] },
            exam_schedule_papers: {
                create: [{ class_id: CLASS_AUG, paper_date: new Date('2026-12-11'), time_text: '8:00 – 11:30', subject: 'MATHEMATICS' }],
            },
        },
    });
    scheduleId = schedule.id;

    await prisma.user_tile_grants.create({ data: { user_id: USERS.clerk.id, tile_id: TILE, allow: true, granted_by: USERS.admin.id } });
    as = { admin: client(app, tokenFor(jwt, USERS.admin)), clerk: client(app, tokenFor(jwt, USERS.clerk)) };
});

afterAll(async () => {
    await app?.close();
});

const issue = async (ids: number[]) => {
    const res = await as.admin.post(`/exam-documents/schedules/${scheduleId}/documents`).send({ student_ids: ids }).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    return Number(res.headers['x-run-id']);
};

const listCcs = async (who: 'admin' | 'clerk', query: string) => {
    const res = await as[who].get(`/exam-documents/documents?${query}`);
    expect(res.status).toBe(200);
    return (res.body.data.rows as any[]).map((r) => r.cc).sort();
};

async function waitForJob(id: number) {
    for (let i = 0; i < 100; i++) {
        const res = await as.admin.get(`/exam-documents/print-jobs/${id}`);
        if (res.body.data.status !== 'RUNNING') return res.body.data;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('print job did not finish');
}

describe('filtering by a past issue run, and the zip', () => {
    let run1: number;
    let run2: number;
    let run3: number;

    beforeAll(async () => {
        run1 = await issue([STUDENT.A1]);
        run2 = await issue([STUDENT.A2, STUDENT.B1]);
        run3 = await issue([STUDENT.A1]); // a reprint
    });

    it("narrows the list to each run's own students", async () => {
        expect(await listCcs('admin', `run_ids=${run1}`)).toEqual([STUDENT.A1]);
        expect(await listCcs('admin', `run_ids=${run2}`)).toEqual([STUDENT.A2, STUDENT.B1]);
        expect(await listCcs('admin', `run_ids=${run3}`)).toEqual([STUDENT.A1]);
        expect(await listCcs('admin', `run_ids=${run1},${run2}`)).toEqual([STUDENT.A1, STUDENT.A2, STUDENT.B1]);
        expect(await listCcs('admin', '')).toEqual([STUDENT.A1, STUDENT.A2, STUDENT.B1]);
    });

    it('lists the runs that produced documents as filter options, newest first', async () => {
        const res = await as.admin.get('/exam-documents/documents/filter-options');
        expect(res.status).toBe(200);
        const runs = res.body.data.runs as { id: number; schedule_id: number; label: string }[];
        expect(runs.map((r) => r.id)).toEqual([run3, run2, run1]);
        expect(runs[1].schedule_id).toBe(scheduleId);
        expect(runs[1].label).toMatch(new RegExp(`^Run #${run2} · FIRST SEMESTER ASSESSMENTS · .+ · 2 documents$`));
    });

    it('matches nothing for a run where everyone was skipped', async () => {
        await prisma.student_fees.create({
            data: { student_id: STUDENT.A_APR, fee_type_id: FEE.MTF, academic_year: YEAR, target_month: 11, amount: 18995, fee_date: new Date('2026-11-01'), status: 'ISSUED' },
        });
        const res = await as.admin.post(`/exam-documents/schedules/${scheduleId}/documents`).send({ student_ids: [STUDENT.A_APR] });
        const skippedRun = Number(res.headers['x-run-id']);
        expect(await listCcs('admin', `run_ids=${skippedRun}`)).toEqual([]);
    });

    it("shows a campus-scoped viewer only their own students from a run", async () => {
        expect(await listCcs('clerk', `run_ids=${run2}`)).toEqual([STUDENT.A2]);
    });

    it('prints a run as a zip of one PDF per student, named by G.R.', async () => {
        const before = await prisma.exam_documents.findMany({ where: { schedule_id: scheduleId }, select: { student_id: true, print_count: true } });
        const count = new Map(before.map((d) => [d.student_id, d.print_count]));

        const start = await as.admin.post('/exam-documents/print-jobs').send({ mode: 'FILTERS', filters: { run_ids: [run2] }, skip_printed: false, output: 'ZIP' });
        expect(start.status).toBe(201);
        expect(start.body.data.output).toBe('ZIP');
        expect(start.body.data.label).toContain(`issue run #${run2} · FIRST SEMESTER ASSESSMENTS`);
        expect(start.body.data.label).toContain('(zip, one PDF each)');

        const job = await waitForJob(start.body.data.id);
        expect(job).toMatchObject({ status: 'DONE', printed: 2, skipped: 0, failed: 0, output: 'ZIP', has_pdf: true });

        const file = await as.admin.get(`/exam-documents/print-jobs/${job.id}/pdf`).buffer(true).parse(binary);
        expect(file.status).toBe(200);
        expect(file.headers['content-type']).toContain('application/zip');
        expect(file.headers['content-disposition']).toContain(`exam-documents-print-job-${job.id}.zip`);
        expect(zipNames(file.body).sort()).toEqual([
            `GR GR-${STUDENT.A2} - Test Student Two - Statement of entry.pdf`,
            `GR GR-${STUDENT.B1} - Test Student Campus B - Statement of entry.pdf`,
        ]);
        // Each entry is a PDF on its own.
        expect(file.body.includes(Buffer.from('%PDF-'))).toBe(true);

        const after = await prisma.exam_documents.findMany({ where: { schedule_id: scheduleId }, select: { student_id: true, print_count: true } });
        for (const d of after) {
            const was = count.get(d.student_id)!;
            expect(d.print_count).toBe(d.student_id === STUDENT.A1 ? was : was + 1);
        }
    });

    it('still merges into one PDF by default', async () => {
        const start = await as.admin.post('/exam-documents/print-jobs').send({ mode: 'FILTERS', filters: { run_ids: [run1] }, skip_printed: false });
        expect(start.body.data.output).toBe('PDF');
        const job = await waitForJob(start.body.data.id);
        expect(job).toMatchObject({ status: 'DONE', printed: 1 });
        const file = await as.admin.get(`/exam-documents/print-jobs/${job.id}/pdf`).buffer(true).parse(binary);
        expect(file.headers['content-type']).toContain('application/pdf');
        expect(file.body.subarray(0, 5).toString()).toBe('%PDF-');
    });
});
