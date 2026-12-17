import {
  DuplicateClassSectionError,
  MissingCampusError,
  replaceClassSectionAssignments,
  resolveClassSectionAssignments,
} from './class-section-assignments.util';
import {
  classSectionsSnapshot,
  EmployeeProgressionService,
} from './employee-progression.service';

const HOME = 1;
const OTHER = 2;

const existing = [
  {
    campus_id: HOME,
    class_id: 10,
    section_id: 1,
    subjects: [{ subject_id: 7 }, { subject_id: 3 }],
  },
  { campus_id: HOME, class_id: 10, section_id: 2, subjects: [] },
  {
    campus_id: OTHER,
    class_id: 12,
    section_id: 1,
    subjects: [{ subject_id: 5 }],
  },
];

describe('TAFSD-777 resolveClassSectionAssignments: subjects', () => {
  it('keeps the current subjects of a link sent without subject_ids', () => {
    const out = resolveClassSectionAssignments(
      existing,
      [
        { class_id: 10, section_id: 1 },
        { class_id: 10, section_id: 2, subject_ids: null },
      ],
      HOME,
    );
    expect(out).toEqual([
      { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [3, 7] },
      { campus_id: HOME, class_id: 10, section_id: 2, subject_ids: [] },
    ]);
  });

  it('[] means "All subjects"; a list replaces, sorted and de-duplicated', () => {
    const out = resolveClassSectionAssignments(
      existing,
      [
        { class_id: 10, section_id: 1, subject_ids: [] },
        { class_id: 10, section_id: 2, subject_ids: [9, 4, 9] },
      ],
      HOME,
    );
    expect(out.map((a) => a.subject_ids)).toEqual([[], [4, 9]]);
  });

  it('a new (class, section) without subject_ids is "All subjects"', () => {
    expect(
      resolveClassSectionAssignments(
        existing,
        [{ class_id: 11, section_id: 1 }],
        HOME,
      ),
    ).toEqual([
      { campus_id: HOME, class_id: 11, section_id: 1, subject_ids: [] },
    ]);
  });
});

describe('TAFSD-777 resolveClassSectionAssignments: campus', () => {
  it('a new link without a campus takes the home campus', () => {
    expect(
      resolveClassSectionAssignments(
        [],
        [{ class_id: 11, section_id: 3 }],
        HOME,
      )[0].campus_id,
    ).toBe(HOME);
  });

  it('a saved link sent without a campus keeps its saved campus (and subjects)', () => {
    expect(
      resolveClassSectionAssignments(
        existing,
        [{ class_id: 12, section_id: 1 }],
        HOME,
      ),
    ).toEqual([
      { campus_id: OTHER, class_id: 12, section_id: 1, subject_ids: [5] },
    ]);
  });

  it('a campus sent explicitly wins; a moved link keeps its subjects', () => {
    expect(
      resolveClassSectionAssignments(
        existing,
        [{ campus_id: OTHER, class_id: 10, section_id: 1 }],
        HOME,
      ),
    ).toEqual([
      { campus_id: OTHER, class_id: 10, section_id: 1, subject_ids: [3, 7] },
    ]);
  });

  it('the same (class, section) at two campuses is two links; omitted campuses pick up the saved ones in turn', () => {
    const saved = [
      {
        campus_id: OTHER,
        class_id: 10,
        section_id: 1,
        subjects: [{ subject_id: 2 }],
      },
      {
        campus_id: HOME,
        class_id: 10,
        section_id: 1,
        subjects: [{ subject_id: 1 }],
      },
    ];
    const out = resolveClassSectionAssignments(
      saved,
      [
        { class_id: 10, section_id: 1 },
        { class_id: 10, section_id: 1 },
      ],
      HOME,
    );
    expect(out).toEqual([
      { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [1] },
      { campus_id: OTHER, class_id: 10, section_id: 1, subject_ids: [2] },
    ]);
  });

  it('refuses a (campus, class, section) listed twice, but not one at two campuses', () => {
    expect(() =>
      resolveClassSectionAssignments(
        [],
        [
          { class_id: 10, section_id: 1 },
          { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [3] },
        ],
        HOME,
      ),
    ).toThrow(DuplicateClassSectionError);
    expect(
      resolveClassSectionAssignments(
        [],
        [
          { class_id: 10, section_id: 1 },
          { campus_id: OTHER, class_id: 10, section_id: 1 },
        ],
        HOME,
      ).map((a) => a.campus_id),
    ).toEqual([HOME, OTHER]);
  });

  it('no campus anywhere is an error, not a guess', () => {
    expect(() =>
      resolveClassSectionAssignments(
        [],
        [{ class_id: 10, section_id: 1 }],
        null,
      ),
    ).toThrow(MissingCampusError);
  });
});

