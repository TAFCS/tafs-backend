import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BENEFIT_SELECT, flattenBenefits } from '../students/student-benefits';
import {
  applyCategoryEdits,
  legacyCategoryEdits,
  type CategoryEdit,
} from '../students/student-category-edits';
import { ScopeService } from '../../common/scope/scope.service';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { PrismaService } from '../../../prisma/prisma.service';
import { Prisma, StaffRole } from '@prisma/client';
import { actionsCover } from '../access/tiles.manifest';
import { GetSheetStudentsDto } from './dto/get-sheet-students.dto';
import { UpdateStudentDto } from './dto/update-student.dto';
import { CreateGuardianDto } from './dto/create-guardian.dto';
import { UpdateGuardianDto } from './dto/update-guardian.dto';
import { UpdateGuardianRelationshipDto } from './dto/update-guardian-relationship.dto';
import { UpdateFamilyAddressDto } from './dto/update-family-address.dto';
import { LinkExistingGuardianDto } from './dto/link-existing-guardian.dto';
import {
  UpsertActivityDto,
  UpsertAdmissionDto,
  UpsertLanguageDto,
  UpsertPreviousSchoolDto,
} from './dto/student-records.dto';

import { AuditLogsService, type AuditLogParams } from '../audit-logs/audit-logs.service';
import { StudentAllocationService } from '../student-allocation/student-allocation.service';
import { StudentStatus } from '../../constants/student-status.constant';
import { ProgressionHistoryService } from '../students/progression-history.service';
import { invalidateUnpaidVoucherPdfs, isFatherRelationship } from '../vouchers/invalidate-unpaid-pdfs';

import { StorageService } from '../../common/storage/storage.service';
import { schoolHeadingForClass } from '../../common/utils/school-heading.util';

import { hasOpenCreditEntries } from '../vouchers/family-credit';
type AuditChildPayload = Omit<AuditLogParams, 'changed_by'> & { changed_by?: string };

