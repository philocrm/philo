ALTER TABLE "leads" ADD COLUMN "phone_key" text;--> statement-breakpoint
CREATE INDEX "leads_phone_key_idx" ON "leads" USING btree ("phone_key");--> statement-breakpoint
-- Backfill: leads/phone-key.ts.
UPDATE "leads" SET "phone_key" = CASE
  WHEN length(regexp_replace("phone", '\D', '', 'g')) >= 7 THEN right(regexp_replace("phone", '\D', '', 'g'), 10)
END WHERE "phone" IS NOT NULL;
