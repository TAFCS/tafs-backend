-- TAFSD-675: saved Defaulters lists, each with the exact time it was taken (nightly cron,
-- the 00:00 / 16:00 backups via the one-off backfill). A day can hold several.
-- Additive only: two new tables, nothing reads them until this runs.

-- CreateTable
CREATE TABLE "defaulter_snapshot_runs" (
    "id" SERIAL NOT NULL,
    "snapshot_date" DATE NOT NULL,
    "taken_at" TIMESTAMPTZ(6) NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "backup_key" VARCHAR(255),
    "row_count" INTEGER NOT NULL,
    "computed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "defaulter_snapshot_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "defaulter_snapshots" (
    "id" SERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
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

    CONSTRAINT "defaulter_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "defaulter_snapshot_runs_taken_at_key" ON "defaulter_snapshot_runs"("taken_at");

-- CreateIndex
CREATE INDEX "defaulter_snapshot_runs_snapshot_date_idx" ON "defaulter_snapshot_runs"("snapshot_date");

-- CreateIndex
CREATE INDEX "defaulter_snapshots_student_id_idx" ON "defaulter_snapshots"("student_id");

-- CreateIndex
CREATE UNIQUE INDEX "defaulter_snapshots_run_id_student_id_key" ON "defaulter_snapshots"("run_id", "student_id");

-- AddForeignKey
ALTER TABLE "defaulter_snapshots" ADD CONSTRAINT "defaulter_snapshots_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "defaulter_snapshot_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

