CREATE TABLE `agent_event_subscriptions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` text NOT NULL,
	`user_id` integer NOT NULL,
	`actor` text NOT NULL,
	`name` text NOT NULL,
	`arguments` text NOT NULL,
	`url` text NOT NULL,
	`secret` text NOT NULL,
	`previous_secret` text,
	`previous_secret_until` integer,
	`position` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_delivery_at` integer,
	`last_error` text,
	`failed_since` integer,
	`suspended_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_event_subscriptions_key_idx` ON `agent_event_subscriptions` (`key`);--> statement-breakpoint
CREATE INDEX `agent_event_subscriptions_user_idx` ON `agent_event_subscriptions` (`user_id`);--> statement-breakpoint
CREATE TABLE `agent_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` text NOT NULL,
	`name` text NOT NULL,
	`lead_id` integer NOT NULL,
	`funnel_id` integer NOT NULL,
	`actor` text NOT NULL,
	`data` text NOT NULL,
	`occurred_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_events_name_idx` ON `agent_events` (`name`,`id`);--> statement-breakpoint
CREATE INDEX `agent_events_occurred_idx` ON `agent_events` (`occurred_at`);