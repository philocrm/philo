CREATE TABLE `conversion_website_contexts` (
	`lead_id` integer PRIMARY KEY NOT NULL,
	`event_id` text,
	`event_source_url` text,
	`client_user_agent` text,
	`client_ip_address` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
