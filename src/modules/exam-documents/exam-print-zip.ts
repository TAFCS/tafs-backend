import archiver from 'archiver';
import { PassThrough } from 'stream';
import type { RunStudent } from './exam-document-runs';

/**
 * TAFSD-650: what a past issue run put in its PDF: the students it issued or reprinted.
 * Skipped students got no document from it.
 */
export function runDocumentCcs(students: unknown): number[] {
    if (!Array.isArray(students)) return [];
    return [
        ...new Set(
            (students as Partial<RunStudent>[])
                .filter((s) => (s?.outcome === 'ISSUED' || s?.outcome === 'REPRINTED') && Number.isInteger(s.cc))
                .map((s) => s.cc as number),
        ),
    ];
}

const DOC_FILE_LABEL: Record<string, string> = { ADMIT_CARD: 'Admit card', STATEMENT_OF_ENTRY: 'Statement of entry' };

/**
 * TAFSD-650: one student's file in the zip, named by G.R. (C.C. when there is none), then name:
 * "GR 1234 - Ali Khan - Admit card.pdf". A second file for the same name gets " (2)".
 */
export function zipEntryName(
    d: { gr_number: string | null; cc: number; name: string; doc_type: string },
    used: Set<string>,
): string {
    const clean = (s: string) =>
        s
            .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    const id = d.gr_number?.trim() ? `GR ${clean(d.gr_number)}` : `CC ${d.cc}`;
    const base = [id, clean(d.name).slice(0, 80), DOC_FILE_LABEL[d.doc_type] ?? clean(d.doc_type)].filter(Boolean).join(' - ');
    let name = `${base}.pdf`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n}).pdf`;
    used.add(name.toLowerCase());
    return name;
}

/** The files as one zip, in the order given. PDFs are already compressed, so they are stored. */
export async function zipFiles(files: { name: string; buffer: Buffer }[]): Promise<Buffer> {
    const archive = archiver('zip', { store: true });
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<void>((resolve, reject) => {
        out.on('end', () => resolve());
        out.on('error', reject);
        archive.on('error', reject);
    });
    archive.pipe(out);
    for (const f of files) archive.append(f.buffer, { name: f.name });
    await archive.finalize();
    await done;
    return Buffer.concat(chunks);
}
