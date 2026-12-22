ALTER TABLE `sequence_steps` ADD `wait_for_visit` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `stage_rules` ADD `visit_path` text;