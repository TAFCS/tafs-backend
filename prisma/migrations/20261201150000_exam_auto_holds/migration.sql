-- TAFSD-633: counter deposits taken with "Don't release yet", so the sweep never releases them.
CREATE TABLE "exam_auto_holds" (
    "deposit_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "exam_auto_holds_pkey" PRIMARY KEY ("deposit_id")
);
ALTER TABLE "exam_auto_holds" ADD CONSTRAINT "exam_auto_holds_deposit_id_fkey"
    FOREIGN KEY ("deposit_id") REFERENCES "deposits"("id") ON DELETE CASCADE ON UPDATE CASCADE;
