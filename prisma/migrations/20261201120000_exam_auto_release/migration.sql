-- TAFSD-630: issue and release a statement of entry / admit card when a deposit clears the student.
ALTER TABLE "exam_schedules" ADD COLUMN "auto_release" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "exam_schedules" ADD COLUMN "auto_release_message" VARCHAR(500);

ALTER TABLE "exam_documents" ADD COLUMN "auto_deposit_id" INTEGER;

-- One "Auto-release" report per schedule per day. NULLs (every staff run) never collide.
ALTER TABLE "exam_document_runs" ADD COLUMN "auto_date" DATE;
CREATE UNIQUE INDEX "exam_document_runs_schedule_id_auto_date_key" ON "exam_document_runs"("schedule_id", "auto_date");
