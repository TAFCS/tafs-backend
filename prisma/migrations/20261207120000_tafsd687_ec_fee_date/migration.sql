-- TAFSD-687: extracurricular charges get a fee date, like academic student_fees.
-- A head may now be charged more than once in a month on different fee dates,
-- and voucher issue selects charges by fee date.
-- Existing charges take their period (the 1st of their month) as the fee date,
-- so nothing already charged or issued changes meaning.

-- AlterTable: collection day per month on the head (empty = the 1st).
ALTER TABLE "ec_fee_heads" ADD COLUMN "collection_days" JSONB NOT NULL DEFAULT '{}';

-- AlterTable: fee_date, backfilled from period, then required.
ALTER TABLE "ec_student_charges" ADD COLUMN "fee_date" DATE;
UPDATE "ec_student_charges" SET "fee_date" = "period" WHERE "fee_date" IS NULL;
ALTER TABLE "ec_student_charges" ALTER COLUMN "fee_date" SET NOT NULL;

-- One charge per student, head, year, month AND fee date.
DROP INDEX "ec_student_charges_student_id_fee_head_id_academic_year_tar_key";
CREATE UNIQUE INDEX "ec_student_charges_student_id_fee_head_id_academic_year_tar_key" ON "ec_student_charges"("student_id", "fee_head_id", "academic_year", "target_month", "fee_date");

-- Issue by fee date reads NOT_ISSUED charges up to a date.
CREATE INDEX "ec_student_charges_status_fee_date_idx" ON "ec_student_charges"("status", "fee_date");
