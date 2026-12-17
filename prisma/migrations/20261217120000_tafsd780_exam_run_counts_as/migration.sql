-- TAFSD-780: a paper's share of its subject's total. Null = its own max marks.
ALTER TABLE "exam_run_items" ADD COLUMN "counts_as" DECIMAL(7,2);
ALTER TABLE "exam_run_items" ADD CONSTRAINT "exam_run_items_counts_as_chk" CHECK ("counts_as" IS NULL OR "counts_as" > 0);
