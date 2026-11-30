-- TAFSD-591: the schedule sheet's own heading ("SCHEDULE OF FIRST SEMESTER ASSESSMENTS"),
-- separate from the assessment name (title) that the statement of entry and admit card
-- print. Null: the heading is "SCHEDULE OF " + the title, as before.
ALTER TABLE "exam_schedules" ADD COLUMN "schedule_heading" VARCHAR(200);
ALTER TABLE "exam_schedule_presets" ADD COLUMN "schedule_heading" VARCHAR(200);
