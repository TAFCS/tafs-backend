-- TAFSD-657 (contract). Run ONLY AFTER the TAFSD-657 backend is deployed and live:
-- the code before it still reads exam_schedules.campus_id, which this drops.
-- It is outside prisma/migrations on purpose, so `prisma migrate deploy` can't run
-- it early. Once the deploy is live, run it against production, e.g.
--   psql "$PROD_URL" -v ON_ERROR_STOP=1 -1 -f prisma/post-deploy/20261204120000_exam_schedule_campuses_contract.sql
-- then move it into prisma/migrations/<timestamp>_exam_schedule_campuses_contract/migration.sql
-- and mark it applied (`prisma migrate resolve --applied <name>`), so fresh databases get it too.

DROP TRIGGER IF EXISTS "exam_schedule_campus_sync" ON "exam_schedules";
DROP FUNCTION IF EXISTS "exam_schedule_campus_sync"();
DROP TRIGGER IF EXISTS "exam_document_campus_default" ON "exam_documents";
DROP FUNCTION IF EXISTS "exam_document_campus_default"();

-- Anything the old code wrote between the expand step and the deploy, in case a trigger missed it.
INSERT INTO "exam_schedule_campuses" ("schedule_id", "campus_id")
SELECT s."id", s."campus_id" FROM "exam_schedules" s
WHERE s."campus_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "exam_schedule_campuses" c WHERE c."schedule_id" = s."id");
UPDATE "exam_documents" d SET "campus_id" = s."campus_id" FROM "exam_schedules" s
WHERE s."id" = d."schedule_id" AND d."campus_id" IS NULL;

ALTER TABLE "exam_documents" ALTER COLUMN "campus_id" SET NOT NULL;

DROP INDEX IF EXISTS "exam_schedules_campus_id_academic_year_idx";
ALTER TABLE "exam_schedules" DROP CONSTRAINT IF EXISTS "exam_schedules_campus_id_fkey";
ALTER TABLE "exam_schedules" DROP COLUMN "campus_id";
