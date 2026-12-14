-- CreateEnum
CREATE TYPE "PayrollAdjustmentPaidVia" AS ENUM ('IBFT', 'CASH', 'CHEQUE');

-- AlterTable
ALTER TABLE "payroll_adjustments" ADD COLUMN     "paid_reference" VARCHAR(100),
ADD COLUMN     "paid_via" "PayrollAdjustmentPaidVia";

