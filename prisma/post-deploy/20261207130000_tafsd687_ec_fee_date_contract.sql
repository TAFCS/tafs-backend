-- TAFSD-687 (contract). Run ONLY AFTER the TAFSD-687 backend is deployed and live:
-- the code before it inserts ec_student_charges without fee_date, and this trigger
-- is what fills it in. It is outside prisma/migrations on purpose, so
-- `prisma migrate deploy` can't run it early. Once the deploy is live, run it
-- against production, e.g.
--   psql "$PROD_URL" -v ON_ERROR_STOP=1 -1 -f prisma/post-deploy/20261207130000_tafsd687_ec_fee_date_contract.sql
-- then move it into prisma/migrations/<timestamp>_tafsd687_ec_fee_date_contract/migration.sql
-- and mark it applied (`prisma migrate resolve --applied <name>`), so fresh databases get it too.

DROP TRIGGER IF EXISTS "ec_student_charges_fee_date_default" ON "ec_student_charges";
DROP FUNCTION IF EXISTS "ec_student_charges_fee_date_default"();
