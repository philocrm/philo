CREATE TABLE `lead_channel_identities` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lead_id` integer NOT NULL,
	`channel` text NOT NULL,
	`address` text NOT NULL,
	`created_at` integer NOT NULL,
	`opted_out_at` integer,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lead_channel_identities_address_idx` ON `lead_channel_identities` (`channel`,`address`);--> statement-breakpoint
CREATE INDEX `lead_channel_identities_lead_idx` ON `lead_channel_identities` (`lead_id`);--> statement-breakpoint
ALTER TABLE `lead_messages` ADD `channel` text DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE `lead_messages` ADD `external_id` text;