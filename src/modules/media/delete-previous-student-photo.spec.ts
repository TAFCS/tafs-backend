import { BadRequestException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { MediaService } from './media.service';

/** TAFSD-737: a previous photo can be deleted from the progression, for real. */

const CDN = 'https://cdn.test';
const url = (name: string) => `${CDN}/media/students/10/${name}.jpg`;

interface Row {
  id: number;
  student_id: number;
  url: string;
  uploaded_at: Date;
}

function setup(opts: {
  rows: Row[];
  current?: string | null;
  blueBg?: string | null;
  sharedCounts?: { history?: number; students?: number; guardians?: number; admissions?: number };
  storageFails?: boolean;
}) {
  const rows = [...opts.rows];
  const shared = opts.sharedCounts ?? {};
  const deleted: number[] = [];

  const history = {
    findFirst: jest.fn(async ({ where, orderBy }: any) => {
      if (where.id != null) return rows.find((r) => r.id === where.id && r.student_id === where.student_id) ?? null;
      if (orderBy) {
        const mine = rows.filter((r) => r.student_id === where.student_id);
        mine.sort((a, b) => b.uploaded_at.getTime() - a.uploaded_at.getTime() || b.id - a.id);
        return mine[0] ? { id: mine[0].id } : null;
      }
      return null;
    }),
    count: jest.fn(async () => shared.history ?? 0),
  };
  const tx = {
    student_photo_history: {
      delete: jest.fn(async ({ where }: any) => {
        deleted.push(where.id);
      }),
    },
  };
  const prisma: any = {
    student_photo_history: history,
    students: {
      findUnique: jest.fn(async () => ({
        full_name: 'Student 10',
        photograph_url: opts.current ?? null,
        photo_blue_bg_url: opts.blueBg ?? null,
      })),
      count: jest.fn(async () => shared.students ?? 0),
    },
    guardians: { count: jest.fn(async () => shared.guardians ?? 0) },
    unconfirmed_admissions: { count: jest.fn(async () => shared.admissions ?? 0) },
    // An interactive transaction: if the callback throws, the row delete is
    // rolled back, which here means it is dropped from `deleted`.
    $transaction: jest.fn(async (fn: any) => {
      const before = deleted.length;
      try {
        return await fn(tx);
      } catch (err) {
        deleted.splice(before);
        throw err;
      }
    }),
  };
  const storage: any = {
    keyForPublicUrl: jest.fn((u: string) => (u.startsWith(`${CDN}/`) ? u.slice(CDN.length + 1) : null)),
    deleteByKey: jest.fn(async () => {
      if (opts.storageFails) throw new Error('storage down');
    }),
  };
  const auditLogs: any = { log: jest.fn() };
  return { service: new MediaService(prisma, storage, auditLogs), storage, auditLogs, deleted };
}

const first = { id: 1, student_id: 10, url: url('first'), uploaded_at: new Date('2025-08-01') };
const second = { id: 2, student_id: 10, url: url('second'), uploaded_at: new Date('2026-01-01') };
const latest = { id: 3, student_id: 10, url: url('latest'), uploaded_at: new Date('2026-11-06') };

describe('MediaService.deletePreviousStudentPhoto', () => {
  it('deletes the history row and the stored file, and audits it', async () => {
    const { service, storage, auditLogs, deleted } = setup({ rows: [first, second, latest], current: latest.url });

    const res = await service.deletePreviousStudentPhoto(10, 2, 'admin');

    expect(res).toEqual({ id: 2, file_deleted: true, file_kept_in_use: false });
    expect(deleted).toEqual([2]);
    expect(storage.deleteByKey).toHaveBeenCalledWith('media/students/10/second.jpg');
    expect(auditLogs.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'DELETED', field: 'photo_history', old_value: second.url, changed_by: 'admin', student_id: 10 }),
    );
  });

  it('refuses the photo on the student record', async () => {
    // The record points at an older row: still current, still refused.
    const { service, storage, deleted } = setup({ rows: [first, second, latest], current: second.url });
    await expect(service.deletePreviousStudentPhoto(10, 2, 'admin')).rejects.toBeInstanceOf(BadRequestException);
    expect(deleted).toEqual([]);
    expect(storage.deleteByKey).not.toHaveBeenCalled();
  });

  it('refuses the newest row, which the progression shows as current', async () => {
    const { service, deleted } = setup({ rows: [first, second, latest], current: null });
    await expect(service.deletePreviousStudentPhoto(10, 3, 'admin')).rejects.toBeInstanceOf(BadRequestException);
    expect(deleted).toEqual([]);
  });

  it('refuses the blue-background photo', async () => {
    const { service } = setup({ rows: [first, second, latest], current: latest.url, blueBg: first.url });
    await expect(service.deletePreviousStudentPhoto(10, 1, 'admin')).rejects.toBeInstanceOf(BadRequestException);
  });

  it("404s a row that isn't this student's", async () => {
    const other = { ...first, id: 9, student_id: 11 };
    const { service } = setup({ rows: [other, latest], current: latest.url });
    await expect(service.deletePreviousStudentPhoto(10, 9, 'admin')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps the file when another record still uses it, but still deletes the row', async () => {
    for (const sharedCounts of [{ history: 1 }, { students: 1 }, { guardians: 1 }, { admissions: 1 }]) {
      const { service, storage, deleted } = setup({ rows: [first, latest], current: latest.url, sharedCounts });
      const res = await service.deletePreviousStudentPhoto(10, 1, 'admin');
      expect(res).toEqual({ id: 1, file_deleted: false, file_kept_in_use: true });
      expect(deleted).toEqual([1]);
      expect(storage.deleteByKey).not.toHaveBeenCalled();
    }
  });

  it('changes nothing when storage refuses the delete', async () => {
    const { service, deleted, auditLogs } = setup({ rows: [first, latest], current: latest.url, storageFails: true });
    await expect(service.deletePreviousStudentPhoto(10, 1, 'admin')).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(deleted).toEqual([]);
    expect(auditLogs.log).not.toHaveBeenCalled();
  });

  it("removes only the row when the file isn't in school storage", async () => {
    const outside = { ...first, url: 'https://elsewhere.example/photo.jpg' };
    const { service, storage, deleted } = setup({ rows: [outside, latest], current: latest.url });
    const res = await service.deletePreviousStudentPhoto(10, 1, 'admin');
    expect(res).toEqual({ id: 1, file_deleted: false, file_kept_in_use: false });
    expect(deleted).toEqual([1]);
    expect(storage.deleteByKey).not.toHaveBeenCalled();
  });
});
