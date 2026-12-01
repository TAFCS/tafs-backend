-- TAFSD-639: a bulk voucher job holds back a student who still owes fees dated
-- two or more months before the voucher month. One row per student per held
-- month, so the parent app can say the voucher is on hold and why.

-- CreateTable
CREATE TABLE "voucher_holds" (
    "id" SERIAL NOT NULL,
    "student_cc" INTEGER NOT NULL,
    "fee_date" DATE NOT NULL,
    "bulk_voucher_job_id" INTEGER,
    "old_arrears_amount" DECIMAL(12,2) NOT NULL,
    "oldest_unpaid_fee_date" DATE,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voucher_holds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "voucher_holds_student_cc_fee_date_key" ON "voucher_holds"("student_cc", "fee_date");

-- AddForeignKey
ALTER TABLE "voucher_holds" ADD CONSTRAINT "voucher_holds_student_cc_fkey" FOREIGN KEY ("student_cc") REFERENCES "students"("cc") ON DELETE CASCADE ON UPDATE CASCADE;
