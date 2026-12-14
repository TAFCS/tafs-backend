-- CreateEnum
CREATE TYPE "SubjectType" AS ENUM ('ACADEMIC', 'CO_CURRICULAR', 'ACTIVITY');

-- CreateEnum
CREATE TYPE "SubjectTreeKind" AS ENUM ('TEMPLATE', 'CLASS');

-- CreateEnum
CREATE TYPE "SorChildrenMode" AS ENUM ('LISTED', 'ROLLED_UP');

-- CreateEnum
CREATE TYPE "SubjectGradingKind" AS ENUM ('MARKS', 'GRADES', 'REMARKS');

-- DropIndex
DROP INDEX "subjects_name_academic_system_key";

-- AlterTable
ALTER TABLE "subjects" ADD COLUMN     "subject_type" "SubjectType" NOT NULL DEFAULT 'ACADEMIC';

-- CreateTable
CREATE TABLE "subject_trees" (
    "id" SERIAL NOT NULL,
    "academic_year" VARCHAR(10) NOT NULL,
    "kind" "SubjectTreeKind" NOT NULL,
    "segment_id" INTEGER,
    "class_id" INTEGER,
    "template_id" INTEGER,
    "copied_from_id" INTEGER,
    "min_subjects" INTEGER,
    "max_subjects" INTEGER,
    "notes" VARCHAR(1000),
    "created_by" VARCHAR(100),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "subject_trees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subject_option_groups" (
    "id" SERIAL NOT NULL,
    "tree_id" INTEGER NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "pick_count" INTEGER NOT NULL DEFAULT 1,
    "template_group_id" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subject_option_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subject_tree_nodes" (
    "id" SERIAL NOT NULL,
    "tree_id" INTEGER NOT NULL,
    "parent_id" INTEGER,
    "subject_id" INTEGER,
    "paper_name" VARCHAR(120),
    "sor_label" VARCHAR(150),
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "children_on_sor" "SorChildrenMode" NOT NULL DEFAULT 'LISTED',
    "weight" DECIMAL(6,2),
    "counts_toward_parent" BOOLEAN NOT NULL DEFAULT true,
    "counts_toward_total" BOOLEAN NOT NULL DEFAULT true,
    "grading_kind" "SubjectGradingKind" NOT NULL DEFAULT 'MARKS',
    "is_compulsory" BOOLEAN NOT NULL DEFAULT true,
    "option_group_id" INTEGER,
    "short_code" VARCHAR(20),
    "paper_code" VARCHAR(40),
    "is_taught" BOOLEAN NOT NULL DEFAULT true,
    "template_node_id" INTEGER,
    "overridden_fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "is_removed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "subject_tree_nodes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subject_node_codes" (
    "id" SERIAL NOT NULL,
    "node_id" INTEGER NOT NULL,
    "board" VARCHAR(40) NOT NULL,
    "code" VARCHAR(40) NOT NULL,

    CONSTRAINT "subject_node_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subject_node_campus_exclusions" (
    "node_id" INTEGER NOT NULL,
    "campus_id" INTEGER NOT NULL,

    CONSTRAINT "subject_node_campus_exclusions_pkey" PRIMARY KEY ("node_id","campus_id")
);

-- CreateTable
CREATE TABLE "student_subject_choices" (
    "id" SERIAL NOT NULL,
    "student_id" INTEGER NOT NULL,
    "node_id" INTEGER NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE,
    "note" VARCHAR(500),
    "created_by" VARCHAR(100),
    "ended_by" VARCHAR(100),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "student_subject_choices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "subject_trees_academic_year_idx" ON "subject_trees"("academic_year");

-- CreateIndex
CREATE INDEX "subject_option_groups_tree_id_idx" ON "subject_option_groups"("tree_id");

-- CreateIndex
CREATE INDEX "subject_tree_nodes_tree_id_parent_id_idx" ON "subject_tree_nodes"("tree_id", "parent_id");

-- CreateIndex
CREATE INDEX "subject_tree_nodes_template_node_id_idx" ON "subject_tree_nodes"("template_node_id");

-- CreateIndex
CREATE INDEX "subject_tree_nodes_subject_id_idx" ON "subject_tree_nodes"("subject_id");

-- CreateIndex
CREATE UNIQUE INDEX "subject_node_codes_node_id_board_key" ON "subject_node_codes"("node_id", "board");

-- CreateIndex
CREATE INDEX "student_subject_choices_student_id_idx" ON "student_subject_choices"("student_id");

-- CreateIndex
CREATE INDEX "student_subject_choices_node_id_idx" ON "student_subject_choices"("node_id");

-- TAFSD-736: one catalogue. Each Cambridge duplicate is merged into its A-Level
-- twin, which keeps its id and its syllabus code (statements of entry still read
-- subjects.code for AS/A2 until exam papers link to tree nodes). Matched by name,
-- not id, so the step is a no-op where a pair does not exist.
CREATE TEMP TABLE tafsd736_subject_merge (old_id INT PRIMARY KEY, new_id INT NOT NULL);
INSERT INTO tafsd736_subject_merge (old_id, new_id)
SELECT c.id, a.id
FROM "subjects" c
JOIN "subjects" a
  ON a."academic_system" = 'A-Level'
 AND (a."name" = c."name" OR (c."name" = 'BUSINESS STUDIES' AND a."name" = 'BUSINESS'))
WHERE c."academic_system" = 'Cambridge';

UPDATE "teaching_groups" t SET "subject_id" = m.new_id FROM tafsd736_subject_merge m WHERE t."subject_id" = m.old_id;
UPDATE "timetable_slots" t SET "subject_id" = m.new_id FROM tafsd736_subject_merge m WHERE t."subject_id" = m.old_id;
UPDATE "attendance_roll_sessions" r SET "snapshot_subject_id" = m.new_id FROM tafsd736_subject_merge m WHERE r."snapshot_subject_id" = m.old_id;
DELETE FROM "subjects" s USING tafsd736_subject_merge m WHERE s."id" = m.old_id;

-- The school's list calls it Business Studies; the A-Level SOR label can still say Business.
UPDATE "subjects" SET "name" = 'BUSINESS STUDIES'
WHERE "name" = 'BUSINESS' AND NOT EXISTS (SELECT 1 FROM "subjects" WHERE "name" = 'BUSINESS STUDIES');

-- academic_system no longer splits the catalogue: every subject is pickable for every class.
UPDATE "subjects" SET "academic_system" = NULL;
DROP TABLE tafsd736_subject_merge;

-- CreateIndex
CREATE UNIQUE INDEX "subjects_name_key" ON "subjects"("name");

-- AddForeignKey
ALTER TABLE "subject_trees" ADD CONSTRAINT "subject_trees_segment_id_fkey" FOREIGN KEY ("segment_id") REFERENCES "segments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_trees" ADD CONSTRAINT "subject_trees_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_trees" ADD CONSTRAINT "subject_trees_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "subject_trees"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_trees" ADD CONSTRAINT "subject_trees_copied_from_id_fkey" FOREIGN KEY ("copied_from_id") REFERENCES "subject_trees"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_option_groups" ADD CONSTRAINT "subject_option_groups_tree_id_fkey" FOREIGN KEY ("tree_id") REFERENCES "subject_trees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_option_groups" ADD CONSTRAINT "subject_option_groups_template_group_id_fkey" FOREIGN KEY ("template_group_id") REFERENCES "subject_option_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_tree_nodes" ADD CONSTRAINT "subject_tree_nodes_tree_id_fkey" FOREIGN KEY ("tree_id") REFERENCES "subject_trees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_tree_nodes" ADD CONSTRAINT "subject_tree_nodes_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "subject_tree_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_tree_nodes" ADD CONSTRAINT "subject_tree_nodes_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_tree_nodes" ADD CONSTRAINT "subject_tree_nodes_option_group_id_fkey" FOREIGN KEY ("option_group_id") REFERENCES "subject_option_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_tree_nodes" ADD CONSTRAINT "subject_tree_nodes_template_node_id_fkey" FOREIGN KEY ("template_node_id") REFERENCES "subject_tree_nodes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_node_codes" ADD CONSTRAINT "subject_node_codes_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "subject_tree_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_node_campus_exclusions" ADD CONSTRAINT "subject_node_campus_exclusions_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "subject_tree_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_node_campus_exclusions" ADD CONSTRAINT "subject_node_campus_exclusions_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_subject_choices" ADD CONSTRAINT "student_subject_choices_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("cc") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_subject_choices" ADD CONSTRAINT "student_subject_choices_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "subject_tree_nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- TAFSD-736: a node is a catalogue subject or a named paper/part.
ALTER TABLE "subject_tree_nodes" ADD CONSTRAINT "subject_tree_nodes_subject_or_paper_chk"
  CHECK ("subject_id" IS NOT NULL OR NULLIF(BTRIM("paper_name"), '') IS NOT NULL);
ALTER TABLE "subject_tree_nodes" ADD CONSTRAINT "subject_tree_nodes_weight_chk"
  CHECK ("weight" IS NULL OR ("weight" >= 0 AND "weight" <= 100));

-- A template belongs to a segment, a class tree to a class.
ALTER TABLE "subject_trees" ADD CONSTRAINT "subject_trees_kind_chk"
  CHECK (("kind" = 'TEMPLATE' AND "segment_id" IS NOT NULL AND "class_id" IS NULL AND "template_id" IS NULL)
      OR ("kind" = 'CLASS' AND "class_id" IS NOT NULL AND "segment_id" IS NULL));

-- One template per segment and one tree per class, per academic year.
CREATE UNIQUE INDEX "subject_trees_template_year_key" ON "subject_trees"("academic_year", "segment_id") WHERE "kind" = 'TEMPLATE';
CREATE UNIQUE INDEX "subject_trees_class_year_key" ON "subject_trees"("academic_year", "class_id") WHERE "kind" = 'CLASS';

-- A student takes a node over one period at a time.
ALTER TABLE "student_subject_choices" ADD CONSTRAINT "student_subject_choices_dates_chk"
  CHECK ("ends_on" IS NULL OR "ends_on" >= "starts_on");
CREATE UNIQUE INDEX "student_subject_choices_open_key" ON "student_subject_choices"("student_id", "node_id") WHERE "ends_on" IS NULL;