@Injectable()
export class StaffEditingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    private readonly allocation: StudentAllocationService,
    private readonly progressionHistory: ProgressionHistoryService,
    private readonly scope: ScopeService,
    private readonly storage: StorageService,
  ) { }

  // ─── Scope ───────────────────────────────────────────────────────────────
  // Every record here hangs off a student, so a caller may touch it only when
  // that student is in their scope. Missing and out-of-scope both 404.

  async assertStudentVisible(user: IJwtStaffPayload, cc: number): Promise<void> {
    if (this.scope.isExempt(user)) return;
    const visible = await this.prisma.students.count({ where: { cc, ...this.scope.whereForStudents(user) } });
    if (!visible) throw new NotFoundException(`Student #${cc} not found`);
  }

  /**
   * TAFSD-561: PATCH /staff-editing/students/:id is gated on identity.edit, but
   * the same body can change status, placement and parents. Each of those now
   * needs its own Student Directory permission, as the dedicated routes do,
   * and a new campus / class / section must lie in the caller's scope.
   *
   * Only a real change counts: the tabs send back values they didn't touch
   * (the Identity tab always sends the discipline it shows), and that must not
   * lock out someone who only edited a name.
   */
  async assertStudentEditAllowed(user: IJwtStaffPayload, cc: number, dto: UpdateStudentDto): Promise<void> {
    const held = new Set(user.actions ?? []);
    const can = (...actions: string[]) =>
      user.role === StaffRole.SUPER_ADMIN || actions.some((a) => actionsCover(held, `student.directory#${a}`));
    const refuse = (what: string, permission: string) => {
      throw new ForbiddenException(`${what} needs the "${permission}" permission.`);
    };

    const s = await this.prisma.students.findUnique({
      where: { cc },
      select: {
        status: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        house_id: true,
        student_admissions: { orderBy: { application_date: 'desc' }, select: { discipline: true } },
      },
    });
    if (!s) throw new NotFoundException(`Student #${cc} not found`);
    const changes = (field: 'status' | 'campus_id' | 'class_id' | 'section_id' | 'house_id') =>
      dto[field] !== undefined && (dto[field] ?? null) !== (s[field] ?? null);

    if (changes('status') && !can('status.change')) refuse("Changing a student's status", 'Change status');

    const placement = (['campus_id', 'class_id', 'section_id'] as const).filter(changes);
    if (placement.length) {
      if (!can('assignment.edit')) refuse('Moving a student to another campus, class or section', 'Move a student');
      for (const field of placement) {
        const id = dto[field];
        if (id == null) continue;
        if (field === 'campus_id') this.scope.assertCampus(user, id);
        if (field === 'class_id') this.scope.assertClass(user, id);
        if (field === 'section_id') this.scope.assertSection(user, id);
      }
    }

    // The house is set from the Academic tab, or with a move on Class & Grade.
    if (changes('house_id') && !can('academic.edit', 'assignment.edit')) {
      refuse("Changing a student's house", 'Edit academic profile');
    }

    if (dto.discipline !== undefined) {
      const norm = (d: string | null | undefined) => (typeof d === 'string' && d.trim() ? d.trim() : null);
      const wanted = norm(dto.discipline);
      const latest = norm(s.student_admissions[0]?.discipline);
      // What the record shows: the newest admission that has one.
      const shown = norm(s.student_admissions.find((a) => norm(a.discipline))?.discipline);
      if (wanted !== latest && wanted !== shown && !can('admissions.edit')) {
        refuse("Changing a student's discipline", 'Edit admissions');
      }
    }

    const parentFields = ['father_name', 'father_cnic', 'mother_name', 'mother_cnic'] as const;
    if (parentFields.some((f) => dto[f] !== undefined) && !can('guardians.edit')) {
      refuse("Changing a student's parents", 'Edit guardians');
    }
  }

  /** A guardian is in scope when linked to any in-scope student. */
  async assertGuardianVisible(user: IJwtStaffPayload, guardianId: number): Promise<void> {
    if (!(await this.canSeeGuardian(user, guardianId))) throw new NotFoundException(`Guardian #${guardianId} not found`);
  }

  /** Whether the caller may see this guardian: linked to an in-scope, non-deleted student. */
  async canSeeGuardian(user: IJwtStaffPayload, guardianId: number): Promise<boolean> {
    if (this.scope.isUnrestricted(user)) return true;
    const linked = await this.prisma.student_guardians.count({
      where: { guardian_id: guardianId, students: { deleted_at: null, ...this.scope.whereForStudents(user) } },
    });
    return linked > 0;
  }

  async assertChildVisible(
    user: IJwtStaffPayload,
    kind: 'admission' | 'activity' | 'language' | 'school',
    id: number,
  ): Promise<void> {
    const args = { where: { id }, select: { student_id: true } };
    const row = kind === 'admission' ? await this.prisma.student_admissions.findUnique(args)
      : kind === 'activity' ? await this.prisma.student_activities.findUnique(args)
      : kind === 'language' ? await this.prisma.student_languages.findUnique(args)
      : await this.prisma.student_previous_schools.findUnique(args);
    if (!row || row.student_id == null) {
      if (this.scope.isUnrestricted(user)) return; // let the service raise its own 404
      throw new NotFoundException('Record not found');
    }
    await this.assertStudentVisible(user, row.student_id);
  }

  // ─── Date Helpers ─────────────────────────────────────────────────────────

  private formatDateToFrontend(date: Date | null): string | null {
    if (!date) return null;
    const d = new Date(date);
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    return `${day}/${month}/${year}`;
  }

  private parseDateFromFrontend(dateStr: string | null): Date | null {
    if (!dateStr) return null;
    const parts = dateStr.split('/');
    if (parts.length !== 3) return new Date(dateStr); // Fallback to native parsing
    const [day, month, year] = parts;
    return new Date(`${year}-${month}-${day}`);
  }

  /** Drop omitted DTO keys so PATCH diffs/updates ignore unset class fields (null still counts as a clear). */
  private omitUndefined<T extends Record<string, unknown>>(obj: T): T {
    for (const key of Object.keys(obj)) {
      if (obj[key] === undefined) delete obj[key];
    }
    return obj;
  }

  // ─── Students ─────────────────────────────────────────────────────────────

  async getStudents(dto: GetSheetStudentsDto, user: IJwtStaffPayload) {
    const { cursor, limit = 50, search, campus_id, class_id, section_id, filterEmptyFields } = dto;

    const baseWhere: Prisma.studentsWhereInput = { deleted_at: null };

    if (search) {
      baseWhere.OR = [
        { full_name: { contains: search, mode: 'insensitive' } },
        { gr_number: { contains: search, mode: 'insensitive' } },
        { old_gr_number: { contains: search, mode: 'insensitive' } },
        ...(/^\d+$/.test(search) ? [{ cc: Number(search) }] : []),
      ];
    }

    if (campus_id) baseWhere.campus_id = campus_id;
    if (class_id) baseWhere.class_id = class_id;
    if (section_id) baseWhere.section_id = section_id;

    if (filterEmptyFields) {
      const emptyFieldsQuery: Prisma.studentsWhereInput[] = [
        { full_name: "" },
        { gr_number: null },
        { gr_number: "" },
        // Father Name empty: No father linked OR linked father has empty name
        {
          NOT: {
            student_guardians: {
              some: {
                relationship: { contains: 'FATHER', mode: 'insensitive' },
                guardians: {
                  full_name: { not: "" },
                },
              },
            },
          },
        },
        // Father CNIC empty: No father linked OR linked father has empty CNIC
        {
          NOT: {
            student_guardians: {
              some: {
                relationship: { contains: 'FATHER', mode: 'insensitive' },
                guardians: {
                  AND: [
                    { cnic: { not: null } },
                    { cnic: { not: "" } },
                  ],
                },
              },
            },
          },
        },
        // Mother CNIC empty: No mother linked OR linked mother has empty CNIC
        {
          NOT: {
            student_guardians: {
              some: {
                relationship: { contains: 'MOTHER', mode: 'insensitive' },
                guardians: {
                  AND: [
                    { cnic: { not: null } },
                    { cnic: { not: "" } },
                  ],
                },
              },
            },
          },
        },
      ];

      // If search is also present, we need to AND the search results with the empty fields OR list
      if (baseWhere.OR) {
        baseWhere.AND = [{ OR: baseWhere.OR }, { OR: emptyFieldsQuery }];
        delete baseWhere.OR;
      } else {
        baseWhere.OR = emptyFieldsQuery;
      }
    }

    // Cursor pagination: WHERE cc > cursor ORDER BY cc ASC
    const scopeWhere = this.scope.whereForStudents(user);
    const where: Prisma.studentsWhereInput = {
      AND: [baseWhere, scopeWhere, ...(cursor ? [{ cc: { gt: cursor } }] : [])],
    };

    const rows = await this.prisma.students.findMany({
      where,
      take: limit,
      orderBy: { cc: 'asc' },
      select: {
        cc: true,
        gr_number: true,
        cnic: true,
        full_name: true,
        dob: true,
        gender: true,
        nationality: true,
        religion: true,
        status: true,
        whatsapp_number: true,
        whatsapp_country_code: true,
        primary_phone: true,
        primary_phone_country_code: true,
        email: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        house_id: true,
        family_id: true,
        home_phone: true,
        ...BENEFIT_SELECT,
        fee_start_term: true,
        graduated_from_class_id: true,
        families: {
          select: { 
            id: true,
            household_name: true, 
            legacy_pid: true,
            home_phone: true
          }
        },
        admission_age_years: true,
        academic_year: true,
        place_of_birth: true,
        country: true,
        province: true,
        city: true,
        physical_impairment: true,
        consent_publicity: true,
        identification_marks: true,
        medical_info: true,
        interests: true,
        photograph_url: true,
        campuses: { select: { campus_name: true, campus_code: true } },
        classes: { select: { description: true, class_code: true } },
        graduated_from_class: { select: { id: true, description: true, class_code: true } },
        sections: { select: { description: true } },
        houses: { select: { house_name: true } },
        student_guardians: {
          select: {
            relationship: true,
            guardians: { select: { full_name: true, cnic: true } }
          }
        },
        student_admissions: {
          orderBy: { application_date: 'desc' },
          take: 1,
        },
      },
    });

    const hasMore = rows.length === limit;
    const nextCursor = hasMore ? (rows[rows.length - 1]?.cc ?? null) : null;
    const items = rows.map((s) => this.flattenStudent(s));

    return { items, hasMore, nextCursor };
  }

  async getStudent(cc: number) {
    const s: any = await this.prisma.students.findUnique({
      where: { cc },
      include: {
        campuses: true,
        classes: true,
        graduated_from_class: true,
        sections: true,
        houses: true,
        // Full application history (not capped) — promotions must not pollute this list
        student_admissions: { orderBy: { application_date: 'desc' } },
        student_flags: { orderBy: { created_at: 'desc' } },
        student_guardians: { include: { guardians: true }, orderBy: { guardian_id: 'asc' } },
        student_activities: true,
        student_languages: true,
        student_previous_schools: { orderBy: { id: 'desc' } },
        student_alevel_details: true,
        families: {
          include: {
            students: {
              where: { deleted_at: null },
              include: {
                student_guardians: { include: { guardians: true } },
                student_admissions: { orderBy: { application_date: 'desc' }, take: 1 },
                classes: true,
                sections: true,
                campuses: true,
              }
            }
          }
        },
        // TAFSD-566: flattenStudentFull reads these; without them the edit tabs
        // showed every student with no special category.
        ...BENEFIT_SELECT,
      },
    });

    if (!s || s.deleted_at) throw new NotFoundException(`Student #${cc} not found`);

    // Add inherited guardians if direct ones are missing
    if (s.student_guardians.length === 0 && s.family_id) {
       const inherited = await this.prisma.student_guardians.findMany({
         where: { students: { family_id: s.family_id } },
         include: { guardians: true },
         orderBy: { guardian_id: 'asc' }
       });
       // Deduplicate inherited guardians by CNIC or Name
       const seen = new Set();
       s.student_guardians = inherited.filter(link => {
         const key = link.guardians?.cnic || `${link.relationship}:${link.guardians?.full_name}`;
         if (seen.has(key)) return false;
         seen.add(key);
         return true;
       });
    }

    // ── Backfill graduated_from_class_id for legacy graduated students ───────
    if (s.status === 'GRADUATED' && !s.graduated_from_class) {
      const admission = s.student_admissions?.[0];
      let resolvedGradClass: { id: number; description: string; class_code: string } | null = null;

      if (admission?.requested_grade) {
        const grade = admission.requested_grade;
        const normalized = grade.replace(/[-\s]/g, '').toUpperCase();
        resolvedGradClass = await this.prisma.classes.findFirst({
          where: {
            OR: [
              { class_code: { equals: grade, mode: 'insensitive' } },
              { class_code: { equals: normalized, mode: 'insensitive' } },
              { description: { equals: grade, mode: 'insensitive' } },
              { description: { contains: grade, mode: 'insensitive' } },
            ],
          },
          select: { id: true, description: true, class_code: true },
        }) as any;
      }

      if (resolvedGradClass) {
        await this.prisma.students.update({
          where: { cc: s.cc },
          data: { graduated_from_class_id: resolvedGradClass.id },
        }).catch(() => { /* non-critical */ });
        s.graduated_from_class_id = resolvedGradClass.id;
        s.graduated_from_class = resolvedGradClass;
      }
    }

    const transferLog = await this.prisma.audit_logs.findFirst({
      where: {
        OR: [
          { student_id: cc, entity_type: 'TRANSFER' },
          { entity_id: String(cc), entity_type: 'TRANSFER' },
        ],
      },
      select: { id: true },
    });
    // Prefer audit/transfer-linked evidence — multi-admission alone (readmissions,
    // manual rows) must not imply a campus transfer.
    const hasTransferAdmission = (s.student_admissions ?? []).some(
      (a: { transfer_order_url?: string | null }) => !!a.transfer_order_url,
    );
    s.has_transfer = !!transferLog || hasTransferAdmission;

    // Strip legacy promotion rows (old promote path wrote student_admissions).
    const promotedPeriods = await this.prisma.student_progression_periods.findMany({
      where: { student_cc: cc, change_type: 'PROMOTED' },
      select: { academic_year: true },
    });
    const promotedYears = new Set(
      promotedPeriods.map((p) => p.academic_year).filter((y): y is string => !!y),
    );
    s.student_admissions = this.excludePromotionPollutionAdmissions(
      s.student_admissions ?? [],
      {
        promotedYears,
        hasTransferEvidence: !!s.has_transfer,
      },
    );

    const photoHistory = await this.getStudentPhotoHistory(
      cc,
      s.photograph_url,
      s.doa || s.created_at,
    );

    return this.flattenStudentFull(s, photoHistory);
  }

  async updateStudent(cc: number, dto: UpdateStudentDto, changedBy: string) {
    const {
      dob,
      doa,
      discipline,
      father_name,
      father_cnic,
      mother_name,
      mother_cnic,
      categories,
      ...rest
    } = dto;

    const studentData: Record<string, unknown> = {
      ...rest,
      ...(dob !== undefined ? { dob: new Date(dob) } : {}),
      ...(doa !== undefined ? { doa: doa ? new Date(doa) : null } : {}),
    };
    // TAFSD-475: categories live in student_category_assignments. Older webapp
    // builds still send the five per-category fields; they become edits too,
    // and never reach the retired columns.
    const legacy = legacyCategoryEdits(studentData);
    for (const k of legacy.keys) delete studentData[k];
    const categoryEdits: CategoryEdit[] = [...legacy.edits, ...(categories ?? [])];

    if (studentData.cnic !== undefined) {
      const c = typeof studentData.cnic === 'string' ? studentData.cnic.trim() : studentData.cnic;
      studentData.cnic = (!c || c === 'NULL' || c === 'XXXXX-XXXXXXX-X') ? null : c;
    }

    if (studentData.gr_number !== undefined) {
      const g =
        typeof studentData.gr_number === 'string' ? studentData.gr_number.trim() : studentData.gr_number;
      studentData.gr_number = !g ? null : g;
    }

    try {
      const fieldChanges: AuditChildPayload[] = [];
      let studentDisplayName: string | null = null;

      await this.prisma.$transaction(async (tx) => {
        // Fetch existing record first for diff logging + COMP/FE transition checks
        const existing = await tx.students.findUnique({
          where: { cc },
        });
        if (!existing) {
          throw new NotFoundException(`Student #${cc} not found`);
        }
        studentDisplayName = existing.full_name;

        let shouldInvalidateUnpaidPdfs =
          (studentData.full_name !== undefined &&
            String(studentData.full_name ?? '') !== String(existing.full_name ?? '')) ||
          (studentData.gr_number !== undefined &&
            String(studentData.gr_number ?? '') !== String(existing.gr_number ?? ''));

        if (
          studentData.gr_number !== undefined &&
          studentData.gr_number !== existing.gr_number &&
          studentData.gr_number
        ) {
          const campusId =
            dto.campus_id !== undefined ? dto.campus_id : existing.campus_id;
          const clash = await tx.students.findFirst({
            where: {
              campus_id: campusId,
              gr_number: studentData.gr_number as string,
              cc: { not: cc },
              deleted_at: null,
            },
            select: { cc: true },
          });
          if (clash) {
            throw new BadRequestException(
              `GR Number ${studentData.gr_number} is already assigned to another student in this campus`,
            );
          }
        }

        // Reason + until are required only when giving a category, not on re-saves.
        for (const c of await applyCategoryEdits(tx, cc, categoryEdits)) {
          fieldChanges.push({
            entity_type: 'STUDENT',
            entity_id: String(cc),
            action: 'UPDATED',
            field: c.field,
            old_value: c.old_value,
            new_value: c.new_value,
            student_id: cc,
          });
        }

        this.omitUndefined(studentData);

        // Effective values after this update (for date/bool audit diffs)
        const dateFields = new Set(['dob', 'doa']);
        const TRACKED_STUDENT_FIELDS = [
          'full_name', 'cnic', 'dob', 'doa', 'gender', 'nationality', 'religion',
          'place_of_birth', 'identification_marks', 'medical_info',
          'interests', 'country', 'province', 'city', 'whatsapp_number',
          'whatsapp_country_code', 'primary_phone', 'primary_phone_country_code',
          'email', 'campus_id', 'class_id', 'section_id',
          'house_id', 'academic_year', 'gr_number', 'status',
          'fee_start_term', 'consent_publicity', 'admission_age_years',
          'physical_impairment',
        ];

        const effectiveStudentData = { ...studentData };

        for (const field of TRACKED_STUDENT_FIELDS) {
          const inData = Object.prototype.hasOwnProperty.call(effectiveStudentData, field);
          if (!inData) continue;

          let oldVal: string | null = null;
          let newVal: string | null = null;
          const oldRaw = (existing as any)[field];
          const newRaw = (effectiveStudentData as any)[field];
          // Omitted PATCH fields are stripped; null is a real clear and must still log.
          if (newRaw === undefined) continue;

          if (dateFields.has(field)) {
            const oldStr = oldRaw ? new Date(oldRaw).toISOString().split('T')[0] : null;
            const newStr = newRaw ? new Date(newRaw).toISOString().split('T')[0] : null;
            if (oldStr !== newStr) {
              oldVal = oldStr;
              newVal = newStr;
            }
          } else if (String(oldRaw ?? '') !== String(newRaw ?? '')) {
            oldVal = oldRaw !== null && oldRaw !== undefined ? String(oldRaw) : null;
            newVal = newRaw !== null && newRaw !== undefined ? String(newRaw) : null;
          }

          if (oldVal !== null || newVal !== null) {
            fieldChanges.push({
              entity_type: 'STUDENT',
              entity_id: String(cc),
              action: 'UPDATED',
              field: `student.${field}`,
              old_value: oldVal,
              new_value: newVal,
              student_id: cc,
            });
          }
        }

        // 1. Update student fields
        if (Object.keys(studentData).length > 0) {
          const nextCampusId =
            dto.campus_id !== undefined ? dto.campus_id : existing.campus_id;
          const nextClassId =
            dto.class_id !== undefined ? dto.class_id : existing.class_id;
          const nextSectionId =
            dto.section_id !== undefined ? dto.section_id : existing.section_id;
          const nextHouseId =
            dto.house_id !== undefined ? dto.house_id : existing.house_id;
          const nextGender =
            dto.gender !== undefined ? dto.gender : existing.gender;
          const nextStatus =
            (dto as any).status !== undefined
              ? (dto as any).status
              : existing.status;
          const countsTowardCapacity = nextStatus === StudentStatus.ENROLLED;

          if (
            this.allocation.shouldValidatePlacement({
              campusId: nextCampusId,
              classId: nextClassId,
              sectionId: nextSectionId,
            })
          ) {
            const target = {
              campusId: nextCampusId!,
              classId: nextClassId!,
              sectionId: nextSectionId!,
            };
            await this.allocation.acquireSectionLock(tx, target);
            await this.allocation.assertPlacementAllowed(
              target,
              {
                studentCc: cc,
                gender: nextGender,
                countsTowardCapacity,
              },
              tx,
            );
          }

          await tx.students.update({
            where: { cc },
            data: studentData as any,
          });

          if (
            studentData.photograph_url &&
            typeof studentData.photograph_url === 'string' &&
            studentData.photograph_url.trim() !== '' &&
            studentData.photograph_url !== existing.photograph_url
          ) {
            await tx.student_photo_history.create({
              data: {
                student_id: cc,
                url: studentData.photograph_url,
                photo_type: 'standard',
                uploaded_by: changedBy || 'staff',
                uploaded_at: new Date(),
              },
            });
          }

          const nextAcademicYear =
            (dto as any).academic_year !== undefined
              ? (dto as any).academic_year
              : existing.academic_year;
          const nextGrNumber =
            studentData.gr_number !== undefined
              ? (studentData.gr_number as string | null)
              : existing.gr_number;

          // TAFSD-567: only a change of placement opens a new period. Editing a
          // phone number used to close an ENROLLED or PROMOTED period and open a
          // "REASSIGNED" one. A GR change is written onto the open period below.
          const placementChanged =
            nextCampusId !== existing.campus_id ||
            nextClassId !== existing.class_id ||
            nextSectionId !== existing.section_id ||
            nextHouseId !== existing.house_id;

          if (placementChanged) {
            const changeType = this.progressionHistory.resolveChangeType({
              prior: {
                campus_id: existing.campus_id,
                class_id: existing.class_id,
                section_id: existing.section_id,
                house_id: existing.house_id,
              },
              next: {
                campusId: nextCampusId,
                classId: nextClassId,
                sectionId: nextSectionId,
                houseId: nextHouseId,
              },
              defaultType: 'REASSIGNED',
            });

            await this.progressionHistory.recordProgressionChange(tx, {
              studentCc: cc,
              campusId: nextCampusId,
              classId: nextClassId,
              sectionId: nextSectionId,
              houseId: nextHouseId,
              academicYear: nextAcademicYear,
              grNumber: nextGrNumber as string | null,
              changeType,
              changedBy,
            });
          }

          if (
            studentData.gr_number !== undefined &&
            studentData.gr_number !== existing.gr_number
          ) {
            await tx.student_progression_periods.updateMany({
              where: { student_cc: cc, valid_to: null },
              data: { gr_number: studentData.gr_number as string | null },
            });
          }
        }

        // 1b. Update discipline in student_admissions if provided
        if (discipline !== undefined) {
          const normDiscipline = typeof discipline === 'string' && discipline.trim() ? discipline.trim() : null;
          const latestAdmission = await tx.student_admissions.findFirst({
            where: { student_id: cc },
            orderBy: { application_date: 'desc' },
          });

          if (latestAdmission) {
            const oldDiscipline = latestAdmission.discipline ?? null;
            if (oldDiscipline !== normDiscipline) {
              await tx.student_admissions.update({
                where: { id: latestAdmission.id },
                data: { discipline: normDiscipline },
              });
              fieldChanges.push({
                entity_type: 'STUDENT',
                entity_id: String(cc),
                action: 'UPDATED',
                field: 'student.discipline',
                old_value: oldDiscipline,
                new_value: normDiscipline,
                student_id: cc,
              });
            }
          } else if (normDiscipline) {
            await tx.student_admissions.create({
              data: {
                student_id: cc,
                academic_system: (existing as any).classes?.academic_system || 'Secondary',
                requested_grade: (existing as any).classes?.description || '',
                discipline: normDiscipline,
              },
            });
            fieldChanges.push({
              entity_type: 'STUDENT',
              entity_id: String(cc),
              action: 'CREATED',
              field: 'student.discipline',
              old_value: null,
              new_value: normDiscipline,
              student_id: cc,
            });
          }
        }

        // Fetch all current guardian links to match in JS
        const allLinks = await tx.student_guardians.findMany({
          where: { student_id: cc },
        });

        const isFather = (rel: string) => {
          const r = (rel || '').trim().toUpperCase();
          return r === 'FATHER' || (r.includes('FATHER') && !r.includes('GRAND'));
        };
        const isMother = (rel: string) => {
          const r = (rel || '').trim().toUpperCase();
          return r === 'MOTHER' || (r.includes('MOTHER') && !r.includes('GRAND'));
        };

        // 2. Update/Create Father Info (diffs collected into same logGroup)
        if (father_name !== undefined || father_cnic !== undefined) {
          const fatherLink = allLinks.find(l => isFather(l.relationship));
          const fName = typeof father_name === 'string' ? father_name.trim().toUpperCase() : father_name;
          const fCnic = typeof father_cnic === 'string' ? father_cnic.trim() : father_cnic;
          const fCnicNormalized = (!fCnic || fCnic === 'NULL' || fCnic === 'XXXXX-XXXXXXX-X') ? null : fCnic;

          if (fatherLink) {
            const guardianUpdate: any = {};
            if (father_name !== undefined) guardianUpdate.full_name = fName;
            if (father_cnic !== undefined) guardianUpdate.cnic = fCnicNormalized;

            const existingFather = await tx.guardians.findUnique({ where: { id: fatherLink.guardian_id } });
            if (existingFather) {
              if (father_name !== undefined && String(existingFather.full_name ?? '') !== String(fName)) {
                shouldInvalidateUnpaidPdfs = true;
                fieldChanges.push({
                  entity_type: 'GUARDIAN',
                  entity_id: String(existingFather.id),
                  action: 'UPDATED',
                  field: 'guardian.full_name',
                  old_value: existingFather.full_name,
                  new_value: fName,
                  student_id: cc,
                });
              }
              if (father_cnic !== undefined && String(existingFather.cnic ?? '') !== String(fCnicNormalized ?? '')) {
                fieldChanges.push({
                  entity_type: 'GUARDIAN',
                  entity_id: String(existingFather.id),
                  action: 'UPDATED',
                  field: 'guardian.cnic',
                  old_value: existingFather.cnic,
                  new_value: fCnicNormalized,
                  student_id: cc,
                });
              }
            }

            await tx.guardians.update({
              where: { id: fatherLink.guardian_id },
              data: guardianUpdate,
            });
          } else if (father_name !== undefined || father_cnic !== undefined) {
            const guardianData: any = {
              full_name: fName || 'NOT PROVIDED',
              cnic: fCnicNormalized,
            };
            const guardian = guardianData.cnic
              ? await tx.guardians.upsert({
                where: { cnic: guardianData.cnic },
                update: { full_name: guardianData.full_name },
                create: guardianData,
              })
              : await tx.guardians.create({ data: guardianData });

            await tx.student_guardians.upsert({
              where: { student_id_guardian_id: { student_id: cc, guardian_id: guardian.id } },
              update: { relationship: 'FATHER' },
              create: { student_id: cc, guardian_id: guardian.id, relationship: 'FATHER' },
            });

            fieldChanges.push({
              entity_type: 'GUARDIAN',
              entity_id: String(guardian.id),
              action: 'CREATED',
              field: 'guardian.father',
              new_value: guardian.full_name,
              student_id: cc,
              note: `Created/linked Father guardian for student #${cc}`,
            });
            if (father_name !== undefined) shouldInvalidateUnpaidPdfs = true;
          }
        }

        // 3. Update/Create Mother Info
        if (mother_name !== undefined || mother_cnic !== undefined) {
          const motherLink = allLinks.find(l => isMother(l.relationship));
          const mName = typeof mother_name === 'string' ? mother_name.trim().toUpperCase() : mother_name;
          const mCnic = typeof mother_cnic === 'string' ? mother_cnic.trim() : mother_cnic;
          const mCnicNormalized = (!mCnic || mCnic === 'NULL' || mCnic === 'XXXXX-XXXXXXX-X') ? null : mCnic;

          if (motherLink) {
            const guardianUpdate: any = {};
            if (mother_name !== undefined) guardianUpdate.full_name = mName;
            if (mother_cnic !== undefined) guardianUpdate.cnic = mCnicNormalized;

            const existingMother = await tx.guardians.findUnique({ where: { id: motherLink.guardian_id } });
            if (existingMother) {
              if (mother_name !== undefined && String(existingMother.full_name ?? '') !== String(mName)) {
                fieldChanges.push({
                  entity_type: 'GUARDIAN',
                  entity_id: String(existingMother.id),
                  action: 'UPDATED',
                  field: 'guardian.full_name',
                  old_value: existingMother.full_name,
                  new_value: mName,
                  student_id: cc,
                });
              }
              if (mother_cnic !== undefined && String(existingMother.cnic ?? '') !== String(mCnicNormalized ?? '')) {
                fieldChanges.push({
                  entity_type: 'GUARDIAN',
                  entity_id: String(existingMother.id),
                  action: 'UPDATED',
                  field: 'guardian.cnic',
                  old_value: existingMother.cnic,
                  new_value: mCnicNormalized,
                  student_id: cc,
                });
              }
            }

            await tx.guardians.update({
              where: { id: motherLink.guardian_id },
              data: guardianUpdate,
            });
          } else if (mother_name !== undefined || mother_cnic !== undefined) {
            const guardianData: any = {
              full_name: mName || 'NOT PROVIDED',
              cnic: mCnicNormalized,
            };
            const guardian = guardianData.cnic
              ? await tx.guardians.upsert({
                where: { cnic: guardianData.cnic },
                update: { full_name: guardianData.full_name },
                create: guardianData,
              })
              : await tx.guardians.create({ data: guardianData });

            await tx.student_guardians.upsert({
              where: { student_id_guardian_id: { student_id: cc, guardian_id: guardian.id } },
              update: { relationship: 'MOTHER' },
              create: { student_id: cc, guardian_id: guardian.id, relationship: 'MOTHER' },
            });

            fieldChanges.push({
              entity_type: 'GUARDIAN',
              entity_id: String(guardian.id),
              action: 'CREATED',
              field: 'guardian.mother',
              new_value: guardian.full_name,
              student_id: cc,
              note: `Created/linked Mother guardian for student #${cc}`,
            });
          }
        }

        if (shouldInvalidateUnpaidPdfs) {
          await invalidateUnpaidVoucherPdfs(tx, [cc]);
        }
      });

      if (fieldChanges.length > 0) {
        const name = studentDisplayName ?? `CC ${cc}`;
        void this.auditLogs.logGroup(
          {
            entity_type: 'STUDENT',
            entity_id: String(cc),
            action: 'UPDATED',
            changed_by: changedBy,
            student_id: cc,
            note: `Student #${cc} (${name}) updated — ${fieldChanges.length} change(s).`,
          },
          fieldChanges,
        );
      }
    } catch (e: any) {
      if (e?.code === 'P2025')
        throw new NotFoundException(`Student #${cc} not found`);
      throw e;
    }

    // Return the updated spreadsheet row — guardian tree excluded for auto-save speed
    return this.fetchStudentRow(cc);
  }

  // Lightweight re-fetch for auto-save responses (no guardian tree loaded)
  private async fetchStudentRow(cc: number) {
    const s = await this.prisma.students.findUnique({
      where: { cc },
      select: {
        cc: true,
        gr_number: true,
        full_name: true,
        dob: true,
        gender: true,
        nationality: true,
        religion: true,
        status: true,
        whatsapp_number: true,
        whatsapp_country_code: true,
        primary_phone: true,
        primary_phone_country_code: true,
        email: true,
        campus_id: true,
        class_id: true,
        section_id: true,
        house_id: true,
        ...BENEFIT_SELECT,
        fee_start_term: true,
        graduated_from_class_id: true,
        admission_age_years: true,
        academic_year: true,
        place_of_birth: true,
        country: true,
        province: true,
        city: true,
        physical_impairment: true,
        consent_publicity: true,
        identification_marks: true,
        medical_info: true,
        interests: true,
        photograph_url: true,
        campuses: { select: { campus_name: true, campus_code: true } },
        classes: { select: { description: true, class_code: true } },
        graduated_from_class: { select: { id: true, description: true, class_code: true } },
        sections: { select: { description: true } },
        houses: { select: { house_name: true } },
        student_guardians: {
          select: {
            relationship: true,
            guardians: { select: { full_name: true, cnic: true } }
          }
        },
        student_admissions: {
          orderBy: { application_date: 'desc' },
          take: 1,
        },
      },
    });
    return s ? this.flattenStudent(s) : null;
  }

  // ─── Guardians ────────────────────────────────────────────────────────────

  async updateFamilyAddress(studentCc: number, dto: UpdateFamilyAddressDto, changedBy: string, user?: IJwtStaffPayload) {
    const { bulk_sync } = dto;
    // TAFSD-562: the address columns only. The body used to go straight into
    // guardians.updateMany, so `full_name`, `cnic` or `deleted_at` rewrote the
    // parents. (The route also validates the body against the DTO now.)
    const addressData: Prisma.guardiansUpdateManyMutationInput = {
      house_appt_name: dto.house_appt_name,
      area_block: dto.area_block,
      city: dto.city,
      postal_code: dto.postal_code,
      province: dto.province,
      country: dto.country,
      work_phone: dto.work_phone,
    };

    // Find the current student's links
    const currentLinks = await this.prisma.student_guardians.findMany({
      where: { student_id: studentCc },
      select: { guardian_id: true }
    });
    const currentGuardianIds = currentLinks.map(l => l.guardian_id);

    const student = await this.prisma.students.findUnique({
      where: { cc: studentCc },
      select: { family_id: true }
    });
    const familyId = student?.family_id;

    // Logged once the change is made, not before anything was checked.
    const logChange = () =>
      this.auditLogs.log({
        entity_type: 'FAMILY',
        entity_id: familyId ? String(familyId) : String(studentCc),
        action: 'UPDATED',
        field: 'family.address',
        new_value: `Updated address to: ${dto.house_appt_name || ''}, ${dto.city || ''}`,
        changed_by: changedBy,
        student_id: studentCc,
        note: bulk_sync ? 'Bulk synced to all family members' : 'Individual update',
      });

    if (bulk_sync) {
      if (!familyId) return { success: false, message: 'No family found for bulk sync' };
      // TAFSD-562: only the guardians of siblings the caller can see; a sibling
      // at another campus is outside their scope, and so are guardians linked
      // only to them.
      const inScope = user && !this.scope.isExempt(user) ? this.scope.whereForStudents(user) : {};
      const result = await this.prisma.$transaction(async (tx) => {
        await tx.families.update({
          where: { id: familyId },
          data: { home_phone: dto.work_phone }
        });

        const familyLinks = await tx.student_guardians.findMany({
          where: {
            students: { family_id: familyId, ...inScope }
          },
          select: { guardian_id: true }
        });
        const uniqueIds = [...new Set(familyLinks.map(l => l.guardian_id))];

        if (uniqueIds.length > 0) {
          await tx.guardians.updateMany({
            where: { id: { in: uniqueIds } },
            data: addressData
          });
        }
        return { success: true, count: uniqueIds.length, target: 'household' };
      });
      await logChange();
      return result;
    }

    // Default or Fallback: Only update guardians of this specific student
    if (currentGuardianIds.length > 0) {
      await this.prisma.guardians.updateMany({
        where: { id: { in: currentGuardianIds } },
        data: addressData
      });
    }
    await logChange();
    return { success: true, count: currentGuardianIds.length, target: 'individual' };
  }

  async getStudentGuardians(studentCc: number) {
    await this.assertStudentExists(studentCc);

    let links = await this.prisma.student_guardians.findMany({
      where: { student_id: studentCc },
      include: { guardians: true },
      orderBy: { guardian_id: 'asc' },
    });

    // Inheritance fallback: if no direct links, check family siblings
    if (links.length === 0) {
      const student = await this.prisma.students.findUnique({
        where: { cc: studentCc },
        select: { family_id: true },
      });

      if (student?.family_id) {
        links = await this.prisma.student_guardians.findMany({
          where: { students: { family_id: student.family_id } },
          include: { guardians: true },
          orderBy: { guardian_id: 'asc' },
        });
        // Deduplicate guardians by CNIC or Name to avoid repeats from duplicates in DB
        const seen = new Set();
        links = links.filter(link => {
          const key = link.guardians?.cnic || `${link.relationship}:${link.guardians?.full_name}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
    }

    return links.map((link) => ({
      guardian_id: link.guardian_id,
      relationship: link.relationship,
      is_primary_contact: link.is_primary_contact,
      is_emergency_contact: link.is_emergency_contact,
      ...(link.guardians || {}),
      dob: link.guardians ? this.formatDateToFrontend(link.guardians.dob) : null,
    }));
  }

  async addGuardianToStudent(studentCc: number, dto: CreateGuardianDto, changedBy: string, user?: IJwtStaffPayload) {
    await this.assertStudentExists(studentCc);

    const { relationship, is_primary_contact = false, is_emergency_contact = false, ...guardianFields } = dto;

    // Convert dob string to Date if present
    const guardianData: any = { ...guardianFields };
    if (guardianData.full_name && typeof guardianData.full_name === 'string') {
      guardianData.full_name = guardianData.full_name.trim().toUpperCase();
    }
    if (guardianFields.email && !guardianFields.email_address) {
      guardianData.email_address = guardianFields.email;
      delete (guardianData as any).email;
    }
    if (guardianFields.dob) {
      guardianData.dob = this.parseDateFromFrontend(guardianFields.dob);
    }

    // Upsert by CNIC to prevent duplicates; create new if no CNIC provided.
    const isAddressEmpty = !guardianData.house_appt_name && !guardianData.city;

    if (isAddressEmpty) {
        // Try to inherit from family
        const student = await this.prisma.students.findUnique({
            where: { cc: studentCc },
            select: { family_id: true }
        });
        if (student?.family_id) {
            const familyMember = await this.prisma.student_guardians.findFirst({
                where: { students: { family_id: student.family_id } },
                include: { guardians: true }
            });
            if (familyMember?.guardians) {
                const g = familyMember.guardians;
                guardianData.house_appt_name = g.house_appt_name;
                guardianData.area_block = g.area_block;
                guardianData.city = g.city;
                guardianData.postal_code = g.postal_code;
                guardianData.province = g.province;
                guardianData.country = g.country;
                guardianData.work_phone = g.work_phone;
            }
        }
    }

    // TAFSD-564: a CNIC already registered links that guardian (as before), but
    // only one the caller can see. A parent of students outside their scope
    // isn't linked, and so revealed, silently: an administrator links them.
    if (guardianData.cnic && user) {
      const existing = await this.prisma.guardians.findUnique({ where: { cnic: guardianData.cnic as string }, select: { id: true } });
      if (existing && !(await this.canSeeGuardian(user, existing.id))) {
        throw new ConflictException(
          'A guardian with this CNIC is already registered to students outside your access. Ask an administrator to link them.',
        );
      }
    }

    const guardian = guardianData.cnic
      ? await this.prisma.guardians.upsert({
        where: { cnic: guardianData.cnic as string },
        update: {},
        create: guardianData,
      })
      : await this.prisma.guardians.create({ data: guardianData });

    // Link to student — upsert handles re-adds without a duplicate key error
    const joinData = { relationship, is_primary_contact, is_emergency_contact };
    await this.prisma.student_guardians.upsert({
      where: {
        student_id_guardian_id: { student_id: studentCc, guardian_id: guardian.id },
      },
      update: joinData,
      create: { student_id: studentCc, guardian_id: guardian.id, ...joinData },
    });

    await this.auditLogs.log({
      entity_type: 'GUARDIAN',
      entity_id: String(guardian.id),
      action: 'CREATED',
      changed_by: changedBy,
      student_id: studentCc,
      note: `Added/linked guardian (${relationship}) to student #${studentCc}`,
    });

    return {
      guardian_id: guardian.id,
      relationship,
      is_primary_contact,
      is_emergency_contact,
      ...guardian,
      dob: this.formatDateToFrontend(guardian.dob),
    };
  }

  async linkExistingGuardian(studentCc: number, dto: LinkExistingGuardianDto, changedBy: string, user?: IJwtStaffPayload) {
    await this.assertStudentExists(studentCc);

    const { guardian_id, relationship, is_primary_contact = false, is_emergency_contact = false } = dto;

    // TAFSD-564: only a live guardian the caller can already see. Linking used
    // to accept any id, out of scope or soft-deleted, and so reveal it.
    const guardian = await this.prisma.guardians.findUnique({ where: { id: guardian_id } });
    if (!guardian || guardian.deleted_at || (user && !(await this.canSeeGuardian(user, guardian_id)))) {
      throw new NotFoundException(`Guardian #${guardian_id} not found`);
    }

    const joinData = { relationship, is_primary_contact, is_emergency_contact };

    const link = await this.prisma.student_guardians.upsert({
      where: {
        student_id_guardian_id: { student_id: studentCc, guardian_id },
      },
      update: joinData,
      create: { student_id: studentCc, guardian_id, ...joinData },
      include: { guardians: true },
    });

    await this.auditLogs.log({
      entity_type: 'GUARDIAN',
      entity_id: String(guardian_id),
      action: 'UPDATED',
      changed_by: changedBy,
      student_id: studentCc,
      note: `Linked existing guardian #${guardian_id} (${relationship}) to student #${studentCc}`,
    });

    return {
      guardian_id: link.guardian_id,
      relationship: link.relationship,
      is_primary_contact: link.is_primary_contact,
      is_emergency_contact: link.is_emergency_contact,
      ...link.guardians,
      dob: this.formatDateToFrontend(link.guardians.dob),
    };
  }

  /**
   * Unique households linked to a guardian via student_guardians → students → families.
   * Used by staff guardian search so the UI can show / open the associated family.
   */
  private async familiesForGuardian(
    guardianId: number,
    user?: IJwtStaffPayload,
  ): Promise<Array<{ id: number; household_name: string | null }>> {
    const studentFilter =
      user && !this.scope.isUnrestricted(user)
        ? { deleted_at: null, ...this.scope.whereForStudents(user) }
        : { deleted_at: null };

    const links = await this.prisma.student_guardians.findMany({
      where: {
        guardian_id: guardianId,
        students: studentFilter,
      },
      select: {
        students: {
          select: {
            families: {
              select: { id: true, household_name: true },
            },
          },
        },
      },
    });

    const byId = new Map<number, { id: number; household_name: string | null }>();
    for (const link of links) {
      const family = link.students?.families;
      if (family?.id != null && !byId.has(family.id)) {
        byId.set(family.id, {
          id: family.id,
          household_name: family.household_name ?? null,
        });
      }
    }
    return Array.from(byId.values());
  }

  async getGuardian(id: number, user?: IJwtStaffPayload) {
    const guardian = await this.prisma.guardians.findUnique({ where: { id } });
    if (!guardian || guardian.deleted_at) throw new NotFoundException(`Guardian #${id} not found`);
    const families = await this.familiesForGuardian(guardian.id, user);
    return {
      ...guardian,
      dob: this.formatDateToFrontend(guardian.dob),
      families,
    };
  }
  async updateGuardian(id: number, dto: UpdateGuardianDto, changedBy: string) {
    const existing = await this.prisma.guardians.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException(`Guardian #${id} not found`);

    const { dob, cnic, full_name, ...rest } = dto;
    const data: Record<string, unknown> = {
      ...rest,
    };

    if (full_name !== undefined) {
      data.full_name = typeof full_name === 'string' ? full_name.trim().toUpperCase() : full_name;
    }

    if (cnic !== undefined) {
      data.cnic = (cnic && cnic !== "N/A") ? cnic : null;
      if (data.cnic) {
        const conflict = await this.prisma.guardians.findUnique({
          where: { cnic: data.cnic as string },
          include: {
            student_guardians: {
              include: {
                students: { select: { cc: true, gr_number: true, full_name: true } },
              },
            },
          },
        });
        if (conflict && conflict.id !== id) {
          if (
            conflict.student_guardians.length === 0 &&
            (!conflict.full_name || conflict.full_name === 'UNKNOWN' || conflict.full_name === 'N/A')
          ) {
            await this.prisma.guardians.delete({ where: { id: conflict.id } });
          } else {
            const linked = conflict.student_guardians
              .map((sg) => `${sg.students.full_name} (${sg.students.gr_number ?? sg.student_id})`)
              .join(', ');
            throw new ConflictException(
              `CNIC ${data.cnic} is already registered to guardian #${conflict.id} (${conflict.full_name || 'No name'})${linked ? ` linked to ${linked}` : ''}.`,
            );
          }
        }
      }
    }

    if (dto.email && !dto.email_address) {
      data.email_address = dto.email;
      delete data.email;
    }
    if (dob !== undefined) {
      data.dob = dob ? this.parseDateFromFrontend(dob as string) : null;
    }

    this.omitUndefined(data);

    // Log changes
    const TRACKED_GUARDIAN_FIELDS = [
      'full_name', 'primary_phone', 'whatsapp_number', 'cnic', 'email_address',
      'occupation', 'organization', 'house_appt_name', 'city', 'province', 'country'
    ];

    const links = await this.prisma.student_guardians.findMany({
      where: { guardian_id: id },
      select: { student_id: true, relationship: true },
    });

    for (const field of TRACKED_GUARDIAN_FIELDS) {
      const newValKey = field === 'email_address' && dto.email !== undefined ? 'email' : field;
      let newRaw = (dto as any)[newValKey];
      if (field === 'cnic' && cnic !== undefined) {
        newRaw = (cnic && cnic !== "N/A") ? cnic : null;
      }
      const oldRaw = (existing as any)[field];

      if (newRaw !== undefined && String(oldRaw ?? '') !== String(newRaw ?? '')) {
        const logData = {
          entity_type: 'GUARDIAN',
          entity_id: String(id),
          action: 'UPDATED',
          field: `guardian.${field}`,
          old_value: oldRaw ? String(oldRaw) : null,
          new_value: newRaw ? String(newRaw) : null,
          changed_by: changedBy,
        };

        if (links.length > 0) {
          for (const link of links) {
            await this.auditLogs.log({
              ...logData,
              student_id: link.student_id,
            });
          }
        } else {
          await this.auditLogs.log(logData);
        }
      }
    }

    // Diff DOB
    if (dob !== undefined) {
      const oldDob = existing.dob;
      const newDob = dob ? this.parseDateFromFrontend(dob as string) : null;
      if (oldDob?.getTime() !== newDob?.getTime()) {
        const logData = {
          entity_type: 'GUARDIAN',
          entity_id: String(id),
          action: 'UPDATED',
          field: 'guardian.dob',
          old_value: oldDob ? this.formatDateToFrontend(oldDob) : null,
          new_value: dob as string || null,
          changed_by: changedBy,
        };

        if (links.length > 0) {
          for (const link of links) {
            await this.auditLogs.log({
              ...logData,
              student_id: link.student_id,
            });
          }
        } else {
          await this.auditLogs.log(logData);
        }
      }
    }

    try {
      const guardian = await this.prisma.guardians.update({
        where: { id },
        data: data as any,
      });

      const nameChanged =
        dto.full_name !== undefined &&
        String(existing.full_name ?? '') !== String(dto.full_name ?? '');
      if (nameChanged) {
        await invalidateUnpaidVoucherPdfs(
          this.prisma,
          links
            .filter((l) => isFatherRelationship(l.relationship))
            .map((l) => l.student_id),
        );
      }

      return {
        ...guardian,
        dob: this.formatDateToFrontend(guardian.dob),
      };
    } catch (e: any) {
      if (e?.code === 'P2025') throw new NotFoundException(`Guardian #${id} not found`);
      if (e?.code === 'P2002') throw new ConflictException(`CNIC ${data.cnic} is already registered to another guardian`);
      throw e;
    }
  }

  async getGuardianByNic(nic: string, user?: IJwtStaffPayload) {
    const guardian = await this.prisma.guardians.findUnique({
      where: { cnic: nic },
    });
    if (!guardian || guardian.deleted_at) return null;
    // TAFSD-564: a parent of students outside the caller's scope is "not found":
    // the full record (phones, address, families) used to come back for any CNIC.
    if (user && !(await this.canSeeGuardian(user, guardian.id))) return null;
    const families = await this.familiesForGuardian(guardian.id, user);
    return {
      ...guardian,
      dob: this.formatDateToFrontend(guardian.dob),
      families,
    };
  }

  /**
   * Soft-delete a standalone guardian. Refuses if still linked to any students —
   * unlink those first. Clears CNIC so the unique constraint can be reused.
   */
  async deleteGuardian(id: number, changedBy: string) {
    const guardian = await this.prisma.guardians.findUnique({
      where: { id },
      select: {
        id: true,
        full_name: true,
        cnic: true,
        deleted_at: true,
        _count: { select: { student_guardians: true } },
      },
    });
    if (!guardian || guardian.deleted_at) {
      throw new NotFoundException(`Guardian #${id} not found`);
    }
    if (guardian._count.student_guardians > 0) {
      throw new BadRequestException(
        `Guardian #${id} is still linked to ${guardian._count.student_guardians} student(s). Unlink them first.`,
      );
    }

    await this.prisma.guardians.update({
      where: { id },
      data: {
        deleted_at: new Date(),
        // Free the unique CNIC slot so a new guardian can be created with the same NIC.
        cnic: null,
      },
    });

    await this.auditLogs.log({
      entity_type: 'GUARDIAN',
      entity_id: String(id),
      action: 'DELETED',
      changed_by: changedBy,
      note: `Deleted guardian #${id} (${guardian.full_name || 'unnamed'}${guardian.cnic ? `, CNIC ${guardian.cnic}` : ''}).`,
    });

    return { deleted: true, id };
  }

  async updateGuardianRelationship(
    studentCc: number,
    guardianId: number,
    dto: UpdateGuardianRelationshipDto,
    changedBy: string,
  ) {
    const { relationship, is_primary_contact, is_emergency_contact, dob, ...guardianFields } = dto;

    const relationshipData: Prisma.student_guardiansUpdateInput = {};
    if (relationship !== undefined) relationshipData.relationship = relationship;
    if (is_primary_contact !== undefined) relationshipData.is_primary_contact = is_primary_contact;
    if (is_emergency_contact !== undefined) relationshipData.is_emergency_contact = is_emergency_contact;

    const guardianData: Record<string, any> = { ...guardianFields };
    if (guardianData.full_name && typeof guardianData.full_name === 'string') {
      guardianData.full_name = guardianData.full_name.trim().toUpperCase();
    }
    if (dto.email && !dto.email_address) {
      guardianData.email_address = dto.email;
      delete guardianData.email;
    }
    if (dob !== undefined) {
      guardianData.dob = dob ? this.parseDateFromFrontend(dob as string) : null;
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const existingLink = await tx.student_guardians.findUnique({
          where: {
            student_id_guardian_id: {
              student_id: studentCc,
              guardian_id: guardianId,
            },
          },
          include: { guardians: true },
        });
        if (!existingLink) {
          throw new NotFoundException(`No link between student #${studentCc} and guardian #${guardianId}`);
        }

        // Log relationship field changes
        const relationshipFields = ['relationship', 'is_primary_contact', 'is_emergency_contact'];
        for (const field of relationshipFields) {
          const newVal = (dto as any)[field];
          const oldVal = (existingLink as any)[field];
          if (newVal !== undefined && String(oldVal ?? '') !== String(newVal ?? '')) {
            await this.auditLogs.log({
              entity_type: 'GUARDIAN',
              entity_id: String(guardianId),
              action: 'UPDATED',
              field: `guardian.${field}`,
              old_value: oldVal !== null && oldVal !== undefined ? String(oldVal) : null,
              new_value: newVal !== null && newVal !== undefined ? String(newVal) : null,
              changed_by: changedBy,
              student_id: studentCc,
            });
          }
        }

        // Log guardian personal field changes
        const TRACKED_GUARDIAN_FIELDS = [
          'full_name', 'primary_phone', 'whatsapp_number', 'cnic', 'email_address',
          'occupation', 'organization', 'house_appt_name', 'city', 'province', 'country'
        ];

        for (const field of TRACKED_GUARDIAN_FIELDS) {
          const newValKey = field === 'email_address' && dto.email !== undefined ? 'email' : field;
          const newVal = (dto as any)[newValKey];
          const oldVal = (existingLink.guardians as any)[field];

          if (newVal !== undefined && String(oldVal ?? '') !== String(newVal ?? '')) {
            await this.auditLogs.log({
              entity_type: 'GUARDIAN',
              entity_id: String(guardianId),
              action: 'UPDATED',
              field: `guardian.${field}`,
              old_value: oldVal ? String(oldVal) : null,
              new_value: newVal ? String(newVal) : null,
              changed_by: changedBy,
              student_id: studentCc,
            });
          }
        }

        // Diff DOB
        if (dob !== undefined) {
          const oldDob = existingLink.guardians.dob;
          const newDob = dob ? this.parseDateFromFrontend(dob as string) : null;
          if (oldDob?.getTime() !== newDob?.getTime()) {
            await this.auditLogs.log({
              entity_type: 'GUARDIAN',
              entity_id: String(guardianId),
              action: 'UPDATED',
              field: 'guardian.dob',
              old_value: oldDob ? this.formatDateToFrontend(oldDob) : null,
              new_value: dob as string || null,
              changed_by: changedBy,
              student_id: studentCc,
            });
          }
        }

        // 1. Update relationship if any field provided
        if (Object.keys(relationshipData).length > 0) {
          await tx.student_guardians.update({
            where: {
              student_id_guardian_id: {
                student_id: studentCc,
                guardian_id: guardianId,
              },
            },
            data: relationshipData,
          });
        }

        // 2. Update guardian personal details if any field provided
        if (Object.keys(guardianData).length > 0) {
          await tx.guardians.update({
            where: { id: guardianId },
            data: guardianData,
          });
        }

        // Return combined view
        const link = await tx.student_guardians.findUnique({
          where: {
            student_id_guardian_id: {
              student_id: studentCc,
              guardian_id: guardianId,
            },
          },
          include: { guardians: true },
        });

        if (!link) throw new NotFoundException(`Link not found after update`);

        return {
          guardian_id: link.guardian_id,
          relationship: link.relationship,
          is_primary_contact: link.is_primary_contact,
          is_emergency_contact: link.is_emergency_contact,
          ...link.guardians,
          dob: this.formatDateToFrontend(link.guardians.dob),
        };
      });
    } catch (e: any) {
      if (e?.code === 'P2025' || e instanceof NotFoundException) {
        throw new NotFoundException(
          `No link between student #${studentCc} and guardian #${guardianId}`,
        );
      }
      throw e;
    }
  }

  async removeGuardianFromStudent(studentCc: number, guardianId: number, changedBy: string) {
    try {
      await this.prisma.student_guardians.delete({
        where: {
          student_id_guardian_id: {
            student_id: studentCc,
            guardian_id: guardianId,
          },
        },
      });

      await this.auditLogs.log({
        entity_type: 'GUARDIAN',
        entity_id: String(guardianId),
        action: 'DELETED',
        changed_by: changedBy,
        student_id: studentCc,
        note: `Unlinked guardian #${guardianId} from student #${studentCc}`,
      });
    } catch (e: any) {
      if (e?.code === 'P2025') {
        throw new NotFoundException(
          `No link between student #${studentCc} and guardian #${guardianId}`,
        );
      }
      throw e;
    }
  }

  // ─── Private helpers ──────────────────────────────────────────────────────

  private async assertStudentExists(cc: number) {
    const s = await this.prisma.students.findUnique({
      where: { cc },
      select: { cc: true, deleted_at: true },
    });
    if (!s || s.deleted_at) throw new NotFoundException(`Student #${cc} not found`);
  }

  private flattenStudent(s: any) {
    const admission = s.student_admissions?.[0];
    const guardians = s.student_guardians || [];

    const isFather = (rel: string) => {
      const r = (rel || '').trim().toUpperCase();
      return r === 'FATHER' || (r.includes('FATHER') && !r.includes('GRAND'));
    };

    const isMother = (rel: string) => {
      const r = (rel || '').trim().toUpperCase();
      return r === 'MOTHER' || (r.includes('MOTHER') && !r.includes('GRAND'));
    };

    const fatherLink = guardians.find((g: any) => isFather(g.relationship));
    const motherLink = guardians.find((g: any) => isMother(g.relationship));

    return {
      cc: s.cc,
      gr_number: s.gr_number,
      cnic: s.cnic,
      full_name: s.full_name,
      dob: s.dob,
      gender: s.gender,
      nationality: s.nationality,
      religion: s.religion,
      status: s.status,
      whatsapp_number: s.whatsapp_number,
      whatsapp_country_code: s.whatsapp_country_code,
      primary_phone: s.primary_phone,
      primary_phone_country_code: s.primary_phone_country_code,
      email: s.email,
      place_of_birth: s.place_of_birth,
      campus_id: s.campus_id,
      campus_name: s.campuses?.campus_name ?? null,
      campus_code: s.campuses?.campus_code ?? null,
      class_id: s.class_id,
      class_name: s.classes?.description ?? null,
      class_code: s.classes?.class_code ?? null,
      section_id: s.section_id,
      section_name: s.sections?.description ?? null,
      house_id: s.house_id,
      house_name: s.houses?.house_name ?? null,
      admission_age_years: s.admission_age_years,
      country: s.country,
      province: s.province,
      city: s.city,
      physical_impairment: s.physical_impairment,
      consent_publicity: s.consent_publicity,
      identification_marks: s.identification_marks,
      medical_info: s.medical_info,
      interests: s.interests,
      photograph_url: s.photograph_url,
      requested_grade: admission?.requested_grade ?? null,
      academic_system: admission?.academic_system ?? null,
      academic_year: s.academic_year ?? admission?.academic_year ?? null,
      discipline: (s.student_admissions || []).find((a: any) => a.discipline?.trim())?.discipline ?? admission?.discipline ?? null,
      family_id: s.family_id,
      home_phone: s.families?.home_phone || s.home_phone || null,
      household_name: s.families?.household_name ?? null,
      father_name: fatherLink?.guardians?.full_name ?? null,
      father_cnic: fatherLink?.guardians?.cnic ?? null,
      mother_name: motherLink?.guardians?.full_name ?? null,
      mother_cnic: motherLink?.guardians?.cnic ?? null,
      ...flattenBenefits(s),
      fee_start_term: s.fee_start_term,
      graduated_from_class_id: s.graduated_from_class_id,
      graduated_from_class: s.graduated_from_class ? {
        id: s.graduated_from_class.id,
        description: s.graduated_from_class.description,
        class_code: s.graduated_from_class.class_code
      } : null,
    };
  }

  async getStudentPhotoHistory(
    cc: number,
    currentPhoto?: string | null,
    fallbackDate?: Date | null,
  ): Promise<{
    first_photo_url: string | null;
    first_photo_date: string | null;
    latest_photo_url: string | null;
    latest_photo_date: string | null;
  }> {
    const rows = await this.prisma.student_photo_history.findMany({
      where: { student_id: cc, photo_type: 'standard' },
      orderBy: { uploaded_at: 'asc' },
    });

    if (rows.length > 0) {
      const first = rows[0];
      const latest = rows[rows.length - 1];
      return {
        first_photo_url: first.url,
        first_photo_date: first.uploaded_at ? first.uploaded_at.toISOString().slice(0, 10) : null,
        latest_photo_url: latest.url,
        latest_photo_date: latest.uploaded_at ? latest.uploaded_at.toISOString().slice(0, 10) : null,
      };
    }

    if (currentPhoto) {
      const d = fallbackDate ? fallbackDate.toISOString().slice(0, 10) : null;
      return {
        first_photo_url: currentPhoto,
        first_photo_date: d,
        latest_photo_url: currentPhoto,
        latest_photo_date: d,
      };
    }

    return {
      first_photo_url: null,
      first_photo_date: null,
      latest_photo_url: null,
      latest_photo_date: null,
    };
  }

  async listStudentPhotoHistory(cc: number) {
    const rows = await this.prisma.student_photo_history.findMany({
      where: { student_id: cc },
      orderBy: { uploaded_at: 'asc' },
    });

    if (rows.length === 0) {
      const student = await this.prisma.students.findUnique({
        where: { cc },
        select: { cc: true, photograph_url: true, doa: true, created_at: true },
      });
      if (student?.photograph_url) {
        return [
          {
            id: 0,
            student_id: cc,
            url: student.photograph_url,
            photo_type: 'standard',
            uploaded_by: 'system_backfill',
            uploaded_at: student.doa || student.created_at || new Date(),
          },
        ];
      }
    }

    return rows;
  }

  private flattenStudentFull(s: any, photoHistory?: any) {
    const admission = s.student_admissions?.[0];
    const actionLogs = this.buildStudentActionLogs(s);
    return {
      cc: s.cc,
      gr_number: s.gr_number,
      cnic: s.cnic,
      full_name: s.full_name,
      dob: s.dob,
      gender: s.gender,
      nationality: s.nationality,
      religion: s.religion,
      place_of_birth: s.place_of_birth ?? null,
      status: s.status,
      whatsapp_number: s.whatsapp_number,
      whatsapp_country_code: s.whatsapp_country_code,
      primary_phone: s.primary_phone,
      primary_phone_country_code: s.primary_phone_country_code,
      email: s.email,
      campus_id: s.campus_id,
      campus_name: s.campuses?.campus_name ?? null,
      campus_code: s.campuses?.campus_code ?? null,
      class_id: s.class_id,
      class_name: s.classes?.description ?? null,
      class_code: s.classes?.class_code ?? null,
      section_id: s.section_id,
      section_name: s.sections?.description ?? null,
      house_id: s.house_id,
      house_name: s.houses?.house_name ?? null,
      house_color: s.houses?.house_color ?? null,
      admission_age_years: s.admission_age_years,
      country: s.country,
      province: s.province,
      city: s.city,
      physical_impairment: s.physical_impairment,
      consent_publicity: s.consent_publicity,
      identification_marks: s.identification_marks,
      medical_info: s.medical_info,
      interests: s.interests,
      photograph_url: s.photograph_url,
      // TAFSD-527: still on the admission photo, needs one in school uniform.
      uniform_photo_pending: s.uniform_photo_pending ?? false,
      first_photo_url: photoHistory?.first_photo_url ?? s.photograph_url ?? null,
      first_photo_date: photoHistory?.first_photo_date ?? null,
      latest_photo_url: photoHistory?.latest_photo_url ?? s.photograph_url ?? null,
      latest_photo_date: photoHistory?.latest_photo_date ?? null,
      school_heading: schoolHeadingForClass({
        class_id: s.class_id,
        class_name: s.classes?.description,
        class_code: s.classes?.class_code,
        academic_system: admission?.academic_system ?? s.academic_system,
      }),
      // Latest for backward compat
      requested_grade: admission?.requested_grade ?? null,
      academic_system: admission?.academic_system ?? null,
      academic_year: s.academic_year ?? admission?.academic_year ?? null,
      discipline: (s.student_admissions || []).find((a: any) => a.discipline?.trim())?.discipline ?? admission?.discipline ?? null,
      // All sub-tables
      has_transfer: !!s.has_transfer,
      has_quick_admission_slip: s.quick_admission_meta != null,
      admissions: s.student_admissions ?? [],
      activities: s.student_activities ?? [],
      languages: s.student_languages ?? [],
      previous_schools: s.student_previous_schools ?? [],
      alevel_details: s.student_alevel_details?.details ?? null,
      action_logs: actionLogs,
      guardians: s.student_guardians?.map((link: any) => ({
        guardian_id: link.guardian_id,
        relationship: link.relationship,
        is_primary_contact: link.is_primary_contact,
        is_emergency_contact: link.is_emergency_contact,
        ...(link.guardians || {}),
        dob: link.guardians ? this.formatDateToFrontend(link.guardians.dob) : null,
      })) ?? [],
      date_of_admission: s.doa,
      family_id: s.family_id,
      home_phone: s.families?.home_phone || s.home_phone || null,
      household_name: s.families?.household_name ?? null,
      families: s.families ? {
        id: s.families.id,
        household_name: s.families.household_name,
        legacy_pid: s.families.legacy_pid,
        home_phone: s.families.home_phone,
        students: s.families.students || []
      } : null,
      siblings: (s.families?.students || [])
        .filter((sib: any) => sib.cc !== s.cc)
        .map((sib: any) => ({
          id: sib.cc,
          cc: sib.cc,
          full_name: sib.full_name,
          cc_number: sib.cc,
          gr_number: sib.gr_number,
          grade: sib.classes
            ? `${sib.classes.description}${sib.sections ? ` (${sib.sections.description})` : ''}`
            : sib.student_admissions?.[0]?.requested_grade,
          class_name: sib.classes?.description ?? null,
          section_name: sib.sections?.description ?? null,
          campus_name: sib.campuses?.campus_name ?? null,
          photograph_url: sib.photograph_url ?? null,
          status: sib.status,
          father_name: sib.student_guardians?.find((sg: any) => {
            const r = (sg.relationship || '').trim().toUpperCase();
            return r === 'FATHER' || (r.includes('FATHER') && !r.includes('GRAND'));
          })?.guardians?.full_name ?? null,
        })),
      ...flattenBenefits(s),
      fee_start_term: s.fee_start_term,
      graduated_from_class_id: s.graduated_from_class_id,
      graduated_from_class: s.graduated_from_class,
    };
  }

  /**
   * Application history should not show promote-created admissions (progression is SOT).
   * Keeps: earliest row, readmissions, transfer-linked rows, and manual rows (empty grade).
   * Drops: non-earliest rows that match PROMOTED academic years, or look like auto promote
   * rows (class description in requested_grade) when the student was never transferred.
   */
  private excludePromotionPollutionAdmissions(
    admissions: any[],
    opts: { promotedYears: Set<string>; hasTransferEvidence: boolean },
  ): any[] {
    if (!admissions?.length) return admissions ?? [];

    const sortedAsc = [...admissions].sort((a: any, b: any) => {
      const at = a?.application_date ? new Date(a.application_date).getTime() : 0;
      const bt = b?.application_date ? new Date(b.application_date).getTime() : 0;
      if (at !== bt) return at - bt;
      return (a?.id ?? 0) - (b?.id ?? 0);
    });
    const earliestId = sortedAsc[0]?.id;
    const earliestYear = String(sortedAsc[0]?.academic_year || '');
    const fullAy = /^\d{4}-\d{4}$/;

    return admissions.filter((a: any) => {
      if (a?.id === earliestId) return true;
      if (a?.is_readmission) return true;
      if (a?.transfer_order_url) return true;

      const year = a?.academic_year ? String(a.academic_year) : '';
      if (year && opts.promotedYears.has(year)) return false;

      // Old promote path wrote requested_grade = class description (not empty).
      // Manual "Add Record" posts requested_grade: "".
      const grade = (a?.requested_grade ?? '').toString().trim();
      if (grade && !opts.hasTransferEvidence) return false;

      // Common legacy pattern: original year "2026", promote wrote "2026-2027".
      if (
        year &&
        fullAy.test(year) &&
        earliestYear &&
        !fullAy.test(earliestYear) &&
        !opts.hasTransferEvidence
      ) {
        return false;
      }

      return true;
    });
  }

  private buildStudentActionLogs(s: any) {
    const logs: Array<{
      id: string;
      type: string;
      title: string;
      description?: string | null;
      occurred_at: Date | null;
    }> = [];

    if (s.created_at) {
      logs.push({
        id: `student-created-${s.cc}`,
        type: 'PROFILE_CREATED',
        title: 'Student profile created',
        description: null,
        occurred_at: s.created_at,
      });
    }

    const admissions = [...(s.student_admissions ?? [])].sort((a: any, b: any) => {
      const at = a?.application_date ? new Date(a.application_date).getTime() : 0;
      const bt = b?.application_date ? new Date(b.application_date).getTime() : 0;
      return at - bt;
    });

    admissions.forEach((admission: any, index: number) => {
      const isFirstAdmission = index === 0;
      const grade = admission?.requested_grade || 'Unknown grade';
      let type = 'ADMISSION';
      let title = `Admission recorded in ${grade}`;
      if (admission?.is_readmission) {
        type = 'READMISSION';
        title = `Readmission in ${grade}`;
      } else if (admission?.transfer_order_url) {
        type = 'TRANSFER';
        title = `Transfer admission in ${grade}`;
      } else if (!isFirstAdmission) {
        type = 'ADMISSION';
        title = `Additional admission in ${grade}`;
      }
      const details = [admission?.academic_system, admission?.academic_year]
        .filter(Boolean)
        .join(' • ');

      logs.push({
        id: `admission-${admission.id}`,
        type,
        title,
        description: details || null,
        occurred_at: admission?.application_date ?? null,
      });
    });

    for (const flag of s.student_flags ?? []) {
      const rawFlag = String(flag?.flag || '');
      const upperFlag = rawFlag.toUpperCase();

      // Unified status-change log matching — covers both legacy and new changeStatus patterns
      const statusFlagConfig: Array<{ test: (f: string) => boolean; type: string; title: string }> = [
        { test: f => f.startsWith('ENROLLED_LOG_'),       type: 'ENROLLED',       title: 'Student enrolled' },
        { test: f => f.startsWith('QUICK_ADMISSION_LOG_'), type: 'QUICK_ADMISSION', title: 'Quick admission recorded' },
        { test: f => f.startsWith('SOFT_ADMISSION_LOG_'), type: 'SOFT_ADMISSION', title: 'Soft admission recorded' },
        { test: f => f.startsWith('LEFT_LOG_'),           type: 'LEFT',           title: 'Student left' },
        { test: f => f.startsWith('UNDO_LEFT_LOG_'),      type: 'READMITTED',     title: 'Student readmitted (from Left)' },
        { test: f => f === 'EXPELLED' || f.startsWith('EXPELLED_LOG_'), type: 'EXPELLED',   title: 'Student expelled' },
        { test: f => f.startsWith('UNEXPELLED_LOG_'),     type: 'UNEXPELLED',     title: 'Student unexpelled' },
        { test: f => f.startsWith('GRADUATED_LOG_'),      type: 'GRADUATED',      title: 'Student graduated' },
        { test: f => f.startsWith('PROMOTION_LOG_'),      type: 'PROMOTION',      title: 'Student promoted' },
        { test: f => f.startsWith('REINSTATED_LOG_'),     type: 'REINSTATED',     title: 'Student reinstated' },
        { test: f => f.startsWith('READMITTED_LOG_'),     type: 'READMITTED',     title: 'Student readmitted' },
      ];

      const matched = statusFlagConfig.find(cfg => cfg.test(upperFlag));
      if (matched) {
        const comment = flag?.comment || null;
        // Legacy fallback only: pre-REINSTATED/READMITTED flags encoded the
        // distinction in the comment. Explicit flags carry their own type, so
        // never let a free-text reason override them.
        const isExplicitReturnFlag =
          upperFlag.startsWith('REINSTATED_LOG_') || upperFlag.startsWith('READMITTED_LOG_');
        const isReadmitComment =
          !isExplicitReturnFlag && typeof comment === 'string' && /readmit/i.test(comment);
        logs.push({
          id: `flag-${flag.id}`,
          type: isReadmitComment ? 'READMITTED' : matched.type,
          title: isReadmitComment ? 'Student readmitted (from Left)' : matched.title,
          description: comment,
          occurred_at: flag?.created_at ?? flag?.reminder_date ?? null,
        });
      }
    }

    logs.sort((a, b) => {
      const at = a.occurred_at ? new Date(a.occurred_at).getTime() : 0;
      const bt = b.occurred_at ? new Date(b.occurred_at).getTime() : 0;
      return bt - at;
    });

    return logs;
  }

  // ─── Sub-table CRUD ────────────────────────────────────────────────────────

  async upsertAdmission(studentId: number, dto: UpsertAdmissionDto, changedBy?: string) {
    const data: any = {
      student_id: studentId,
      academic_system: dto.academic_system,
      requested_grade: dto.requested_grade,
      academic_year: dto.academic_year,
      discipline: dto.discipline !== undefined ? (dto.discipline ? String(dto.discipline).trim() : null) : undefined,
      application_date: dto.application_date ? new Date(dto.application_date) : new Date(),
    };

    // TAFSD-560: an id must name one of THIS student's rows. It used to update
    // any row and move it here, so an editor could take another student's
    // record (even one outside their scope) by sending its id.
    const before = dto.id
      ? await this.prisma.student_admissions.findFirst({ where: { id: dto.id, student_id: studentId } })
      : null;
    if (dto.id && !before) throw new NotFoundException(`Admission #${dto.id} not found for student #${studentId}`);

    const result = await this.prisma.$transaction(async (tx) => {
      if (dto.id) {
        return tx.student_admissions.update({ where: { id: dto.id }, data });
      }
      return tx.student_admissions.create({
        data: {
          ...data,
          requested_grade: dto.requested_grade ?? '',
        },
      });
    });

    const detail = [
      result.academic_system ? `system ${result.academic_system}` : null,
      result.requested_grade ? `grade ${result.requested_grade}` : null,
      result.academic_year ? `year ${result.academic_year}` : null,
    ].filter(Boolean).join(', ');

    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(studentId),
      action: before ? 'UPDATED' : 'CREATED',
      field: 'admission',
      changed_by: changedBy ?? 'system',
      student_id: studentId,
      note: before
        ? `Admission #${result.id} for student #${studentId} updated: ${detail || 'fields changed'}.`
        : `Admission #${result.id} created for student #${studentId}: ${detail || 'new admission'}.`,
    });

    return result;
  }

  async deleteAdmission(id: number, changedBy?: string) {
    const admission = await this.prisma.student_admissions.findUnique({ where: { id } });
    if (!admission) return null;

    await this.prisma.student_admissions.delete({ where: { id } });

    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(admission.student_id),
      action: 'DELETED',
      field: 'admission',
      old_value: String(id),
      changed_by: changedBy ?? 'system',
      student_id: admission.student_id,
      note: `Admission #${id} deleted for student #${admission.student_id}` +
        (admission.requested_grade ? ` (grade ${admission.requested_grade}, year ${admission.academic_year ?? '—'})` : '') + '.',
    });

    return { success: true };
  }

  async upsertActivity(studentId: number, dto: UpsertActivityDto, changedBy?: string) {
    const data: any = {
      student_id: studentId,
      activity_name: dto.activity_name,
      grade: dto.grade,
      honors_awards: dto.honors_awards,
      continue_at_tafs: dto.continue_at_tafs ?? true,
    };
    // TAFSD-560: only this student's own row can be edited (see upsertAdmission).
    const before = dto.id
      ? await this.prisma.student_activities.findFirst({ where: { id: dto.id, student_id: studentId } })
      : null;
    if (dto.id && !before) throw new NotFoundException(`Activity #${dto.id} not found for student #${studentId}`);
    const result = dto.id
      ? await this.prisma.student_activities.update({ where: { id: dto.id }, data })
      : await this.prisma.student_activities.create({ data });

    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(studentId),
      action: before ? 'UPDATED' : 'CREATED',
      field: 'activity',
      changed_by: changedBy ?? 'system',
      student_id: studentId,
      note: before
        ? `Activity #${result.id} for student #${studentId}: "${before.activity_name ?? '—'}" → "${result.activity_name ?? '—'}"` +
          (before.grade !== result.grade ? `, grade "${before.grade ?? '—'}" → "${result.grade ?? '—'}"` : '') + '.'
        : `Activity #${result.id} added for student #${studentId}: "${result.activity_name}"` +
          (result.grade ? ` (grade ${result.grade})` : '') + '.',
    });

    return result;
  }

  async deleteActivity(id: number, changedBy?: string) {
    const existing = await this.prisma.student_activities.findUnique({ where: { id } });
    if (!existing) return null;
    await this.prisma.student_activities.delete({ where: { id } });
    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(existing.student_id),
      action: 'DELETED',
      field: 'activity',
      old_value: existing.activity_name,
      changed_by: changedBy ?? 'system',
      student_id: existing.student_id,
      note: `Activity #${id} ("${existing.activity_name}") deleted for student #${existing.student_id}.`,
    });
    return { success: true };
  }

  async upsertLanguage(studentId: number, dto: UpsertLanguageDto, changedBy?: string) {
    const data: any = {
      student_id: studentId,
      language_name: dto.language_name,
      can_speak: dto.can_speak ?? false,
      can_read: dto.can_read ?? false,
      can_write: dto.can_write ?? false,
    };
    // TAFSD-560: only this student's own row can be edited (see upsertAdmission).
    const before = dto.id
      ? await this.prisma.student_languages.findFirst({ where: { id: dto.id, student_id: studentId } })
      : null;
    if (dto.id && !before) throw new NotFoundException(`Language #${dto.id} not found for student #${studentId}`);
    const result = dto.id
      ? await this.prisma.student_languages.update({ where: { id: dto.id }, data })
      : await this.prisma.student_languages.create({ data });

    const skills = [
      result.can_speak ? 'speak' : null,
      result.can_read ? 'read' : null,
      result.can_write ? 'write' : null,
    ].filter(Boolean).join('/') || 'none';

    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(studentId),
      action: before ? 'UPDATED' : 'CREATED',
      field: 'language',
      changed_by: changedBy ?? 'system',
      student_id: studentId,
      note: before
        ? `Language #${result.id} for student #${studentId}: "${before.language_name}" → "${result.language_name}" (skills ${skills}).`
        : `Language #${result.id} ("${result.language_name}", skills ${skills}) added for student #${studentId}.`,
    });

    return result;
  }

  async deleteLanguage(id: number, changedBy?: string) {
    const existing = await this.prisma.student_languages.findUnique({ where: { id } });
    if (!existing) return null;
    await this.prisma.student_languages.delete({ where: { id } });
    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(existing.student_id),
      action: 'DELETED',
      field: 'language',
      old_value: existing.language_name,
      changed_by: changedBy ?? 'system',
      student_id: existing.student_id,
      note: `Language #${id} ("${existing.language_name}") deleted for student #${existing.student_id}.`,
    });
    return { success: true };
  }

  async upsertPreviousSchool(studentId: number, dto: UpsertPreviousSchoolDto, changedBy?: string) {
    const data: any = {
      student_id: studentId,
      school_name: dto.school_name,
      location: dto.location,
      class_studied_from: dto.class_studied_from,
      class_studied_to: dto.class_studied_to,
      reason_for_leaving: dto.reason_for_leaving,
    };
    // TAFSD-560: only this student's own row can be edited (see upsertAdmission).
    const before = dto.id
      ? await this.prisma.student_previous_schools.findFirst({ where: { id: dto.id, student_id: studentId } })
      : null;
    if (dto.id && !before) throw new NotFoundException(`Previous school #${dto.id} not found for student #${studentId}`);
    const result = dto.id
      ? await this.prisma.student_previous_schools.update({ where: { id: dto.id }, data })
      : await this.prisma.student_previous_schools.create({ data });

    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(studentId),
      action: before ? 'UPDATED' : 'CREATED',
      field: 'previous_school',
      changed_by: changedBy ?? 'system',
      student_id: studentId,
      note: before
        ? `Previous school #${result.id} for student #${studentId}: "${before.school_name}" → "${result.school_name}".`
        : `Previous school #${result.id} ("${result.school_name}"${result.location ? `, ${result.location}` : ''}) added for student #${studentId}.`,
    });

    return result;
  }

  async deletePreviousSchool(id: number, changedBy?: string) {
    const existing = await this.prisma.student_previous_schools.findUnique({ where: { id } });
    if (!existing) return null;
    await this.prisma.student_previous_schools.delete({ where: { id } });
    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(existing.student_id),
      action: 'DELETED',
      field: 'previous_school',
      old_value: existing.school_name,
      changed_by: changedBy ?? 'system',
      student_id: existing.student_id,
      note: `Previous school #${id} ("${existing.school_name}") deleted for student #${existing.student_id}.`,
    });
    return { success: true };
  }

  async upsertALevelDetails(studentCc: number, dto: any, changedBy?: string) {
    const existing = await this.prisma.student_alevel_details.findUnique({
      where: { student_id: studentCc },
    });
    const result = await this.prisma.student_alevel_details.upsert({
      where: { student_id: studentCc },
      update: {
        details: {
          ...dto,
          preferred_subjects_group_a: dto.preferred_subjects_group_a,
          preferred_subjects_group_b: dto.preferred_subjects_group_b,
          olevel_result_counts: dto.olevel_result_counts,
          olevel_subjects_details: dto.olevel_subjects_details,
        },
      },
      create: {
        student_id: studentCc,
        details: {
          ...dto,
          preferred_subjects_group_a: dto.preferred_subjects_group_a,
          preferred_subjects_group_b: dto.preferred_subjects_group_b,
          olevel_result_counts: dto.olevel_result_counts,
          olevel_subjects_details: dto.olevel_subjects_details,
        },
      },
    });

    await this.auditLogs.log({
      entity_type: 'STUDENT',
      entity_id: String(studentCc),
      action: existing ? 'UPDATED' : 'CREATED',
      field: 'alevel_details',
      changed_by: changedBy ?? 'system',
      student_id: studentCc,
      note: existing
        ? `A-Level details updated for student #${studentCc}.`
        : `A-Level details created for student #${studentCc}.`,
    });

    return result;
  }

  async hardDeleteStudent(cc: number, changedBy?: string, reason?: string) {
    // 1. Verify student exists and snapshot identifying details — once the row
    // is gone this audit note is the only place this information survives.
    const student = await this.prisma.students.findUnique({
      where: { cc },
      select: {
        cc: true,
        full_name: true,
        gr_number: true,
        status: true,
        academic_year: true,
        classes: { select: { description: true } },
        graduated_from_class: { select: { description: true } },
        sections: { select: { description: true } },
        campuses: { select: { campus_name: true } },
      },
    });
    if (!student) throw new NotFoundException(`Student with CC ${cc} not found`);

    const actor = changedBy ?? 'system';
    const snapshot = [
      `GR ${student.gr_number || '—'}`,
      (student.classes ?? student.graduated_from_class)?.description || null,
      student.sections?.description ? `Section ${student.sections.description}` : null,
      student.campuses?.campus_name || null,
      student.academic_year || null,
      student.status,
    ]
      .filter(Boolean)
      .join(' · ');

    // TAFSD-421: family credit hangs off deposits, which TAFSD-574 below refuses to
    // delete anyway; this gives the specific instruction (reverse those deposits).
    const creditRows = await this.prisma.family_credit_ledger.findMany({
      where: { student_id: cc },
      select: { deposit_id: true, amount: true },
    });
    if (hasOpenCreditEntries(creditRows)) {
      throw new BadRequestException(
        'This student has family credit entries. Reverse those deposits before deleting the student.',
      );
    }

    // 2. Comprehensive Transactional Wipe
    const result = await this.prisma.$transaction(async (tx) => {
      // TAFSD-574: money that was collected is never deleted with a student. Any
      // deposit (academic or EC), UBL payment, or cheque held or cashed means the
      // student stays and is marked LEFT instead — super admins included. Checked
      // inside the transaction, so nothing it found can be wiped below. With no
      // deposits there are no deposit allocations either (deposit_id is required),
      // so only unpaid billing is left to delete.
      const [deposits, ecDeposits, ublPayments, cheques] = await Promise.all([
        tx.deposits.count({ where: { student_id: cc } }),
        tx.ec_deposits.count({ where: { student_id: cc } }),
        tx.ubl_transactions.count({ where: { student_id: cc } }),
        tx.postdated_cheques.count({ where: { student_id: cc, status: { in: ['PENDING', 'CASHED'] } } }),
      ]);
      const money = [
        deposits && `${deposits} fee deposit${deposits === 1 ? '' : 's'}`,
        ecDeposits && `${ecDeposits} extracurricular deposit${ecDeposits === 1 ? '' : 's'}`,
        ublPayments && `${ublPayments} UBL payment${ublPayments === 1 ? '' : 's'}`,
        cheques && `${cheques} cheque${cheques === 1 ? '' : 's'} held or cashed`,
      ].filter(Boolean);
      if (money.length) {
        throw new BadRequestException(
          `This student has payments on record (${money.join(', ')}), so they can't be permanently deleted. Mark them LEFT instead.`,
        );
      }

      // A. Clear unpaid billing (Order: Heads -> Vouchers; fee heads cascade with the student)
      await tx.voucher_heads.deleteMany({
        where: {
          OR: [
            { vouchers: { student_id: cc } },
            { student_fees: { student_id: cc } }
          ]
        }
      });

      // B. Clear Secondary Financial Tables
      await tx.vouchers.deleteMany({ where: { student_id: cc } });

      // B2. TAFSD-605: extracurricular rows, children first. The EC tables link to
      // each other with NO ACTION, and leaving them to the students cascade fails
      // (Postgres checks ec_voucher_lines → ec_student_charges before the
      // voucher cascade has removed the lines). No EC deposits exist (checked
      // above), so there are no EC allocations to clear.
      await tx.ec_student_charges.updateMany({ where: { student_id: cc }, data: { current_voucher_id: null } });
      await tx.ec_voucher_lines.deleteMany({
        where: { OR: [{ ec_vouchers: { student_id: cc } }, { ec_student_charges: { student_id: cc } }] },
      });
      await tx.ec_vouchers.updateMany({ where: { student_id: cc }, data: { reissued_from_voucher_id: null } });
      await tx.ec_vouchers.deleteMany({ where: { student_id: cc } });
      await tx.ec_student_charges.deleteMany({ where: { student_id: cc } });

      // C. Clear Academic & Identity Sub-tables
      await tx.student_activities.deleteMany({ where: { student_id: cc } });
      await tx.student_admissions.deleteMany({ where: { student_id: cc } });
      await tx.student_guardians.deleteMany({ where: { student_id: cc } });
      await tx.student_languages.deleteMany({ where: { student_id: cc } });
      await tx.student_previous_schools.deleteMany({ where: { student_id: cc } });
      await tx.relatives_attending_tafs.deleteMany({ where: { student_id: cc } });

      // D. Log the deletion inside the same transaction so it is guaranteed —
      // if this write fails, the whole deletion rolls back rather than leaving
      // a silently unlogged wipe. `student_id` is deliberately left unset: the
      // FK to students(cc) is ON DELETE SET NULL, so it would be nulled out the
      // instant the row below is deleted anyway. `entity_id` plus the snapshot
      // in `note` are what stays queryable in Universal/System Logs afterwards.
      await tx.audit_logs.create({
        data: {
          entity_type: 'STUDENT',
          entity_id: String(cc),
          action: 'DELETED',
          section: 'student',
          changed_by: actor,
          note: `${actor} permanently deleted ${student.full_name ?? `student #${cc}`} (CC ${cc}, ${snapshot}) — including unpaid vouchers, admissions, activities, languages, previous schools, and guardian links. Reason: ${reason}`,
        },
      });

      // E. Final Punch: Delete the Student
      // This will cascade delete: student_flags, student_fees, student_fee_bundles
      await tx.students.delete({ where: { cc } });

      return { success: true, message: `Student ${student.full_name} (${cc}) permanently deleted.` };
    });

    return result;
  }
}