describe('TAFSD-777 replaceClassSectionAssignments', () => {
  const txFor = () => ({
    employee_profiles: {
      findUnique: jest.fn(() => Promise.resolve({ campus_id: HOME })),
    },
    employee_class_section_assignments: {
      findMany: jest.fn(() => Promise.resolve(existing)),
      deleteMany: jest.fn(() => Promise.resolve({ count: 3 })),
      createManyAndReturn: jest.fn(
        ({
          data,
        }: {
          data: { campus_id: number; class_id: number; section_id: number }[];
        }) =>
          Promise.resolve(
            data.map((d, i) => ({
              id: 100 + i,
              campus_id: d.campus_id,
              class_id: d.class_id,
              section_id: d.section_id,
            })),
          ),
      ),
    },
    employee_class_section_subjects: {
      createMany: jest.fn(() => Promise.resolve({ count: 3 })),
    },
  });

  it('deletes and recreates the links with their campus and subjects, in a fixed number of queries', async () => {
    const tx = txFor();
    await replaceClassSectionAssignments(tx as never, 5, [
      { class_id: 10, section_id: 1 },
      { class_id: 10, section_id: 2, subject_ids: [4] },
      { class_id: 11, section_id: 1 },
    ]);
    // No home campus given: read from the employee (the scripts' path).
    expect(tx.employee_profiles.findUnique).toHaveBeenCalledTimes(1);
    expect(
      tx.employee_class_section_assignments.deleteMany,
    ).toHaveBeenCalledWith({ where: { employee_id: 5 } });
    const created = (
      tx.employee_class_section_assignments.createManyAndReturn.mock
        .calls[0] as unknown as [{ data: { campus_id: number }[] }]
    )[0].data;
    expect(created.map((c) => c.campus_id)).toEqual([HOME, HOME, HOME]);
    expect(tx.employee_class_section_subjects.createMany).toHaveBeenCalledTimes(
      1,
    );
    expect(tx.employee_class_section_subjects.createMany).toHaveBeenCalledWith({
      data: [
        { assignment_id: 100, subject_id: 3 },
        { assignment_id: 100, subject_id: 7 },
        { assignment_id: 101, subject_id: 4 },
      ],
    });
  });

  it('a home campus passed in is used without reading the employee', async () => {
    const tx = txFor();
    await replaceClassSectionAssignments(
      tx as never,
      5,
      [{ class_id: 11, section_id: 1 }],
      OTHER,
    );
    expect(tx.employee_profiles.findUnique).not.toHaveBeenCalled();
    const created = (
      tx.employee_class_section_assignments.createManyAndReturn.mock
        .calls[0] as unknown as [{ data: { campus_id: number }[] }]
    )[0].data;
    expect(created[0].campus_id).toBe(OTHER);
  });

  it('an empty list just removes everything', async () => {
    const tx = txFor();
    await replaceClassSectionAssignments(tx as never, 5, [], HOME);
    expect(
      tx.employee_class_section_assignments.createManyAndReturn,
    ).not.toHaveBeenCalled();
    expect(
      tx.employee_class_section_subjects.createMany,
    ).not.toHaveBeenCalled();
  });
});

describe('TAFSD-777 progression snapshots carry campus_id and subject_ids', () => {
  const base = {
    employeeId: 1,
    campusId: HOME,
    segmentId: null,
    departmentId: null,
    staffCategoryId: null,
    reportingManagerId: null,
    jobTitle: null,
    employmentType: null,
    employmentStatus: 'ACTIVE',
    monthlyPay: null,
    payrollEnabled: true,
    changeType: 'REASSIGNED',
    changedBy: 'test',
  };
  const openRow = (class_sections: unknown) => ({
    id: 9,
    campus_id: HOME,
    segment_id: null,
    department_id: null,
    staff_category_id: null,
    reporting_manager_id: null,
    job_title: null,
    employment_type: null,
    employment_status: 'ACTIVE',
    monthly_pay: null,
    payroll_enabled: true,
    class_sections,
    timings: null,
  });
  const txWith = (open: unknown) => ({
    employee_progression_periods: {
      findFirst: jest.fn(() => Promise.resolve(open)),
      update: jest.fn(() => Promise.resolve({})),
      create: jest.fn(() => Promise.resolve({})),
    },
  });
  const createdSections = (tx: ReturnType<typeof txWith>) =>
    (
      tx.employee_progression_periods.create.mock.calls[0] as unknown as [
        { data: { class_sections: unknown } },
      ]
    )[0].data.class_sections;

  it('classSectionsSnapshot carries the campus and sorts the subjects; none = "All subjects"', () => {
    expect(
      classSectionsSnapshot([
        {
          campus_id: HOME,
          class_id: 10,
          section_id: 1,
          subjects: [{ subject_id: 7 }, { subject_id: 3 }],
        },
        { campus_id: OTHER, class_id: 10, section_id: 2, subjects: [] },
      ]),
    ).toEqual([
      { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [3, 7] },
      { campus_id: OTHER, class_id: 10, section_id: 2, subject_ids: [] },
    ]);
  });

  it('a period recorded before TAFSD-777 (no campus, no subjects) equals home campus + "All subjects": no new period', async () => {
    const tx = txWith(openRow([{ class_id: 10, section_id: 1 }]));
    await new EmployeeProgressionService().recordProgressionChange(
      tx as never,
      {
        ...base,
        classSections: [
          { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [] },
        ],
      },
    );
    expect(tx.employee_progression_periods.create).not.toHaveBeenCalled();
  });

  it('a change of subjects opens a new period whose snapshot has them', async () => {
    const tx = txWith(openRow([{ class_id: 10, section_id: 1 }]));
    await new EmployeeProgressionService().recordProgressionChange(
      tx as never,
      {
        ...base,
        classSections: [
          { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [3] },
        ],
      },
    );
    expect(tx.employee_progression_periods.create).toHaveBeenCalledTimes(1);
    expect(createdSections(tx)).toEqual([
      { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [3] },
    ]);
  });

  it('moving a link to another campus opens a new period', async () => {
    const tx = txWith(
      openRow([
        { campus_id: HOME, class_id: 10, section_id: 1, subject_ids: [] },
      ]),
    );
    await new EmployeeProgressionService().recordProgressionChange(
      tx as never,
      {
        ...base,
        classSections: [
          { campus_id: OTHER, class_id: 10, section_id: 1, subject_ids: [] },
        ],
      },
    );
    expect(createdSections(tx)).toEqual([
      { campus_id: OTHER, class_id: 10, section_id: 1, subject_ids: [] },
    ]);
  });
});
