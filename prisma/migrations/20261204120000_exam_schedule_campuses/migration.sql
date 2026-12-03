-- TAFSD-657: one exam schedule can serve several campuses (some classes sit the
-- same schedule everywhere). The campuses move to a join table, and each issued
-- document keeps the campus it was issued for, so it prints that campus's name,
-- address, UAN and footer on every reprint.

CREATE TABLE "exam_schedule_campuses" (
    "schedule_id" INTEGER NOT NULL,
    "campus_id" INTEGER NOT NULL,

    CONSTRAINT "exam_schedule_campuses_pkey" PRIMARY KEY ("schedule_id","campus_id")
);

CREATE INDEX "exam_schedule_campuses_campus_id_idx" ON "exam_schedule_campuses"("campus_id");

ALTER TABLE "exam_schedule_campuses" ADD CONSTRAINT "exam_schedule_campuses_schedule_id_fkey" FOREIGN KEY ("schedule_id") REFERENCES "exam_schedules"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "exam_schedule_campuses" ADD CONSTRAINT "exam_schedule_campuses_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Every existing schedule keeps its one campus.
INSERT INTO "exam_schedule_campuses" ("schedule_id", "campus_id")
SELECT "id", "campus_id" FROM "exam_schedules";

-- Every existing document was issued for its schedule's campus.
ALTER TABLE "exam_documents" ADD COLUMN "campus_id" INTEGER;
UPDATE "exam_documents" d SET "campus_id" = s."campus_id" FROM "exam_schedules" s WHERE s."id" = d."schedule_id";
ALTER TABLE "exam_documents" ALTER COLUMN "campus_id" SET NOT NULL;
ALTER TABLE "exam_documents" ADD CONSTRAINT "exam_documents_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX "exam_schedules_campus_id_academic_year_idx";
ALTER TABLE "exam_schedules" DROP CONSTRAINT "exam_schedules_campus_id_fkey";
ALTER TABLE "exam_schedules" DROP COLUMN "campus_id";
CREATE INDEX "exam_schedules_academic_year_idx" ON "exam_schedules"("academic_year");
