CREATE TABLE `lead_sequence_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lead_id` integer NOT NULL,
	`stage_id` integer NOT NULL,
	`next_step` integer DEFAULT 0 NOT NULL,
	`next_at` integer,
	`status` text NOT NULL,
	`stop_reason` text,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `lead_sequence_runs_lead_idx` ON `lead_sequence_runs` (`lead_id`);--> statement-breakpoint
CREATE INDEX `lead_sequence_runs_due_idx` ON `lead_sequence_runs` (`status`,`next_at`);--> statement-breakpoint
CREATE TABLE `sequence_steps` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`stage_id` integer NOT NULL,
	`position` integer NOT NULL,
	`delay_minutes` integer NOT NULL,
	`channel` text DEFAULT 'email' NOT NULL,
	`subject` text DEFAULT '' NOT NULL,
	`body` text NOT NULL,
	`send_mode` text DEFAULT 'draft' NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sequence_steps_stage_idx` ON `sequence_steps` (`stage_id`,`position`);--> statement-breakpoint
CREATE TABLE `stage_sequences` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`stage_id` integer NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`business_hours` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stage_sequences_stage_idx` ON `stage_sequences` (`stage_id`);