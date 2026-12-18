-- What the Postgres schema needs beyond the tables drizzle-kit generates, and
-- what SQLite migrations 0001-0033 did by hand: lead search, the blob store's
-- deletion queue triggers, and the default intake form. Hand-written, so
-- drizzle-kit never diffs it.

-- The JSON scalar values in a JSON text column, space-separated, for search —
-- what SQLite's FTS triggers build with json_tree. Keys are left out, so a
-- field's name is not a search term matching every lead that has it.
-- IMMUTABLE, so the generated column below may call it.
CREATE FUNCTION "philo_json_scalars"("doc" text, "strings_only" boolean) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(string_agg("value" #>> '{}', ' '), '')
  FROM jsonb_path_query(
    "doc"::jsonb,
    CASE WHEN "strings_only"
      THEN 'strict $.** ? (@.type() == "string")'
      ELSE 'strict $.** ? (@.type() != "object" && @.type() != "array")'
    END::jsonpath
  ) AS "value"
$$;
--> statement-breakpoint
-- Lead search — ADR-0022 over `tsvector`, as ADR-0027 chose. The same text as
-- SQLite's leads_fts: name, email, phone, every scalar in `fields` and
-- `details`, and the text answers in `field_values`. Punctuation splits words
-- as FTS5's unicode61 tokenizer does, so `dana@example.com` is three terms.
-- Declared IMMUTABLE (every call it makes depends only on its arguments) so
-- the generated column may use it.
CREATE FUNCTION "philo_lead_search"(
  "name" text, "email" text, "phone" text, "fields" text, "details" text, "field_values" text
) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT to_tsvector(
    'simple'::regconfig,
    regexp_replace(
      concat_ws(
        ' ',
        "name",
        "email",
        "phone",
        "philo_json_scalars"("fields", false),
        "philo_json_scalars"("details", false),
        "philo_json_scalars"("field_values", true)
      ),
      '[^[:alnum:]]+',
      ' ',
      'g'
    )
  )
$$;
--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "search" tsvector GENERATED ALWAYS AS (
  "philo_lead_search"("name", "email", "phone", "fields", "details", "field_values")
) STORED;
--> statement-breakpoint
CREATE INDEX "leads_search_idx" ON "leads" USING gin ("search");
--> statement-breakpoint
-- A row naming stored bytes is gone: queue the bytes for deletion — ADR-0027,
-- as SQLite migration 0033's triggers do.
CREATE FUNCTION "philo_blob_gone"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF old."blob_key" IS NOT NULL THEN
    INSERT INTO "blob_deletions" ("blob_key", "created_at") VALUES (old."blob_key", now())
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN old;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "lead_attachments_blob_gone" AFTER DELETE ON "lead_attachments"
FOR EACH ROW EXECUTE FUNCTION "philo_blob_gone"();
--> statement-breakpoint
CREATE TRIGGER "held_attachments_blob_gone" AFTER DELETE ON "held_attachments"
FOR EACH ROW EXECUTE FUNCTION "philo_blob_gone"();
--> statement-breakpoint
-- The form every instance starts with, as SQLite migration 0002 inserts it;
-- the first-boot seed puts it in the default funnel. The key is 48 hex
-- characters of randomness, like SQLite's lower(hex(randomblob(24))).
INSERT INTO "intake_forms" ("name", "form_key", "allowed_origins", "created_at")
SELECT
  'Default',
  replace(gen_random_uuid()::text, '-', '') || substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
  '["*"]',
  now()
WHERE NOT EXISTS (SELECT 1 FROM "intake_forms");
