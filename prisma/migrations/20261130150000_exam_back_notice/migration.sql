-- TAFSD-631: the back page (Notice to Candidates) of a schedule's statements of
-- entry, editable by admins per schedule and per preset. Empty: the standard notice.
ALTER TABLE "exam_schedules" ADD COLUMN "back_notice_items" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "back_notice_subtitle" VARCHAR(200);
ALTER TABLE "exam_schedule_presets" ADD COLUMN "back_notice_items" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "back_notice_subtitle" VARCHAR(200);
