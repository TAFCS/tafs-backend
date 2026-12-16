import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ClassCheckInScheduleService } from './class-check-in-schedule.service';

const time = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);

const EXISTING = {
  id: 1,
  campus_id: 7,
  class_id: 6,
  expected_check_in: time('08:00'),
  end_time: time('14:00'),
  intermediate_time: time('11:30'),
  effective_from: new Date('2026-09-01T00:00:00.000Z'),
  classes: { id: 6, description: 'Class VI', class_code: 'VI' },
};

const makeService = (overrides: {
  duplicate?: unknown;
  existing?: typeof EXISTING;
  /** Make ScopeService.assertCampus reject, as it does for an out-of-scope user. */
  outOfScope?: boolean;
} = {}) => {
  const prisma = {
    class_check_in_schedules: {
      findFirst: jest.fn().mockResolvedValue(overrides.duplicate ?? null),
      findUnique: jest.fn().mockResolvedValue(overrides.existing ?? EXISTING),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(({ data }: any) => ({ ...EXISTING, ...data })),
      update: jest.fn().mockImplementation(({ data }: any) => ({ ...(overrides.existing ?? EXISTING), ...data })),
      delete: jest.fn(),
    },
    class_timing_notifications: { findMany: jest.fn().mockResolvedValue([]) },
    // No mapping: every campus is taken to offer every class.
    campus_classes: { findMany: jest.fn().mockResolvedValue([]) },
    class_check_in_schedule_days: { deleteMany: jest.fn(), create: jest.fn() },
    $transaction: jest.fn().mockResolvedValue([]),
  };

  const auditLogs = { log: jest.fn().mockResolvedValue(undefined) };
  const timingNotifications = {
    notifyPairing: jest.fn().mockResolvedValue({
      students_matched: 3,
      families_notified: 2,
      skipped_no_family: 1,
      failed: 0,
      failures: [],
      notification_id: 99,
    }),
    buildMessage: jest.fn(),
  };

  const scope = {
    assertCampus: jest.fn(() => {
      if (overrides.outOfScope) throw new ForbiddenException('out of scope');
    }),
    assertClass: jest.fn(),
    campusIdsFor: jest.fn((_user: unknown, requested: number[]) => (requested.length ? requested : undefined)),
    classIdsFor: jest.fn(() => undefined),
  };

  const service = new ClassCheckInScheduleService(
    prisma as never,
    auditLogs as never,
    scope as never,
    timingNotifications as never,
  );
  return { service, prisma, auditLogs, scope, timingNotifications };
};

/** A staff token with no legacy campus pin, so only ScopeService decides. */
const USER = { sub: 'u1', campusId: null } as never;

const baseCreate = {
  class_id: 6,
  campus_id: 7,
  expected_check_in: '08:00',
  end_time: '14:00',
  intermediate_time: '11:30',
  effective_from: '2026-09-01',
};

