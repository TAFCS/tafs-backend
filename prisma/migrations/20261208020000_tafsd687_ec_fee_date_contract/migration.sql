-- TAFSD-687 (contract): drop the bridge trigger that gave a new EC charge its
-- period as fee_date when the code inserting it didn't set one. Every insert
-- path sets fee_date itself now (ecDefaultFeeDate), so a missing one must fail
-- on NOT NULL rather than be defaulted to the 1st.
--
-- Applied on production by hand on 8 Dec 2026, after the TAFSD-687 backend was
-- live, and marked applied there (prisma migrate resolve). It came from
-- prisma/post-deploy/20261207130000_tafsd687_ec_fee_date_contract.sql.

DROP TRIGGER IF EXISTS "ec_student_charges_fee_date_default" ON "ec_student_charges";
DROP FUNCTION IF EXISTS "ec_student_charges_fee_date_default"();
