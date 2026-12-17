-- TAFSD-777: each class/section assignment gets its own campus. Normally the
-- employee's home campus; another campus for a teacher who also teaches there.

-- 1. Add the column, nullable for the backfill.
ALTER TABLE "employee_class_section_assignments" ADD COLUMN "campus_id" INTEGER;

-- 2. Backfill every existing link from the employee's home campus.
UPDATE "employee_class_section_assignments" AS a
SET "campus_id" = ep."campus_id"
FROM "employee_profiles" AS ep
WHERE ep."id" = a."employee_id";

-- 3. Required from now on. Fails loudly (and rolls back) if any employee with a
--    link has no home campus, rather than guessing one.
ALTER TABLE "employee_class_section_assignments" ALTER COLUMN "campus_id" SET NOT NULL;

-- AddForeignKey
ALTER TABLE "employee_class_section_assignments" ADD CONSTRAINT "employee_class_section_assignments_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4. One link per (employee, campus, class, section).
DROP INDEX "employee_class_section_assignments_employee_id_class_id_se_key";

CREATE UNIQUE INDEX "employee_class_section_assignments_emp_campus_class_sec_key" ON "employee_class_section_assignments"("employee_id", "campus_id", "class_id", "section_id");

CREATE INDEX "employee_class_section_assignments_campus_id_class_id_secti_idx" ON "employee_class_section_assignments"("campus_id", "class_id", "section_id");
