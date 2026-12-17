-- TAFSD-777: the subjects a teacher teaches in each class/section assignment.
-- New table only. No rows for an assignment = "All subjects", so every existing
-- assignment keeps its meaning and there is no backfill.

-- CreateTable
CREATE TABLE "employee_class_section_subjects" (
    "id" SERIAL NOT NULL,
    "assignment_id" INTEGER NOT NULL,
    "subject_id" INTEGER NOT NULL,

    CONSTRAINT "employee_class_section_subjects_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "employee_class_section_subjects_subject_id_idx" ON "employee_class_section_subjects"("subject_id");

-- CreateIndex
CREATE UNIQUE INDEX "employee_class_section_subjects_assignment_id_subject_id_key" ON "employee_class_section_subjects"("assignment_id", "subject_id");

-- AddForeignKey
ALTER TABLE "employee_class_section_subjects" ADD CONSTRAINT "employee_class_section_subjects_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "employee_class_section_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_class_section_subjects" ADD CONSTRAINT "employee_class_section_subjects_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

