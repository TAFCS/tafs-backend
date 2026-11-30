-- TAFSD-632: a schedule's reporting time, printed as REPORT BY on its statements of entry.
ALTER TABLE "exam_schedules" ADD COLUMN "reporting_time" VARCHAR(20);
ALTER TABLE "exam_schedule_presets" ADD COLUMN "reporting_time" VARCHAR(20);
