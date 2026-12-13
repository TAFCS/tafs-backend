-- TAFSD-726: payroll adjustments, a difference paid to (+) or recovered from
-- (-) an employee in the same payroll or a later one.
-- TAFSD-727: RETURN on the security deposit ledger (over-collected NPD given back).
-- Additive only.

ALTER TYPE "SecurityDepositTransactionType" ADD VALUE IF NOT EXISTS 'RETURN';

CREATE TYPE "PayrollAdjustmentKind" AS ENUM ('NPD_RETURN', 'OVERTIME', 'DEDUCTION_CORRECTION', 'OTHER');
CREATE TYPE "PayrollAdjustmentStatus" AS ENUM ('PENDING', 'APPLIED', 'PAID', 'CANCELLED');

CREATE TABLE "payroll_adjustments" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "created_on_run_id" INTEGER,
    "payroll_run_id" INTEGER,
    "apply_period_start" DATE NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "kind" "PayrollAdjustmentKind" NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" "PayrollAdjustmentStatus" NOT NULL,
    "paid_at" TIMESTAMP(6),
    "paid_by" VARCHAR(255),
    "paid_with_line" BOOLEAN NOT NULL DEFAULT false,
    "carried_from_id" INTEGER,
    "deposit_transaction_id" INTEGER,
    "created_by" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,
    "cancelled_by" VARCHAR(255),
    "cancelled_at" TIMESTAMP(6),
    "cancel_reason" VARCHAR(500),

    CONSTRAINT "payroll_adjustments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payroll_adjustments_deposit_transaction_id_key" ON "payroll_adjustments"("deposit_transaction_id");
CREATE INDEX "payroll_adjustments_employee_id_status_idx" ON "payroll_adjustments"("employee_id", "status");
CREATE INDEX "payroll_adjustments_payroll_run_id_employee_id_idx" ON "payroll_adjustments"("payroll_run_id", "employee_id");

ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_payroll_run_id_fkey" FOREIGN KEY ("payroll_run_id") REFERENCES "payroll_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_created_on_run_id_fkey" FOREIGN KEY ("created_on_run_id") REFERENCES "payroll_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_carried_from_id_fkey" FOREIGN KEY ("carried_from_id") REFERENCES "payroll_adjustments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
