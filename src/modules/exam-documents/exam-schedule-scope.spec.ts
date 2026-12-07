import { EMPTY_SCOPE, type UserScope } from '../../common/scope/scope.types';
import { classesOutsideScope, presetReach, scheduleReach, whereForExamDocuments, whereForSchedules } from './exam-schedule-scope';

const scope = (over: Partial<UserScope>): UserScope => ({ ...EMPTY_SCOPE, ...over });

// Two campuses; a junior class (segment 1) and a senior class (segment 2).
const JUNIOR = { id: 10, segment_id: 1 };
const SENIOR = { id: 20, segment_id: 2 };
const mixed = { campus_ids: [1, 2], classes: [JUNIOR, SENIOR] };

describe('TAFSD-691 scheduleReach', () => {
    it('reaches all of it when nothing narrows (or exempt)', () => {
        expect(scheduleReach(null, mixed)).toEqual({ visible: true, full: true, campus_ids: [1, 2], class_ids: [10, 20] });
        expect(scheduleReach(scope({}), mixed)).toEqual({ visible: true, full: true, campus_ids: [1, 2], class_ids: [10, 20] });
    });

    it('a campus-scoped person sees a schedule sharing a campus, but cannot change one serving another campus', () => {
        const r = scheduleReach(scope({ campuses: [1] }), mixed);
        expect(r).toMatchObject({ visible: true, full: false, campus_ids: [1], class_ids: [10, 20] });
        expect(scheduleReach(scope({ campuses: [3] }), mixed).visible).toBe(false);
    });

    it('a class-scoped person sees only schedules for their classes', () => {
        expect(scheduleReach(scope({ classes: [10] }), mixed)).toMatchObject({ visible: true, full: false, class_ids: [10] });
        expect(scheduleReach(scope({ classes: [10] }), { campus_ids: [1], classes: [JUNIOR] }).full).toBe(true);
        expect(scheduleReach(scope({ classes: [30] }), mixed).visible).toBe(false);
    });

    it('segment rides on the class', () => {
        expect(scheduleReach(scope({ segments: [2] }), mixed)).toMatchObject({ visible: true, full: false, class_ids: [20] });
        expect(scheduleReach(scope({ segments: [2] }), { campus_ids: [1], classes: [JUNIOR] }).visible).toBe(false);
        // A class with no segment is outside a segment scope.
        expect(scheduleReach(scope({ segments: [1] }), { campus_ids: [1], classes: [{ id: 5, segment_id: null }] }).visible).toBe(false);
    });

    it('dimensions AND: the campus and the class must both be in scope', () => {
        expect(scheduleReach(scope({ campuses: [3], classes: [10] }), mixed).visible).toBe(false);
        expect(scheduleReach(scope({ campuses: [1], classes: [30] }), mixed).visible).toBe(false);
        expect(scheduleReach(scope({ campuses: [1, 2], classes: [10, 20] }), mixed).full).toBe(true);
    });

    it('section scope does not narrow a schedule (it narrows its students)', () => {
        expect(scheduleReach(scope({ sections: [7] }), mixed)).toMatchObject({ visible: true, full: true });
    });
});

describe('TAFSD-691 whereForSchedules', () => {
    it('is empty when nothing narrows', () => {
        expect(whereForSchedules(null)).toEqual({});
        expect(whereForSchedules(scope({ sections: [7] }))).toEqual({});
    });

    it('needs one campus and one class, the class matching class and segment together', () => {
        expect(whereForSchedules(scope({ campuses: [1], classes: [10], segments: [1] }))).toEqual({
            AND: [
                { exam_schedule_campuses: { some: { campus_id: { in: [1] } } } },
                { exam_schedule_classes: { some: { class_id: { in: [10] }, classes: { segment_id: { in: [1] } } } } },
            ],
        });
        expect(whereForSchedules(scope({ segments: [2] }))).toEqual({
            AND: [{ exam_schedule_classes: { some: { classes: { segment_id: { in: [2] } } } } }],
        });
    });
});

describe('TAFSD-691 whereForExamDocuments', () => {
    it("scopes by where the document was issued", () => {
        expect(whereForExamDocuments(null)).toEqual({});
        expect(whereForExamDocuments(scope({}))).toEqual({});
        expect(whereForExamDocuments(scope({ campuses: [1], classes: [10], sections: [5], segments: [1] }))).toEqual({
            campus_id: { in: [1] },
            class_id: { in: [10] },
            section_id: { in: [5] },
            classes: { segment_id: { in: [1] } },
        });
    });
});

describe('TAFSD-691 presets and drafts', () => {
    it('a preset is listed with one class in scope, removable only with all of them', () => {
        expect(presetReach(scope({ classes: [10] }), [JUNIOR, SENIOR])).toEqual({ visible: true, full: false });
        expect(presetReach(scope({ classes: [10, 20] }), [JUNIOR, SENIOR])).toEqual({ visible: true, full: true });
        expect(presetReach(scope({ classes: [30] }), [JUNIOR, SENIOR])).toEqual({ visible: false, full: false });
        expect(presetReach(null, [JUNIOR])).toEqual({ visible: true, full: true });
    });

    it("names a draft's classes outside the scope", () => {
        expect(classesOutsideScope(scope({ segments: [1] }), [JUNIOR, SENIOR])).toEqual([SENIOR]);
        expect(classesOutsideScope(null, [JUNIOR, SENIOR])).toEqual([]);
    });
});
