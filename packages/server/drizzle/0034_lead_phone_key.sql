ALTER TABLE `leads` ADD `phone_key` text;--> statement-breakpoint
CREATE INDEX `leads_phone_key_idx` ON `leads` (`phone_key`);--> statement-breakpoint
-- Backfill: leads/phone-key.ts for the separators phones are written with.
-- SQLite has no regexp_replace; a number with any other character waits
-- until its lead's phone is next edited.
UPDATE `leads` SET `phone_key` = (
  SELECT CASE WHEN length(d) >= 7 AND d NOT GLOB '*[^0-9]*' THEN substr(d, -10) END
  FROM (SELECT replace(replace(replace(replace(replace(replace(replace(`phone`, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), '/', '') AS d)
) WHERE `phone` IS NOT NULL;
