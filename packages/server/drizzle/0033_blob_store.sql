CREATE TABLE `blob_deletions` (
	`blob_key` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_held_attachments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`message_id` integer NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`size` integer NOT NULL,
	`data` blob,
	`blob_key` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `lead_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_held_attachments`("id", "message_id", "filename", "content_type", "size", "data", "blob_key", "created_at") SELECT "id", "message_id", "filename", "content_type", "size", "data", NULL, "created_at" FROM `held_attachments`;--> statement-breakpoint
DROP TABLE `held_attachments`;--> statement-breakpoint
ALTER TABLE `__new_held_attachments` RENAME TO `held_attachments`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `held_attachments_message_idx` ON `held_attachments` (`message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `held_attachments_blob_key_idx` ON `held_attachments` (`blob_key`);--> statement-breakpoint
ALTER TABLE `lead_attachments` ADD `blob_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `lead_attachments_blob_key_idx` ON `lead_attachments` (`blob_key`);--> statement-breakpoint
-- ADR-0027: a row's bytes outlive it until the blob sweep deletes them. Every
-- way a row goes, its own delete or a lead's or message's cascade, queues its
-- key here in the same transaction.
CREATE TRIGGER `lead_attachments_blob_gone` AFTER DELETE ON `lead_attachments`
WHEN old.`blob_key` IS NOT NULL BEGIN
  INSERT OR IGNORE INTO `blob_deletions` (`blob_key`, `created_at`) VALUES (old.`blob_key`, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;--> statement-breakpoint
CREATE TRIGGER `held_attachments_blob_gone` AFTER DELETE ON `held_attachments`
WHEN old.`blob_key` IS NOT NULL BEGIN
  INSERT OR IGNORE INTO `blob_deletions` (`blob_key`, `created_at`) VALUES (old.`blob_key`, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
