import type { Prisma } from '@prisma/client';
import { scopeAllows, type UserScope } from '../../common/scope/scope.types';

/**
 * TAFSD-691: which exam schedules a person's universal scope reaches.
 *
 * A schedule serves several campuses and several classes. It is the person's
 * when it reaches them on every dimension they are restricted on:
 *
 *   - CAMPUS: one of its campuses is in scope;
 *   - CLASS and SEGMENT: one of its classes is in scope on both (segment rides
 *     on the class, exactly as for students).
 *
 * SECTION is not a property of a schedule (it serves whole classes); a
 * section-scoped person is narrowed where it matters, on the students and
 * documents, by `whereForStudents`.
 *
 * Seeing a schedule (`visible`) needs one campus and one class in scope.
 * Changing it (`full`) needs every one of them, because the change reaches all
 * its campuses and classes. Students and documents of a visible schedule are
 * still filtered to the person's own scope everywhere.
 */
export type ScheduleScopeShape = {
    campus_ids: number[];
    classes: { id: number; segment_id: number | null }[];
};

export type ScheduleReach = {
    /** One of its campuses and one of its classes are in scope. */
    visible: boolean;
    /** Every campus and every class is in scope: the person may change it. */
    full: boolean;
    /** Its campuses in scope, in the schedule's order. */
    campus_ids: number[];
    /** Its classes in scope, in the schedule's order. */
    class_ids: number[];
};

const classInScope = (scope: UserScope, c: { id: number; segment_id: number | null }) =>
    scopeAllows(scope, 'classes', c.id) && scopeAllows(scope, 'segments', c.segment_id);

/** How far a schedule is inside a scope. `null` scope: exempt (SUPER_ADMIN), so everything. */
export function scheduleReach(scope: UserScope | null, s: ScheduleScopeShape): ScheduleReach {
    if (!scope) {
        return { visible: true, full: true, campus_ids: [...s.campus_ids], class_ids: s.classes.map((c) => c.id) };
    }
    const campus_ids = s.campus_ids.filter((id) => scopeAllows(scope, 'campuses', id));
    const class_ids = s.classes.filter((c) => classInScope(scope, c)).map((c) => c.id);
    return {
        visible: campus_ids.length > 0 && class_ids.length > 0,
        full: campus_ids.length === s.campus_ids.length && class_ids.length === s.classes.length && s.classes.length > 0,
        campus_ids,
        class_ids,
    };
}

/**
 * The `visible` rule as a Prisma where over `exam_schedules`, so a scoped list is
 * cut in the database (before `take`), not after. `{}` when nothing narrows.
 */
export function whereForSchedules(scope: UserScope | null): Prisma.exam_schedulesWhereInput {
    if (!scope) return {};
    const and: Prisma.exam_schedulesWhereInput[] = [];
    if (scope.campuses.length) and.push({ exam_schedule_campuses: { some: { campus_id: { in: scope.campuses } } } });
    if (scope.classes.length || scope.segments.length) {
        and.push({
            exam_schedule_classes: {
                some: {
                    ...(scope.classes.length && { class_id: { in: scope.classes } }),
                    ...(scope.segments.length && { classes: { segment_id: { in: scope.segments } } }),
                },
            },
        });
    }
    return and.length ? { AND: and } : {};
}

/**
 * Issued documents by where they were issued (the placement snapshotted on the
 * document), on top of the student's placement today. Both must be in scope: a
 * document issued to another class stays out of reach after the student moves
 * into the person's class, and vice versa.
 */
export function whereForExamDocuments(scope: UserScope | null): Prisma.exam_documentsWhereInput {
    if (!scope) return {};
    return {
        ...(scope.campuses.length && { campus_id: { in: scope.campuses } }),
        ...(scope.classes.length && { class_id: { in: scope.classes } }),
        ...(scope.sections.length && { section_id: { in: scope.sections } }),
        ...(scope.segments.length && { classes: { segment_id: { in: scope.segments } } }),
    };
}

/** A preset is a set of classes; it is the person's when one of them is (and every one, to remove it). */
export function presetReach(scope: UserScope | null, classes: { id: number; segment_id: number | null }[]) {
    if (!scope) return { visible: true, full: true };
    const inScope = classes.filter((c) => classInScope(scope, c)).length;
    return { visible: inScope > 0 || classes.length === 0, full: inScope === classes.length };
}

/** The classes of a draft that fall outside the scope, for a 403 naming them. */
export function classesOutsideScope<T extends { id: number; segment_id: number | null }>(scope: UserScope | null, classes: T[]): T[] {
    if (!scope) return [];
    return classes.filter((c) => !classInScope(scope, c));
}
