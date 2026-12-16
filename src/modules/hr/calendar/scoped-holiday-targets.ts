/**
 * TAFSD-761: one student holiday save for several campuses, classes and
 * sections. Every selected combination that the school actually runs becomes
 * its own calendar row, the same row a single-pick save would write.
 *
 * - No classes picked: the whole campus (class and section left empty).
 * - Classes picked, no sections: each picked class the campus offers.
 * - Sections picked too: each picked section the campus runs in that class.
 *
 * Sections are shared names (A, B, Blue…) offered per campus and class, so a
 * combination the campus doesn't run is not written: it is returned in
 * `not_offered`, so the person saving sees what was left out.
 */

export interface OfferedClass {
  campus_id: number;
  class_id: number;
}

export interface OfferedSection {
  campus_id: number;
  class_id: number;
  section_id: number;
}

export interface HolidayTarget {
  campus_id: number;
  class_id: number | null;
  section_id: number | null;
}

export interface NotOfferedTarget {
  campus_id: number;
  class_id: number;
  /** Null when the class itself isn't offered at the campus. */
  section_ids: number[] | null;
}

export function expandHolidayTargets(
  pick: { campus_ids: number[]; class_ids?: number[] | null; section_ids?: number[] | null },
  offered: { classes: OfferedClass[]; sections: OfferedSection[] },
): { targets: HolidayTarget[]; not_offered: NotOfferedTarget[] } {
  const campusIds = [...new Set(pick.campus_ids)];
  const classIds = [...new Set(pick.class_ids ?? [])];
  const sectionIds = [...new Set(pick.section_ids ?? [])];

  const classOffered = new Set(offered.classes.map((c) => `${c.campus_id}:${c.class_id}`));
  const sectionsByClass = new Map<string, Set<number>>();
  for (const s of offered.sections) {
    const key = `${s.campus_id}:${s.class_id}`;
    if (!sectionsByClass.has(key)) sectionsByClass.set(key, new Set());
    sectionsByClass.get(key)!.add(s.section_id);
  }

  const targets: HolidayTarget[] = [];
  const notOffered: NotOfferedTarget[] = [];

  for (const campusId of campusIds) {
    if (classIds.length === 0) {
      targets.push({ campus_id: campusId, class_id: null, section_id: null });
      continue;
    }
    for (const classId of classIds) {
      const key = `${campusId}:${classId}`;
      if (!classOffered.has(key)) {
        notOffered.push({ campus_id: campusId, class_id: classId, section_ids: null });
        continue;
      }
      if (sectionIds.length === 0) {
        targets.push({ campus_id: campusId, class_id: classId, section_id: null });
        continue;
      }
      const run = sectionsByClass.get(key) ?? new Set<number>();
      const matched = sectionIds.filter((id) => run.has(id));
      const missing = sectionIds.filter((id) => !run.has(id));
      for (const sectionId of matched) {
        targets.push({ campus_id: campusId, class_id: classId, section_id: sectionId });
      }
      if (matched.length === 0) {
        notOffered.push({ campus_id: campusId, class_id: classId, section_ids: missing });
      }
    }
  }

  return { targets, not_offered: notOffered };
}
