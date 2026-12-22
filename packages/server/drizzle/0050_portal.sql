CREATE TABLE `portal_links` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lead_id` integer NOT NULL,
	`token` text NOT NULL,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `portal_links_token_idx` ON `portal_links` (`token`);--> statement-breakpoint
CREATE INDEX `portal_links_lead_idx` ON `portal_links` (`lead_id`);--> statement-breakpoint
ALTER TABLE `stages` ADD `portal_label` text;--> statement-breakpoint
ALTER TABLE `stages` ADD `portal_message` text;