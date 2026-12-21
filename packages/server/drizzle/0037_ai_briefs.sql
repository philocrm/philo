CREATE TABLE `ai_briefs` (
	`lead_id` integer PRIMARY KEY NOT NULL,
	`text` text NOT NULL,
	`input_hash` text NOT NULL,
	`model` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
