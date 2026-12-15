-- TAFSD-762: exam runs on subject trees (one exam, one class). New tables only.

-- CreateEnum
CREATE TYPE "ExamRunStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- CreateTable
CREATE TABLE "exam_runs" (
    "id" SERIAL NOT NULL,
    "tree_id" INTEGER NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "status" "ExamRunStatus" NOT NULL DEFAULT 'DRAFT',
    "copied_from_run_id" INTEGER,
    "notes" VARCHAR(1000),
    "created_by" VARCHAR(100),
    "updated_by" VARCHAR(100),
    "published_by" VARCHAR(100),
    "published_at" TIMESTAMP(6),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "exam_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam_run_items" (
    "id" SERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "node_id" INTEGER NOT NULL,
    "max_marks" DECIMAL(7,2),

    CONSTRAINT "exam_run_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam_run_slots" (
    "id" SERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "node_id" INTEGER NOT NULL,
    "campus_id" INTEGER,
    "paper_date" DATE NOT NULL,
    "start_time" VARCHAR(5),
    "end_time" VARCHAR(5),

    CONSTRAINT "exam_run_slots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "exam_runs_tree_id_name_key" ON "exam_runs"("tree_id", "name");

-- CreateIndex
CREATE INDEX "exam_run_items_node_id_idx" ON "exam_run_items"("node_id");

-- CreateIndex
CREATE UNIQUE INDEX "exam_run_items_run_id_node_id_key" ON "exam_run_items"("run_id", "node_id");

-- CreateIndex
CREATE INDEX "exam_run_slots_run_id_node_id_idx" ON "exam_run_slots"("run_id", "node_id");

-- CreateIndex
CREATE INDEX "exam_run_slots_node_id_idx" ON "exam_run_slots"("node_id");

-- AddForeignKey
ALTER TABLE "exam_runs" ADD CONSTRAINT "exam_runs_tree_id_fkey" FOREIGN KEY ("tree_id") REFERENCES "subject_trees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam_runs" ADD CONSTRAINT "exam_runs_copied_from_run_id_fkey" FOREIGN KEY ("copied_from_run_id") REFERENCES "exam_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam_run_items" ADD CONSTRAINT "exam_run_items_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "exam_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam_run_items" ADD CONSTRAINT "exam_run_items_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "subject_tree_nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam_run_slots" ADD CONSTRAINT "exam_run_slots_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "exam_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam_run_slots" ADD CONSTRAINT "exam_run_slots_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "subject_tree_nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam_run_slots" ADD CONSTRAINT "exam_run_slots_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One all-campus date per row, and one date per row per campus (Prisma cannot express partial uniques).
CREATE UNIQUE INDEX "exam_run_slots_all_campus_key" ON "exam_run_slots"("run_id", "node_id") WHERE "campus_id" IS NULL;
CREATE UNIQUE INDEX "exam_run_slots_campus_key" ON "exam_run_slots"("run_id", "node_id", "campus_id") WHERE "campus_id" IS NOT NULL;
ALTER TABLE "exam_run_items" ADD CONSTRAINT "exam_run_items_max_marks_chk" CHECK ("max_marks" IS NULL OR "max_marks" > 0);
ALTER TABLE "exam_runs" ADD CONSTRAINT "exam_runs_name_chk" CHECK (NULLIF(BTRIM("name"), '') IS NOT NULL);
