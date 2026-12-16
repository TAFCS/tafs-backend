import { BadRequestException } from '@nestjs/common';
import { expandHolidayTargets } from './scoped-holiday-targets';
import { CalendarService, MAX_SCOPED_TARGETS } from './calendar.service';

// TAFSD-761: one holiday save for several campuses, classes and sections.

const offered = {
  // Campus 1 runs classes 10 and 11; campus 2 runs class 10 only.
  classes: [
    { campus_id: 1, class_id: 10 },
    { campus_id: 1, class_id: 11 },
    { campus_id: 2, class_id: 10 },
  ],
  // Section 100 = "A", 101 = "B".
  sections: [
    { campus_id: 1, class_id: 10, section_id: 100 },
    { campus_id: 1, class_id: 10, section_id: 101 },
    { campus_id: 1, class_id: 11, section_id: 100 },
    { campus_id: 2, class_id: 10, section_id: 101 },
  ],
};

describe('expandHolidayTargets', () => {
  it('no classes picked: one whole-campus entry per campus', () => {
    expect(expandHolidayTargets({ campus_ids: [1, 2] }, offered)).toEqual({
      targets: [
        { campus_id: 1, class_id: null, section_id: null },
        { campus_id: 2, class_id: null, section_id: null },
      ],
      not_offered: [],
    });
  });

  it('a single campus pick writes the same row a single save always did', () => {
    expect(expandHolidayTargets({ campus_ids: [1], class_ids: [10], section_ids: [100] }, offered).targets).toEqual([
      { campus_id: 1, class_id: 10, section_id: 100 },
    ]);
  });

  it('classes without sections: each picked class the campus runs, reporting the ones it does not', () => {
    const result = expandHolidayTargets({ campus_ids: [1, 2], class_ids: [10, 11] }, offered);
    expect(result.targets).toEqual([
      { campus_id: 1, class_id: 10, section_id: null },
      { campus_id: 1, class_id: 11, section_id: null },
      { campus_id: 2, class_id: 10, section_id: null },
    ]);
    expect(result.not_offered).toEqual([{ campus_id: 2, class_id: 11, section_ids: null }]);
  });

  it('sections: every campus x class x section the school runs', () => {
    const result = expandHolidayTargets(
      { campus_ids: [1, 2], class_ids: [10, 11], section_ids: [100, 101] },
      offered,
    );
    expect(result.targets).toEqual([
      { campus_id: 1, class_id: 10, section_id: 100 },
      { campus_id: 1, class_id: 10, section_id: 101 },
      { campus_id: 1, class_id: 11, section_id: 100 },
      { campus_id: 2, class_id: 10, section_id: 101 },
    ]);
    // Class 11 at campus 1 lacks B, but still gets A, so nothing is reported for it.
    expect(result.not_offered).toEqual([{ campus_id: 2, class_id: 11, section_ids: null }]);
  });

  it('reports a class that runs none of the picked sections', () => {
    const result = expandHolidayTargets({ campus_ids: [2], class_ids: [10], section_ids: [100] }, offered);
    expect(result.targets).toEqual([]);
    expect(result.not_offered).toEqual([{ campus_id: 2, class_id: 10, section_ids: [100] }]);
  });

  it('ignores repeated ids', () => {
    expect(expandHolidayTargets({ campus_ids: [1, 1], class_ids: [10, 10] }, offered).targets).toHaveLength(1);
  });
});

describe('CalendarService.createForScopes', () => {
  let prisma: any;
  let holidaySync: { syncAfterCalendarChange: jest.Mock };
  let service: CalendarService;
  let create: jest.SpyInstance;

  const dto = (over: Partial<Parameters<CalendarService['createForScopes']>[0]> = {}) => ({
    campus_ids: [1, 2],
    class_ids: [10],
    date: '2026-12-21', // a Monday
    day_type: 'HOLIDAY',
    description: 'Winter break',
    ...over,
  });

  beforeEach(() => {
    prisma = {
      campus_classes: { findMany: jest.fn().mockResolvedValue(offered.classes) },
      campus_sections: { findMany: jest.fn().mockResolvedValue(offered.sections) },
    };
    holidaySync = { syncAfterCalendarChange: jest.fn().mockResolvedValue({}) };
    service = new CalendarService(prisma, holidaySync as any, {} as any, {} as any, {} as any);
    create = jest.spyOn(service, 'create').mockResolvedValue({ notification_report: null } as any);
  });

  it('writes one STUDENT entry per target through create(), syncing each campus once afterwards', async () => {
    const result = await service.createForScopes(dto(), 'u1', 'admin');

    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ campus_id: 1, class_id: 10, section_id: undefined, applies_to: 'STUDENT', day_type: 'HOLIDAY' }),
      'u1',
      'admin',
      { skipSync: true },
    );
    expect(holidaySync.syncAfterCalendarChange).toHaveBeenCalledTimes(2);
    expect(result).toEqual(expect.objectContaining({ targets_total: 2, created: 2, skipped: 0, failed: 0 }));
  });

  it('counts an existing entry as skipped, not failed', async () => {
    create
      .mockResolvedValueOnce({ notification_report: null })
      .mockRejectedValueOnce(new BadRequestException('A calendar entry with the same scope already exists for this date'));

    const result = await service.createForScopes(dto(), 'u1', 'admin');

    expect(result.created).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('refuses sections without a class', async () => {
    await expect(service.createForScopes(dto({ class_ids: [], section_ids: [100] }), 'u1', 'admin'))
      .rejects.toThrow('Pick at least one class');
  });

  it('refuses a pick that matches nothing the campuses run', async () => {
    await expect(service.createForScopes(dto({ campus_ids: [2], section_ids: [100] }), 'u1', 'admin'))
      .rejects.toThrow('None of the picked');
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a student working-day override on a weekday', async () => {
    await expect(service.createForScopes(dto({ day_type: 'WORKDAY' }), 'u1', 'admin'))
      .rejects.toThrow(BadRequestException);
  });

  it(`caps one save at ${MAX_SCOPED_TARGETS} entries`, async () => {
    const campusIds = Array.from({ length: MAX_SCOPED_TARGETS + 1 }, (_, i) => i + 1);
    await expect(service.createForScopes(dto({ campus_ids: campusIds, class_ids: [] }), 'u1', 'admin'))
      .rejects.toThrow(`at most ${MAX_SCOPED_TARGETS}`);
    expect(create).not.toHaveBeenCalled();
  });
});
