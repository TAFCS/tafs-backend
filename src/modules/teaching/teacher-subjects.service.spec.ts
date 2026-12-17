import { BadRequestException } from '@nestjs/common';
import { EmployeeStatus, StaffRole } from '@prisma/client';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { TeacherSubjectsService } from './teacher-subjects.service';

/**
 * TAFSD-782: the write path against a mocked Prisma. The rules themselves are
 * in teacher-subjects.logic.spec.ts; this checks what each one writes, that the
 * progression snapshot is recorded only when something changed, and the audit.
 */
const MATHS = 1;
const PHYSICS = 2;
const CELL = {
  employee_id: 50,
  campus_id: 1,
  class_id: 10,
  section_id: 20,
  subject_id: MATHS,
};
const admin = {
  sub: 'u1',
  username: 'admin',
  role: StaffRole.SUPER_ADMIN,
} as IJwtStaffPayload;

function setup(link: { id: number; subjectIds: number[] } | null) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue(link ? [{ id: link.id }] : []),
    employee_class_section_subjects: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          (link?.subjectIds ?? []).map((subject_id) => ({ subject_id })),
        ),
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
    employee_class_section_assignments: {
      create: jest.fn(),
      delete: jest.fn(),
    },
  };
  const prisma = {
    classes: { findUnique: jest.fn().mockResolvedValue({ description: 'VI' }) },
    campus_sections: {
      findMany: jest.fn().mockResolvedValue([{ campus_id: 1, section_id: 20 }]),
    },
    sections: {
      findMany: jest.fn().mockResolvedValue([{ id: 20, description: 'A' }]),
    },
    campuses: {
      findMany: jest.fn().mockResolvedValue([{ id: 1, campus_name: 'North' }]),
    },
    employee_profiles: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 50,
          full_name: 'Sara',
          employment_status: EmployeeStatus.ACTIVE,
          user_id: null,
          users: null,
          campus_id: 1,
        },
      ]),
    },
    subjects: {
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where: { id?: unknown } }) =>
          Promise.resolve(
            where?.id
              ? [{ id: MATHS, name: 'MATHEMATICS' }]
              : [
                  {
                    id: MATHS,
                    name: 'MATHEMATICS',
                    code: null,
                    is_active: true,
                  },
                  { id: PHYSICS, name: 'PHYSICS', code: null, is_active: true },
                ],
          ),
        ),
    },
    subject_trees: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const scope = {
    assertClass: jest.fn(),
    assertCampus: jest.fn(),
    assertSection: jest.fn(),
    canSeeEmployee: jest.fn().mockReturnValue(true),
  };
  const audit = { log: jest.fn() };
  const progression = { recordCurrentState: jest.fn() };
  const service = new TeacherSubjectsService(
    prisma as never,
    scope as never,
    audit as never,
    progression as never,
  );
  return { service, tx, audit, progression, scope };
}

describe('TAFSD-782 TeacherSubjectsService writes', () => {
  it('add with no link creates the link with that one subject, records progression and audits', async () => {
    const { service, tx, audit, progression } = setup(null);
    const r = await service.add(CELL, admin);
    expect(tx.employee_class_section_assignments.create).toHaveBeenCalledWith({
      data: {
        employee_id: 50,
        campus_id: 1,
        class_id: 10,
        section_id: 20,
        subjects: { create: [{ subject_id: MATHS }] },
      },
    });
    expect(progression.recordCurrentState).toHaveBeenCalledWith(
      tx,
      50,
      expect.objectContaining({
        changeType: 'CLASS_REASSIGNED',
        changedBy: 'admin',
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        entity_type: 'EMPLOYEE',
        entity_id: '50',
        note: expect.stringContaining('added MATHEMATICS in VI-A (North)'),
      }),
    );
    expect(r.changes).toHaveLength(1);
  });

  it('add to a link with subjects adds the row', async () => {
    const { service, tx } = setup({ id: 7, subjectIds: [PHYSICS] });
    await service.add(CELL, admin);
    expect(tx.employee_class_section_subjects.create).toHaveBeenCalledWith({
      data: { assignment_id: 7, subject_id: MATHS },
    });
    expect(tx.employee_class_section_assignments.create).not.toHaveBeenCalled();
  });

  it('add to an "All subjects" teacher writes nothing: no rows, no progression, no audit', async () => {
    const { service, tx, audit, progression } = setup({
      id: 7,
      subjectIds: [],
    });
    const r = await service.add(CELL, admin);
    expect(tx.employee_class_section_subjects.create).not.toHaveBeenCalled();
    expect(tx.employee_class_section_assignments.create).not.toHaveBeenCalled();
    expect(progression.recordCurrentState).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
    expect(r.skipped).toEqual([
      { employee_id: 50, op: 'ADD', reason: 'ALL_SUBJECTS' },
    ]);
  });

  it('removing one of several subjects deletes only that row', async () => {
    const { service, tx } = setup({ id: 7, subjectIds: [MATHS, PHYSICS] });
    await service.remove(CELL, admin);
    expect(tx.employee_class_section_subjects.deleteMany).toHaveBeenCalledWith({
      where: { assignment_id: 7, subject_id: MATHS },
    });
    expect(tx.employee_class_section_assignments.delete).not.toHaveBeenCalled();
  });

  it('removing the last subject deletes the assignment', async () => {
    const { service, tx, audit } = setup({ id: 7, subjectIds: [MATHS] });
    await service.remove(CELL, admin);
    expect(tx.employee_class_section_assignments.delete).toHaveBeenCalledWith({
      where: { id: 7 },
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        note: expect.stringContaining('unlinked from the section'),
      }),
    );
  });

  it('removing from an "All subjects" teacher is refused and writes nothing', async () => {
    const { service, tx, progression } = setup({ id: 7, subjectIds: [] });
    await expect(service.remove(CELL, admin)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(tx.employee_class_section_assignments.delete).not.toHaveBeenCalled();
    expect(
      tx.employee_class_section_subjects.deleteMany,
    ).not.toHaveBeenCalled();
    expect(progression.recordCurrentState).not.toHaveBeenCalled();
  });

  it("add refuses a subject that is not one of the class's, and a teacher the caller cannot see", async () => {
    const a = setup(null);
    await expect(
      a.service.add({ ...CELL, subject_id: 99 }, admin),
    ).rejects.toBeInstanceOf(BadRequestException);
    const b = setup(null);
    b.scope.canSeeEmployee.mockReturnValue(false);
    await expect(b.service.add(CELL, admin)).rejects.toThrow(
      'Employee 50 not found',
    );
    expect(
      b.tx.employee_class_section_assignments.create,
    ).not.toHaveBeenCalled();
  });
});
