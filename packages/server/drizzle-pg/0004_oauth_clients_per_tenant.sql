ALTER TABLE "access_tokens" DROP CONSTRAINT "access_tokens_client_id_oauth_clients_client_id_fk";
--> statement-breakpoint
ALTER TABLE "authorization_codes" DROP CONSTRAINT "authorization_codes_client_id_oauth_clients_client_id_fk";
--> statement-breakpoint
ALTER TABLE "refresh_tokens" DROP CONSTRAINT "refresh_tokens_client_id_oauth_clients_client_id_fk";
--> statement-breakpoint
-- ADR-0029: a client id is unique per tenant, and a grant names its client in its own tenant.
ALTER TABLE "oauth_clients" DROP CONSTRAINT "oauth_clients_pkey";--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_tenant_client_pk" PRIMARY KEY("tenant_id","client_id");--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_tenant_client_fk" FOREIGN KEY ("tenant_id","client_id") REFERENCES "public"."oauth_clients"("tenant_id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authorization_codes" ADD CONSTRAINT "authorization_codes_tenant_client_fk" FOREIGN KEY ("tenant_id","client_id") REFERENCES "public"."oauth_clients"("tenant_id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_tenant_client_fk" FOREIGN KEY ("tenant_id","client_id") REFERENCES "public"."oauth_clients"("tenant_id","client_id") ON DELETE cascade ON UPDATE no action;