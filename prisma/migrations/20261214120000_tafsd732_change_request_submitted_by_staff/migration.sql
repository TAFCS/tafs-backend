-- TAFSD-732: a change request raised by a super admin acting as the parent
-- records who did it, so the review page can say so. Additive only: two
-- nullable columns, empty for every request a real parent sent.

-- AlterTable
ALTER TABLE "parent_change_requests" ADD COLUMN     "submitted_by_staff_id" VARCHAR(255),
ADD COLUMN     "submitted_by_staff_name" VARCHAR(255);
