-- TAFSD-675: the Defaulters list as it stood on a past day (nightly cron + one-off backfill).
-- Additive only: two new tables, nothing reads them until this runs.

-- CreateTable
CREATE TABLE "defaulter_snapshots" (
    "id" SERIAL NOT NULL,
    "snapshot_date" DATE NOT NULL,
    "student_id" INTEGER NOT NULL,
    "gr_number" VARCHAR(50),
    "student_name" VARCHAR(255) NOT NULL,
    "family_id" INTEGER,
    "campus_id" INTEGER,
    "campus_name" VARCHAR(255),
    "class_id" INTEGER,
    "class_name" VARCHAR(255),
    "section_id" INTEGER,
    "section_name" VARCHAR(255),
    "segment_id" INTEGER,
    "student_status" VARCHAR(30),
    "category" VARCHAR(20) NOT NULL,
    "months_behind" INTEGER NOT NULL,
    "arrear_months" VARCHAR(7)[],
    "arrears_outstanding" DECIMAL(12,2) NOT NULL,
    "lps" DECIMAL(12,2) NOT NULL,
    "severity" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "defaulter_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "defaulter_snapshot_runs" (
    "snapshot_date" DATE NOT NULL,
    "row_count" INTEGER NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "backup_key" VARCHAR(255),
    "computed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "defaulter_snapshot_runs_pkey" PRIMARY KEY ("snapshot_date")
);

-- CreateIndex
CREATE INDEX "defaulter_snapshots_student_id_snapshot_date_idx" ON "defaulter_snapshots"("student_id", "snapshot_date");

-- CreateIndex
CREATE UNIQUE INDEX "defaulter_snapshots_snapshot_date_student_id_key" ON "defaulter_snapshots"("snapshot_date", "student_id");

