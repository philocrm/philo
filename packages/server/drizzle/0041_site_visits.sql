CREATE TABLE `site_page_views` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`visit_id` integer NOT NULL,
	`path` text NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`visit_id`) REFERENCES `site_visits`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `site_page_views_visit_idx` ON `site_page_views` (`visit_id`,`at`);--> statement-breakpoint
CREATE TABLE `site_visitors` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`visitor_id` text NOT NULL,
	`lead_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `site_visitors_visitor_idx` ON `site_visitors` (`visitor_id`);--> statement-breakpoint
CREATE INDEX `site_visitors_lead_idx` ON `site_visitors` (`lead_id`);--> statement-breakpoint
CREATE TABLE `site_visits` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`visitor_id` text NOT NULL,
	`lead_id` integer,
	`started_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`landing_path` text NOT NULL,
	`referrer_host` text,
	`attribution` text DEFAULT '{}' NOT NULL,
	`page_count` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `site_visits_visitor_idx` ON `site_visits` (`visitor_id`,`last_at`);--> statement-breakpoint
CREATE INDEX `site_visits_lead_idx` ON `site_visits` (`lead_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `site_visits_last_idx` ON `site_visits` (`last_at`);