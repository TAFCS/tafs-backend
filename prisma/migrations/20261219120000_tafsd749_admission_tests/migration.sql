-- TAFSD-749: admission tests (TAFSD-733) step 1. New tables only; nothing existing is altered.

-- CreateEnum
CREATE TYPE "AdmissionApplicationStatus" AS ENUM ('BOOKED', 'ABSENT', 'PASSED', 'FAILED', 'REGISTERED', 'CLOSED');

-- CreateEnum
CREATE TYPE "AdmissionTestResultMode" AS ENUM ('MARKS', 'PASS_FAIL');

-- CreateTable
CREATE TABLE "admission_applications" (
    "id" SERIAL NOT NULL,
    "app_no" VARCHAR(20) NOT NULL,
    "session" VARCHAR(10) NOT NULL,
    "campus_id" INTEGER NOT NULL,
    "class_id" INTEGER NOT NULL,
    "offered_class_id" INTEGER,
    "discipline" VARCHAR(50),
    "full_name" VARCHAR(150) NOT NULL,
    "dob" DATE,
    "gender" VARCHAR(10),
    "parent_name" VARCHAR(150),
    "parent_phone" VARCHAR(30),
    "is_overseas" BOOLEAN NOT NULL DEFAULT false,
    "photo_url" TEXT,
    "status" "AdmissionApplicationStatus" NOT NULL DEFAULT 'BOOKED',
    "test_date" DATE,
    "test_time" VARCHAR(5),
    "venue" TEXT,
    "setup_snapshot" JSONB,
    "result_note" TEXT,
    "offer_issued_at" TIMESTAMP(6),
    "student_cc" INTEGER,
    "previous_application_id" INTEGER,
    "created_by" VARCHAR(100),
    "updated_by" VARCHAR(100),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "admission_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admission_application_marks" (
    "id" SERIAL NOT NULL,
    "application_id" INTEGER NOT NULL,
    "subject_id" INTEGER NOT NULL,
    "max_marks" DECIMAL(7,2) NOT NULL,
    "marks" DECIMAL(7,2),

    CONSTRAINT "admission_application_marks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admission_test_setups" (
    "id" SERIAL NOT NULL,
    "class_id" INTEGER NOT NULL,
    "discipline" VARCHAR(50),
    "result_mode" "AdmissionTestResultMode" NOT NULL DEFAULT 'MARKS',
    "pass_mark" DECIMAL(5,2),
    "disciplines" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_by" VARCHAR(100),
    "updated_by" VARCHAR(100),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "admission_test_setups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admission_test_setup_subjects" (
    "id" SERIAL NOT NULL,
    "setup_id" INTEGER NOT NULL,
    "subject_id" INTEGER NOT NULL,
    "max_marks" DECIMAL(7,2) NOT NULL,
    "syllabus_text" TEXT,
    "sort" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "admission_test_setup_subjects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admission_test_campus_rules" (
    "id" SERIAL NOT NULL,
    "campus_id" INTEGER NOT NULL,
    "min_gap_days" INTEGER NOT NULL DEFAULT 3,
    "test_time" VARCHAR(5) NOT NULL DEFAULT '09:00',
    "venue" TEXT,
    "max_per_saturday" INTEGER,
    "instructions_text" TEXT,
    "created_by" VARCHAR(100),
    "updated_by" VARCHAR(100),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "admission_test_campus_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admission_applications_app_no_key" ON "admission_applications"("app_no");

-- CreateIndex
CREATE UNIQUE INDEX "admission_applications_student_cc_key" ON "admission_applications"("student_cc");

-- CreateIndex
CREATE INDEX "admission_applications_campus_id_test_date_idx" ON "admission_applications"("campus_id", "test_date");

-- CreateIndex
CREATE INDEX "admission_applications_class_id_idx" ON "admission_applications"("class_id");

-- CreateIndex
CREATE INDEX "admission_applications_status_idx" ON "admission_applications"("status");

-- CreateIndex
CREATE INDEX "admission_applications_session_idx" ON "admission_applications"("session");

-- CreateIndex
CREATE INDEX "admission_applications_parent_phone_idx" ON "admission_applications"("parent_phone");

-- CreateIndex
CREATE INDEX "admission_applications_previous_application_id_idx" ON "admission_applications"("previous_application_id");

-- CreateIndex
CREATE INDEX "admission_application_marks_subject_id_idx" ON "admission_application_marks"("subject_id");

-- CreateIndex
CREATE UNIQUE INDEX "admission_application_marks_application_id_subject_id_key" ON "admission_application_marks"("application_id", "subject_id");

-- CreateIndex
CREATE UNIQUE INDEX "admission_test_setups_class_id_discipline_key" ON "admission_test_setups"("class_id", "discipline");

-- CreateIndex
CREATE INDEX "admission_test_setup_subjects_subject_id_idx" ON "admission_test_setup_subjects"("subject_id");

-- CreateIndex
CREATE UNIQUE INDEX "admission_test_setup_subjects_setup_id_subject_id_key" ON "admission_test_setup_subjects"("setup_id", "subject_id");

-- CreateIndex
CREATE UNIQUE INDEX "admission_test_campus_rules_campus_id_key" ON "admission_test_campus_rules"("campus_id");

-- AddForeignKey
ALTER TABLE "admission_applications" ADD CONSTRAINT "admission_applications_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_applications" ADD CONSTRAINT "admission_applications_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_applications" ADD CONSTRAINT "admission_applications_offered_class_id_fkey" FOREIGN KEY ("offered_class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_applications" ADD CONSTRAINT "admission_applications_student_cc_fkey" FOREIGN KEY ("student_cc") REFERENCES "students"("cc") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_applications" ADD CONSTRAINT "admission_applications_previous_application_id_fkey" FOREIGN KEY ("previous_application_id") REFERENCES "admission_applications"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_application_marks" ADD CONSTRAINT "admission_application_marks_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "admission_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_application_marks" ADD CONSTRAINT "admission_application_marks_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_test_setups" ADD CONSTRAINT "admission_test_setups_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_test_setup_subjects" ADD CONSTRAINT "admission_test_setup_subjects_setup_id_fkey" FOREIGN KEY ("setup_id") REFERENCES "admission_test_setups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_test_setup_subjects" ADD CONSTRAINT "admission_test_setup_subjects_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_test_campus_rules" ADD CONSTRAINT "admission_test_campus_rules_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Not expressible in schema.prisma (copied into test/db/db-only-objects.sql) ──

-- One class-wide setup (discipline null) per class; @@unique([class_id, discipline]) lets NULLs repeat.
CREATE UNIQUE INDEX "admission_test_setups_class_base_key" ON "admission_test_setups"("class_id") WHERE "discipline" IS NULL;
ALTER TABLE "admission_test_setups" ADD CONSTRAINT "admission_test_setups_pass_mark_chk"
  CHECK ("pass_mark" IS NULL OR ("pass_mark" >= 0 AND "pass_mark" <= 100));
ALTER TABLE "admission_test_setup_subjects" ADD CONSTRAINT "admission_test_setup_subjects_max_marks_chk" CHECK ("max_marks" > 0);
ALTER TABLE "admission_test_campus_rules" ADD CONSTRAINT "admission_test_campus_rules_chk"
  CHECK ("min_gap_days" >= 0 AND ("max_per_saturday" IS NULL OR "max_per_saturday" > 0)
         AND "test_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
ALTER TABLE "admission_application_marks" ADD CONSTRAINT "admission_application_marks_chk"
  CHECK ("max_marks" > 0 AND ("marks" IS NULL OR ("marks" >= 0 AND "marks" <= "max_marks")));
ALTER TABLE "admission_applications" ADD CONSTRAINT "admission_applications_test_time_chk"
  CHECK ("test_time" IS NULL OR "test_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
