-- TAFSD-787 step 3: a teaching group can teach one part (paper) of its subject,
-- such as an AS practical.
--
-- paper_node_id null = the whole subject, so every existing group keeps its
-- meaning, and code from before this migration works on top of it. No rows are
-- changed here: pointing the three AS practical groups at their papers is a
-- separate data step (scripts/tafsd787-point-groups-at-parts.ts).
--
-- A part that a group points at cannot be deleted (RESTRICT), as with exam runs.
--
-- The unique rule gains the part. NULLS NOT DISTINCT keeps two whole-subject
-- groups of one teacher refused, exactly as before. The index is swapped in one
-- transaction and keeps its name. lock_timeout: give up instead of queueing
-- behind a long query; nothing is changed, so it can simply be run again.

BEGIN;

SET LOCAL lock_timeout = '2s';

ALTER TABLE "teaching_groups" ADD COLUMN "paper_node_id" INTEGER;

ALTER TABLE "teaching_groups" ADD CONSTRAINT "teaching_groups_paper_node_id_fkey"
  FOREIGN KEY ("paper_node_id") REFERENCES "subject_tree_nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "teaching_groups_paper_node_id_idx" ON "teaching_groups"("paper_node_id");

DROP INDEX "teaching_groups_scope_key";
CREATE UNIQUE INDEX "teaching_groups_scope_key"
  ON "teaching_groups"("campus_id", "class_id", "subject_id", "employee_id", "academic_year", "paper_node_id")
  NULLS NOT DISTINCT;

COMMIT;
