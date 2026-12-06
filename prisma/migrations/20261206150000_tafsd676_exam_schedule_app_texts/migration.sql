-- TAFSD-676: admins write every parent-app text for a schedule. Existing schedules
-- get today's wording. The API requires every text on each save (the defaults
-- only fill rows made outside it). A schedule's auto-release message becomes its
-- card message.
ALTER TABLE "exam_schedules"
    ADD COLUMN "app_push_title" VARCHAR(80) NOT NULL DEFAULT '{DOC} ready',
    ADD COLUMN "app_push_body" VARCHAR(300) NOT NULL DEFAULT '{STUDENT_FULL}''s {ASSESSMENT} {DOC} is in the app.',
    ADD COLUMN "app_card_message" VARCHAR(500) NOT NULL DEFAULT 'Please check the papers, dates and timings.',
    ADD COLUMN "app_held_title" VARCHAR(80) NOT NULL DEFAULT '{DOC} on hold',
    ADD COLUMN "app_held_due" VARCHAR(400) NOT NULL DEFAULT '{STUDENT}''s {DOC} for {ASSESSMENT} is on hold: {AMOUNT_DUE} is due. Pay it and the {DOC} appears here automatically.',
    ADD COLUMN "app_held_due_unbilled" VARCHAR(400) NOT NULL DEFAULT '{STUDENT}''s {DOC} for {ASSESSMENT} is on hold: {AMOUNT_DUE} is due. A further {NOT_BILLED} has not been billed yet; please contact the school office about it.',
    ADD COLUMN "app_held_unbilled" VARCHAR(400) NOT NULL DEFAULT '{STUDENT}''s {DOC} for {ASSESSMENT} is on hold: {NOT_BILLED} in fees has not been billed yet. Please contact the school office.',
    ADD COLUMN "app_held_first_paper" VARCHAR(80) NOT NULL DEFAULT 'First paper: {FIRST_PAPER}',
    ADD COLUMN "app_held_button" VARCHAR(30) NOT NULL DEFAULT 'Pay fees';

UPDATE "exam_schedules"
SET "app_card_message" = "auto_release_message"
WHERE "auto_release_message" IS NOT NULL AND btrim("auto_release_message") <> '';

