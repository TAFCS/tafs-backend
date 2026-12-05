-- TAFSD-672 / TAFSD-665: sub-campuses, per-campus student G.R. series, and the old G.R. kept
-- searchable after the K-series renumber. Additive only. gr_prefix stays NULL everywhere here, so
-- G.R. allocation keeps the legacy series until the renumber script sets the prefixes and renumbers
-- the students in one transaction.

-- AlterTable
ALTER TABLE "campuses" ADD COLUMN     "gr_prefix" VARCHAR(20);

-- AlterTable
ALTER TABLE "students" ADD COLUMN     "old_gr_number" VARCHAR(50);

-- CreateTable
CREATE TABLE "sub_campuses" (
    "id" SERIAL NOT NULL,
    "campus_id" INTEGER NOT NULL,
    "code" VARCHAR(10) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "address" TEXT,
    "uan_number" VARCHAR(40),
    "gr_prefix" VARCHAR(20),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sub_campuses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sub_campus_classes" (
    "sub_campus_id" INTEGER NOT NULL,
    "campus_id" INTEGER NOT NULL,
    "class_id" INTEGER NOT NULL,

    CONSTRAINT "sub_campus_classes_pkey" PRIMARY KEY ("sub_campus_id","class_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sub_campuses_code_key" ON "sub_campuses"("code");

-- CreateIndex
CREATE INDEX "sub_campuses_campus_id_idx" ON "sub_campuses"("campus_id");

-- CreateIndex
CREATE UNIQUE INDEX "sub_campuses_campus_id_name_key" ON "sub_campuses"("campus_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "sub_campuses_id_campus_id_key" ON "sub_campuses"("id", "campus_id");

-- CreateIndex
CREATE UNIQUE INDEX "sub_campus_classes_campus_id_class_id_key" ON "sub_campus_classes"("campus_id", "class_id");

-- CreateIndex
CREATE INDEX "idx_students_old_gr_number" ON "students"("old_gr_number");

-- AddForeignKey
ALTER TABLE "sub_campuses" ADD CONSTRAINT "sub_campuses_campus_id_fkey" FOREIGN KEY ("campus_id") REFERENCES "campuses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sub_campus_classes" ADD CONSTRAINT "sub_campus_classes_sub_campus_id_campus_id_fkey" FOREIGN KEY ("sub_campus_id", "campus_id") REFERENCES "sub_campuses"("id", "campus_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sub_campus_classes" ADD CONSTRAINT "sub_campus_classes_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;


ALTER TABLE "sub_campuses" ADD CONSTRAINT "sub_campuses_gr_prefix_format" CHECK ("gr_prefix" IS NULL OR "gr_prefix" ~ '^[A-Z0-9]+(-[A-Z0-9]+)*-$');
ALTER TABLE "campuses" ADD CONSTRAINT "campuses_gr_prefix_format" CHECK ("gr_prefix" IS NULL OR "gr_prefix" ~ '^[A-Z0-9]+(-[A-Z0-9]+)*-$');

-- Johar's four sub-campuses (#kaam-waam (105), 5 Dec). They inherit Johar's address, UAN and G.R.
-- series. TAFSAL covers AS and A2, the A-Level classes Johar offers.
INSERT INTO "sub_campuses" ("campus_id", "code", "name")
SELECT c.id, v.code, v.name
FROM "campuses" c
CROSS JOIN (VALUES ('GEJ-C2', 'Campus 2'), ('GEJ-C3', 'Campus 3'), ('GEJ-C4', 'Campus 4'), ('TAFSAL', 'TAFSAL')) AS v(code, name)
WHERE c.campus_code = 'GEJ'
ON CONFLICT DO NOTHING;

INSERT INTO "sub_campus_classes" ("sub_campus_id", "campus_id", "class_id")
SELECT s.id, s.campus_id, cc.class_id
FROM "sub_campuses" s
JOIN "campus_classes" cc ON cc.campus_id = s.campus_id
JOIN "classes" k ON k.id = cc.class_id
WHERE s.code = 'TAFSAL' AND k.class_code IN ('AS', 'A2')
ON CONFLICT DO NOTHING;
