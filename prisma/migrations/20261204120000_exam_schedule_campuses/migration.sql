-- TAFSD-657 (expand): one exam schedule can serve several campuses (some classes
-- sit the same schedule everywhere). The campuses move to a join table, and each
-- issued document keeps the campus it was issued for, so it prints that campus's
-- name, address, UAN and footer on every reprint.
--
-- Safe to run BEFORE the TAFSD-657 code is deployed: nothing the running code
-- reads or writes is removed. exam_schedules.campus_id stays (now nullable, as
-- the new code no longer writes it), and two triggers keep the new shape in step
-- with what the old code writes until the deploy. After the deploy, run
-- prisma/post-deploy/20261204120000_exam_schedule_campuses_contract.sql (makes
-- exam_documents.campus_id required, drops the triggers and the old column).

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
ALTER TABLE "exam_documents" ADD CONSTRAINT "exam_documents_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The new code saves schedules without exam_schedules.campus_id.
ALTER TABLE "exam_schedules" ALTER COLUMN "campus_id" DROP NOT NULL;
CREATE INDEX "exam_schedules_academic_year_idx" ON "exam_schedules"("academic_year");

-- Until the contract step: a schedule the old code saves gets its join row.
CREATE FUNCTION "exam_schedule_campus_sync"() RETURNS trigger AS $$
BEGIN
    IF NEW."campus_id" IS NOT NULL THEN
        DELETE FROM "exam_schedule_campuses" WHERE "schedule_id" = NEW."id";
        INSERT INTO "exam_schedule_campuses" ("schedule_id", "campus_id") VALUES (NEW."id", NEW."campus_id");
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "exam_schedule_campus_sync"
AFTER INSERT OR UPDATE OF "campus_id" ON "exam_schedules"
FOR EACH ROW EXECUTE FUNCTION "exam_schedule_campus_sync"();

-- Until the contract step: a document the old code issues (no campus) takes its schedule's.
CREATE FUNCTION "exam_document_campus_default"() RETURNS trigger AS $$
BEGIN
    IF NEW."campus_id" IS NULL THEN
        SELECT "campus_id" INTO NEW."campus_id" FROM "exam_schedules" WHERE "id" = NEW."schedule_id";
    END IF;
    IF NEW."campus_id" IS NULL THEN
        SELECT MIN("campus_id") INTO NEW."campus_id" FROM "exam_schedule_campuses" WHERE "schedule_id" = NEW."schedule_id";
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "exam_document_campus_default"
BEFORE INSERT ON "exam_documents"
FOR EACH ROW EXECUTE FUNCTION "exam_document_campus_default"();
