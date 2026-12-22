ALTER TABLE "sequence_steps" ADD COLUMN "wait_for_visit" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stage_rules" ADD COLUMN "visit_path" text;