describe('ClassCheckInScheduleService', () => {
  describe('time ordering', () => {
    it('accepts start < intermediate < end', async () => {
      const { service, prisma } = makeService();
      await service.create(baseCreate);
      expect(prisma.class_check_in_schedules.create).toHaveBeenCalled();
    });

    it('rejects an end time before the start', async () => {
      const { service } = makeService();
      await expect(
        service.create({ ...baseCreate, end_time: '07:00' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an intermediate time before the start — every punch would be a check-out', async () => {
      const { service } = makeService();
      await expect(
        service.create({ ...baseCreate, intermediate_time: '07:30' }),
      ).rejects.toThrow(/after the start time/);
    });

    it('rejects an intermediate time after the end — no punch would ever be a check-out', async () => {
      const { service } = makeService();
      await expect(
        service.create({ ...baseCreate, intermediate_time: '15:00' }),
      ).rejects.toThrow(/before the end time/);
    });

    it('allows omitting both the end and the intermediate time', async () => {
      const { service, prisma } = makeService();
      await service.create({ ...baseCreate, end_time: null, intermediate_time: null });
      expect(prisma.class_check_in_schedules.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ end_time: null, intermediate_time: null }),
        }),
      );
    });

    it('validates the row as it will be, not just the fields being edited', async () => {
      // Moving only the start past the stored 11:30 cut-off must be rejected.
      const { service } = makeService();
      await expect(service.update(1, { expected_check_in: '12:00' })).rejects.toThrow(
        /after the start time/,
      );
    });
  });

  describe('duplicate detection is scoped to campus + class + date', () => {
    it('includes the campus in the lookup', async () => {
      const { service, prisma } = makeService();
      await service.create(baseCreate);
      expect(prisma.class_check_in_schedules.findFirst).toHaveBeenCalledWith({
        where: { campus_id: 7, class_id: 6, effective_from: new Date('2026-09-01T00:00:00.000Z') },
      });
    });

    it('rejects a second schedule for the same pairing and date', async () => {
      const { service } = makeService({ duplicate: { id: 42 } });
      await expect(service.create(baseCreate)).rejects.toThrow(/already exists/);
    });
  });

  describe('campus scope (merged from the sub-permissions work)', () => {
    it('lets an internal caller through when no user is passed', async () => {
      const { service, scope } = makeService({ outOfScope: true });
      await expect(service.create(baseCreate)).resolves.toBeDefined();
      expect(scope.assertCampus).not.toHaveBeenCalled();
    });

    it('checks campus and class before creating', async () => {
      const { service, scope } = makeService();
      await service.create(baseCreate, undefined, undefined, USER);
      expect(scope.assertCampus).toHaveBeenCalledWith(USER, 7);
      expect(scope.assertClass).toHaveBeenCalledWith(USER, 6);
    });

    it('refuses a create outside the caller\'s scope', async () => {
      const { service, prisma } = makeService({ outOfScope: true });
      await expect(service.create(baseCreate, undefined, undefined, USER)).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.class_check_in_schedules.create).not.toHaveBeenCalled();
    });

    it('scopes the notification preview too — it reveals a family count', async () => {
      const { service } = makeService({ outOfScope: true });
      await expect(
        service.previewNotification(
          {
            campusId: 7,
            classId: 6,
            expectedCheckIn: '08:00',
            endTime: '14:00',
            effectiveFrom: '2026-09-01',
          },
          USER,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('parent notification', () => {
    it('does not notify unless asked', async () => {
      const { service, timingNotifications } = makeService();
      const result = await service.create(baseCreate);
      expect(timingNotifications.notifyPairing).not.toHaveBeenCalled();
      expect(result.notification_report).toBeNull();
      expect(result.notification_warning).toBeNull();
    });

    it('sends start and end only — never the intermediate time', async () => {
      const { service, timingNotifications } = makeService();
      await service.create({ ...baseCreate, notify_parents: true });

      const [args] = timingNotifications.notifyPairing.mock.calls[0];
      expect(args).toMatchObject({
        campusId: 7,
        classId: 6,
        startTime: time('08:00'),
        endTime: time('14:00'),
      });
      expect(JSON.stringify(args)).not.toContain('11:30');
      expect(Object.keys(args)).not.toContain('intermediateTime');
    });

    it('reports coverage back to the caller', async () => {
      const { service } = makeService();
      const result = await service.create({ ...baseCreate, notify_parents: true });
      expect(result.notification_report).toMatchObject({ families_notified: 2, students_matched: 3 });
      expect(result.notification_warning).toContain('2 family(ies) notified for 3 student(s)');
    });

    it('keeps the saved schedule when notifying blows up', async () => {
      const { service, timingNotifications, prisma } = makeService();
      timingNotifications.notifyPairing.mockRejectedValue(new Error('FCM down'));

      const result = await service.create({ ...baseCreate, notify_parents: true });

      // The row is what the punch pipeline reads — it must survive.
      expect(prisma.class_check_in_schedules.create).toHaveBeenCalled();
      expect(result.notification_report).toBeNull();
      expect(result.notification_warning).toContain('FCM down');
    });
  });
});

describe('ClassCheckInScheduleService bulk actions (TAFSD-760)', () => {
  const bulkCreate = {
    campus_id: 7,
    class_ids: [6, 8, 6],
    expected_check_in: '08:00',
    end_time: '14:00',
    intermediate_time: '11:30',
    effective_from: '2026-09-01',
  };

  it('creates one schedule per picked class, once each', async () => {
    const { service, prisma } = makeService();
    const result = await service.bulkCreate(bulkCreate, 'u1', 'admin', USER);

    expect(prisma.class_check_in_schedules.create).toHaveBeenCalledTimes(2);
    expect(prisma.class_check_in_schedules.create.mock.calls.map((c: any[]) => c[0].data.class_id)).toEqual([6, 8]);
    expect(result).toEqual(expect.objectContaining({ total: 2, done: 2, skipped: 0, failed: 0 }));
  });

  it('counts a class that already has a schedule from that date as skipped', async () => {
    const { service, prisma } = makeService();
    prisma.class_check_in_schedules.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 5 });

    const result = await service.bulkCreate(bulkCreate, 'u1', 'admin', USER);

    expect(result.done).toBe(1);
    expect(result.skipped).toBe(1);
  });

  it('refuses the whole save when any picked class is out of scope, writing nothing', async () => {
    const { service, prisma } = makeService({ outOfScope: true });

    await expect(service.bulkCreate(bulkCreate, 'u1', 'admin', USER)).rejects.toThrow(ForbiddenException);
    expect(prisma.class_check_in_schedules.create).not.toHaveBeenCalled();
  });

  it('bulk update changes only the fields sent, on every picked row', async () => {
    const { service, prisma } = makeService();

    const result = await service.bulkUpdate({ ids: [1, 2], end_time: '13:30' }, 'admin', USER);

    expect(prisma.class_check_in_schedules.update).toHaveBeenCalledTimes(2);
    expect(prisma.class_check_in_schedules.update.mock.calls[0][0].data).toEqual({ end_time: time('13:30') });
    expect(result.done).toBe(2);
  });

  it('bulk update with nothing to change is refused', async () => {
    const { service } = makeService();
    await expect(service.bulkUpdate({ ids: [1] }, 'admin', USER)).rejects.toThrow('Nothing to change');
  });

  it('bulk update reports a row whose new times do not fit, and saves the others', async () => {
    const { service, prisma } = makeService();
    // Row 2's own cut-off (13:00) sits after an end of 12:30.
    prisma.class_check_in_schedules.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve(where.id === 2 ? { ...EXISTING, id: 2, intermediate_time: time('13:00') } : { ...EXISTING, intermediate_time: time('11:00') }),
    );

    const result = await service.bulkUpdate({ ids: [1, 2], end_time: '12:30' }, 'admin', USER);

    expect(result.done).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors[0]).toEqual(expect.objectContaining({ id: 2, message: expect.stringContaining('before the end time') }));
  });

  it('bulk delete removes every picked row', async () => {
    const { service, prisma } = makeService();
    const result = await service.bulkRemove([1, 2], 'admin', USER);
    expect(prisma.class_check_in_schedules.delete).toHaveBeenCalledTimes(2);
    expect(result.done).toBe(2);
  });

  it('bulk delete 404s before deleting anything when a row is out of scope', async () => {
    const { service, prisma } = makeService({ outOfScope: true });
    await expect(service.bulkRemove([1, 2], 'admin', USER)).rejects.toThrow('not found');
    expect(prisma.class_check_in_schedules.delete).not.toHaveBeenCalled();
  });

  it('bulk notify announces each row and sums the coverage', async () => {
    const { service, timingNotifications } = makeService();
    const result = await service.bulkNotify([1, 2], 'admin', USER);

    expect(timingNotifications.notifyPairing).toHaveBeenCalledTimes(2);
    expect(result.done).toBe(2);
    expect(result.notification).toEqual({ families_notified: 4, skipped_no_family: 2, failed: 0 });
    expect(result.notification_warning).toContain('2 student(s) with no family link');
  });

  // ─── TAFSD-772: across campuses ───────────────────────────────────────

  it('creates one schedule per campus × class when several campuses are picked', async () => {
    const { service, prisma } = makeService();
    const { campus_id: _ignored, ...rest } = bulkCreate;
    const result = await service.bulkCreate({ ...rest, campus_ids: [7, 9] }, 'u1', 'admin', USER);

    const made = prisma.class_check_in_schedules.create.mock.calls.map((c: any[]) => `${c[0].data.campus_id}:${c[0].data.class_id}`);
    expect(made).toEqual(['7:6', '7:8', '9:6', '9:8']);
    expect(result).toEqual(expect.objectContaining({ total: 4, done: 4 }));
  });

  it('skips a class a campus does not offer, and says so', async () => {
    const { service, prisma } = makeService();
    // Campus 9 offers class 6 only; campus 7 has no mapping, so it takes both.
    prisma.campus_classes.findMany.mockResolvedValue([{ campus_id: 9, class_id: 6, is_active: true }]);
    const result = await service.bulkCreate({ ...bulkCreate, campus_ids: [9] }, 'u1', 'admin', USER);

    const made = prisma.class_check_in_schedules.create.mock.calls.map((c: any[]) => `${c[0].data.campus_id}:${c[0].data.class_id}`);
    expect(made).toEqual(['9:6', '7:6', '7:8']);
    expect(result).toEqual(expect.objectContaining({ total: 4, done: 3, not_offered: 1 }));
  });

  it('refuses a bulk create that names no campus', async () => {
    const { service } = makeService();
    const { campus_id: _ignored, ...rest } = bulkCreate;
    await expect(service.bulkCreate(rest, 'u1', 'admin', USER)).rejects.toThrow('Pick at least one campus');
  });

  it('bulk update replaces weekday overrides on every row when days are sent', async () => {
    const { service, prisma } = makeService();
    const days = [{ day_of_week: 5, expected_check_in: '08:00', end_time: '11:30', intermediate_time: '10:00' }];

    const result = await service.bulkUpdate({ ids: [1, 2], days }, 'admin', USER);

    expect(result.done).toBe(2);
    expect(prisma.class_check_in_schedule_days.deleteMany).toHaveBeenCalledTimes(2);
    expect(prisma.class_check_in_schedule_days.create).toHaveBeenCalledTimes(2);
  });

  it('bulk update with an empty days list clears the overrides', async () => {
    const { service, prisma } = makeService();
    const result = await service.bulkUpdate({ ids: [1], days: [] }, 'admin', USER);
    expect(result.done).toBe(1);
    expect(prisma.class_check_in_schedule_days.deleteMany).toHaveBeenCalledWith({ where: { schedule_id: 1 } });
    expect(prisma.class_check_in_schedule_days.create).not.toHaveBeenCalled();
  });

  it('lists several campuses at once, matching announcements by campus and class', async () => {
    const { service, prisma } = makeService();
    prisma.class_check_in_schedules.findMany.mockResolvedValue([
      { ...EXISTING, id: 1, campus_id: 7, end_time: time('14:00') },
      { ...EXISTING, id: 2, campus_id: 9, end_time: time('14:00') },
    ]);
    prisma.class_timing_notifications.findMany.mockResolvedValue([
      { campus_id: 9, class_id: 6, start_time: time('08:00'), end_time: time('14:00'), created_at: new Date() },
    ]);

    const rows = await service.findAll([7, 9], USER);

    expect(prisma.class_check_in_schedules.findMany.mock.calls[0][0].where).toEqual({ campus_id: { in: [7, 9] } });
    // Campus 9 was told; campus 7 was not, even though it is the same class.
    expect(rows.map((r: any) => r.parents_out_of_date)).toEqual([true, false]);
  });
});
