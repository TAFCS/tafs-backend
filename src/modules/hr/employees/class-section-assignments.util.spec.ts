import {
  DuplicateClassSectionError,
  replaceClassSectionAssignments,
  resolveClassSectionAssignments,
} from './class-section-assignments.util';
import {
  classSectionsSnapshot,
  EmployeeProgressionService,
} from './employee-progression.service';

const existing = [
  {
    class_id: 10,
    section_id: 1,
    subjects: [{ subject_id: 7 }, { subject_id: 3 }],
  },
  { class_id: 10, section_id: 2, subjects: [] },
];

describe('TAFSD-777 resolveClassSectionAssignments', () => {
  it('keeps the current subjects of a (class, section) sent without subject_ids', () => {
    const out = resolveClassSectionAssignments(existing, [
      { class_id: 10, section_id: 1 },
      { class_id: 10, section_id: 2, subject_ids: null },
    ]);
    expect(out).toEqual([
      { class_id: 10, section_id: 1, subject_ids: [3, 7] },
      { class_id: 10, section_id: 2, subject_ids: [] },
    ]);
  });

  it('[] means "All subjects"; a list replaces, sorted and de-duplicated', () => {
    const out = resolveClassSectionAssignments(existing, [
      { class_id: 10, section_id: 1, subject_ids: [] },
      { class_id: 10, section_id: 2, subject_ids: [9, 4, 9] },
    ]);
    expect(out.map((a) => a.subject_ids)).toEqual([[], [4, 9]]);
  });

  it('a new (class, section) without subject_ids is "All subjects"', () => {
    expect(
      resolveClassSectionAssignments(existing, [
        { class_id: 11, section_id: 1 },
      ]),
    ).toEqual([{ class_id: 11, section_id: 1, subject_ids: [] }]);
  });

  it('refuses a (class, section) listed twice', () => {
    expect(() =>
      resolveClassSectionAssignments(
        [],
        [
          { class_id: 10, section_id: 1 },
          { class_id: 10, section_id: 1, subject_ids: [3] },
        ],
      ),
    ).toThrow(DuplicateClassSectionError);
  });
});

describe('TAFSD-777 replaceClassSectionAssignments', () => {
  it('deletes and recreates the assignments with their subjects, in a fixed number of queries', async () => {
    const tx = {
      employee_class_section_assignments: {
        findMany: jest.fn(() => Promise.resolve(existing)),
        deleteMany: jest.fn(() => Promise.resolve({ count: 2 })),
        createManyAndReturn: jest.fn(
          ({ data }: { data: { class_id: number; section_id: number }[] }) =>
            Promise.resolve(
              data.map((d, i) => ({
                id: 100 + i,
                class_id: d.class_id,
                section_id: d.section_id,
              })),
            ),
        ),
      },
      employee_class_section_subjects: {
        createMany: jest.fn(() => Promise.resolve({ count: 3 })),
      },
    };
    await replaceClassSectionAssignments(tx as never, 5, [
      { class_id: 10, section_id: 1 },
      { class_id: 10, section_id: 2, subject_ids: [4] },
      { class_id: 11, section_id: 1 },
    ]);
    expect(
      tx.employee_class_section_assignments.deleteMany,
    ).toHaveBeenCalledWith({ where: { employee_id: 5 } });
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

  it('an empty list just removes everything', async () => {
    const tx = {
      employee_class_section_assignments: {
        findMany: jest.fn(() => Promise.resolve(existing)),
        deleteMany: jest.fn(() => Promise.resolve({ count: 2 })),
        createManyAndReturn: jest.fn(),
      },
      employee_class_section_subjects: { createMany: jest.fn() },
    };
    await replaceClassSectionAssignments(tx as never, 5, []);
    expect(
      tx.employee_class_section_assignments.createManyAndReturn,
    ).not.toHaveBeenCalled();
    expect(
      tx.employee_class_section_subjects.createMany,
    ).not.toHaveBeenCalled();
  });
});

describe('TAFSD-777 progression snapshots carry subject_ids', () => {
  const base = {
    employeeId: 1,
    campusId: 1,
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
    campus_id: 1,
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

  it('classSectionsSnapshot sorts the subjects; none = "All subjects"', () => {
    expect(
      classSectionsSnapshot([
        {
          class_id: 10,
          section_id: 1,
          subjects: [{ subject_id: 7 }, { subject_id: 3 }],
        },
        { class_id: 10, section_id: 2, subjects: [] },
      ]),
    ).toEqual([
      { class_id: 10, section_id: 1, subject_ids: [3, 7] },
      { class_id: 10, section_id: 2, subject_ids: [] },
    ]);
  });

  it('a period recorded before TAFSD-777 (no subject_ids) equals "All subjects": no new period', async () => {
    const tx = txWith(openRow([{ class_id: 10, section_id: 1 }]));
    await new EmployeeProgressionService().recordProgressionChange(
      tx as never,
      {
        ...base,
        classSections: [{ class_id: 10, section_id: 1, subject_ids: [] }],
      },
    );
    expect(tx.employee_progression_periods.create).not.toHaveBeenCalled();
  });

  it('a change of subjects opens a new period whose snapshot has the subject_ids', async () => {
    const tx = txWith(openRow([{ class_id: 10, section_id: 1 }]));
    await new EmployeeProgressionService().recordProgressionChange(
      tx as never,
      {
        ...base,
        classSections: [{ class_id: 10, section_id: 1, subject_ids: [3] }],
      },
    );
    expect(tx.employee_progression_periods.create).toHaveBeenCalledTimes(1);
    const data = (
      tx.employee_progression_periods.create.mock.calls[0] as unknown as [
        { data: { class_sections: unknown } },
      ]
    )[0].data;
    expect(data.class_sections).toEqual([
      { class_id: 10, section_id: 1, subject_ids: [3] },
    ]);
  });
});
