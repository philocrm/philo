CREATE TABLE `web_chat_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` integer NOT NULL,
	`direction` text NOT NULL,
	`body` text NOT NULL,
	`actor` text NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`chat_id`) REFERENCES `web_chats`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `web_chat_messages_chat_idx` ON `web_chat_messages` (`chat_id`,`at`);--> statement-breakpoint
CREATE TABLE `web_chats` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`visitor_id` text,
	`lead_id` integer,
	`status` text DEFAULT 'open' NOT NULL,
	`origin` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `web_chats_public_idx` ON `web_chats` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `web_chats_token_idx` ON `web_chats` (`token_hash`);--> statement-breakpoint
CREATE INDEX `web_chats_lead_idx` ON `web_chats` (`lead_id`);--> statement-breakpoint
CREATE INDEX `web_chats_last_idx` ON `web_chats` (`status`,`last_at`);