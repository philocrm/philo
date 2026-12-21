CREATE TABLE "ai_briefs" (
	"tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL,
	"lead_id" integer NOT NULL,
	"text" text NOT NULL,
	"input_hash" text NOT NULL,
	"model" text NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "ai_briefs_tenant_lead_pk" PRIMARY KEY("tenant_id","lead_id")
);
--> statement-breakpoint
ALTER TABLE "ai_briefs" ADD CONSTRAINT "ai_briefs_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Row-level security for the new table, as drizzle-pg/0003 does for the rest.
ALTER TABLE "ai_briefs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_briefs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "philo_tenant" ON "ai_briefs" USING ("tenant_id" = current_setting('philo.tenant_id')) WITH CHECK ("tenant_id" = current_setting('philo.tenant_id'));
