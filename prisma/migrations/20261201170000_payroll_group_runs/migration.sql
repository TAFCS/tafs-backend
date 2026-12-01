-- TAFSD-641: employees picked and generated as a separate run (e.g. "Pre
-- Primary") get their own run next to the campus run. '' is the campus run,
-- so every existing run keeps its slot.
ALTER TABLE "payroll_runs" ADD COLUMN "group_name" VARCHAR(80) NOT NULL DEFAULT '';

DROP INDEX IF EXISTS "payroll_runs_campus_id_period_start_period_end_is_test_kind_key";
CREATE UNIQUE INDEX "payroll_runs_run_slot_key"
  ON "payroll_runs"("campus_id", "period_start", "period_end", "is_test", "kind", "group_name");
