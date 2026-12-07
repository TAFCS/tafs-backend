-- TAFSD-697: UBL collects EC vouchers by CC once no school-fee voucher is pending.
-- Additive only: old code never reads either column, and every existing UBL log
-- row is an academic one.

-- A super admin's order for a student's open EC vouchers at UBL (1 first; null last, oldest first).
ALTER TABLE "ec_vouchers" ADD COLUMN "ubl_rank" INTEGER;

-- Which tables a UBL log row's voucher_id / deposit_id point at.
ALTER TABLE "ubl_transactions" ADD COLUMN "fee_kind" VARCHAR(10) NOT NULL DEFAULT 'ACADEMIC';
ALTER TABLE "ubl_transactions" ADD CONSTRAINT "ubl_transactions_fee_kind_check" CHECK ("fee_kind" IN ('ACADEMIC', 'EC'));
