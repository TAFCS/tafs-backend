-- TAFSD-729: monthly voucher Runs. Additive only: one nullable column on
-- bulk_voucher_jobs and two new tables. Nothing reads them until this runs.

-- AlterTable
ALTER TABLE "bulk_voucher_jobs" ADD COLUMN     "voucher_run_id" INTEGER;

-- CreateTable
CREATE TABLE "voucher_runs" (
    "id" SERIAL NOT NULL,
    "fee_date" DATE NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "opened_by" VARCHAR(255) NOT NULL,
    "opened_by_name" VARCHAR(255),
    "opened_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_by" VARCHAR(255),
    "closed_by_name" VARCHAR(255),
    "closed_at" TIMESTAMPTZ(6),
    "close_snapshot" JSONB,

    CONSTRAINT "voucher_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voucher_run_students" (
    "id" SERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "student_id" INTEGER NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "job_id" INTEGER,
    "voucher_id" INTEGER,
    "held_arrears" DECIMAL(12,2),
    "held_at" TIMESTAMPTZ(6),
    "late_job_id" INTEGER,
    "cleared_at" TIMESTAMPTZ(6),
    "cleared_by_deposit_id" INTEGER,
    "cleared_source" VARCHAR(30),
    "issue_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "notified_at" TIMESTAMPTZ(6),
    "notice_post_id" INTEGER,
    "note" TEXT,
    "updated_by" VARCHAR(255),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voucher_run_students_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "voucher_runs_fee_date_key" ON "voucher_runs"("fee_date");

-- CreateIndex
CREATE INDEX "idx_voucher_runs_status" ON "voucher_runs"("status");

-- CreateIndex
CREATE INDEX "idx_voucher_run_students_student_status" ON "voucher_run_students"("student_id", "status");

-- CreateIndex
CREATE INDEX "idx_voucher_run_students_deposit" ON "voucher_run_students"("cleared_by_deposit_id");

-- CreateIndex
CREATE INDEX "idx_voucher_run_students_late_job" ON "voucher_run_students"("late_job_id");

-- CreateIndex
CREATE UNIQUE INDEX "voucher_run_students_run_student_key" ON "voucher_run_students"("run_id", "student_id");

-- CreateIndex
CREATE INDEX "idx_bulk_jobs_voucher_run_id" ON "bulk_voucher_jobs"("voucher_run_id");

-- AddForeignKey
ALTER TABLE "bulk_voucher_jobs" ADD CONSTRAINT "bulk_voucher_jobs_voucher_run_id_fkey" FOREIGN KEY ("voucher_run_id") REFERENCES "voucher_runs"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "voucher_run_students" ADD CONSTRAINT "voucher_run_students_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "voucher_runs"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
