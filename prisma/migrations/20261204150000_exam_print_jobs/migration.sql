-- TAFSD-661: print jobs for issued admit cards and statements of entry: one merged
-- PDF per job, like bulk voucher jobs. A new table only; nothing existing changes.

-- CreateTable
CREATE TABLE "exam_print_jobs" (
    "id" SERIAL NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'RUNNING',
    "label" VARCHAR(300) NOT NULL,
    "mode" VARCHAR(20) NOT NULL,
    "filters" JSONB NOT NULL DEFAULT '{}',
    "skip_printed" BOOLEAN NOT NULL DEFAULT true,
    "requested" INTEGER NOT NULL DEFAULT 0,
    "printed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "processed" INTEGER NOT NULL DEFAULT 0,
    "report" JSONB NOT NULL DEFAULT '[]',
    "pdf_key" VARCHAR(300),
    "error" TEXT,
    "created_by" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(6),

    CONSTRAINT "exam_print_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "exam_print_jobs_created_by_created_at_idx" ON "exam_print_jobs"("created_by", "created_at" DESC);

-- CreateIndex
CREATE INDEX "exam_print_jobs_created_at_idx" ON "exam_print_jobs"("created_at" DESC);

