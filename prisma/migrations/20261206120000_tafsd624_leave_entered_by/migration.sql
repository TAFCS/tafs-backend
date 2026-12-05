-- TAFSD-624: HR can put a staff member on leave without a request from them.
-- entered_by records the HR user who entered it; NULL means the employee applied.
-- Additive only.

-- AlterTable
ALTER TABLE "leave_requests" ADD COLUMN "entered_by" VARCHAR(255);

-- AddForeignKey
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_entered_by_fkey" FOREIGN KEY ("entered_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
