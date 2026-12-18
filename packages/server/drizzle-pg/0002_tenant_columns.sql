ALTER TABLE "access_tokens" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "account_links" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "authorization_codes" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "blob_deletions" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "conversion_connections" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "conversion_sends" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "conversion_suppressions" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "email_templates" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "funnel_checklist_items" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "funnel_fields" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "held_attachments" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "intake_forms" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "lead_attachment_blobs" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "lead_attachments" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "lead_events" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "lead_messages" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "pipelines" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "saved_views" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "stage_rules" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "stages" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN "tenant_id" text DEFAULT current_setting('philo.tenant_id') NOT NULL;--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_email_unique";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_external_subject_unique";--> statement-breakpoint
DROP INDEX "conversion_suppressions_kind_hash_idx";--> statement-breakpoint
DROP INDEX "lead_messages_message_id_idx";--> statement-breakpoint
DROP INDEX "push_subscriptions_endpoint_idx";--> statement-breakpoint
ALTER TABLE "settings" DROP CONSTRAINT "settings_pkey";--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_tenant_key_pk" PRIMARY KEY("tenant_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "users_tenant_email_idx" ON "users" USING btree ("tenant_id","email");--> statement-breakpoint
CREATE UNIQUE INDEX "users_tenant_external_subject_idx" ON "users" USING btree ("tenant_id","external_subject");--> statement-breakpoint
CREATE UNIQUE INDEX "conversion_suppressions_kind_hash_idx" ON "conversion_suppressions" USING btree ("tenant_id","kind","hash");--> statement-breakpoint
CREATE UNIQUE INDEX "lead_messages_message_id_idx" ON "lead_messages" USING btree ("tenant_id","message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_endpoint_idx" ON "push_subscriptions" USING btree ("tenant_id","endpoint");
