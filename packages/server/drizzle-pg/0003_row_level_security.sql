-- Row-level security — ADR-0027. Every table that carries a tenant_id (all of
-- Philo's own tables, drizzle-pg/0002) shows and accepts only the rows of the
-- business named by the connection's `philo.tenant_id` setting, which the
-- backend sets from the tenant context. A query that forgets a WHERE cannot
-- reach another business's rows, and with the setting missing every query
-- fails rather than seeing everything.
--
-- FORCE applies the policy to the tables' owner too, the role Philo connects
-- and migrates as. Only a superuser or a BYPASSRLS role is exempt, so Philo
-- must not connect as one (docs/DEPLOYMENT.md). Hand-written, so drizzle-kit
-- never diffs it; a new table needs its own statements in a later migration,
-- which test/pg-tenancy.test.ts checks.
DO $$
DECLARE
  "t" text;
BEGIN
  FOR "t" IN
    SELECT "table_name" FROM "information_schema"."columns"
    WHERE "table_schema" = 'public' AND "column_name" = 'tenant_id'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', "t");
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', "t");
    EXECUTE format(
      'CREATE POLICY "philo_tenant" ON %I USING ("tenant_id" = current_setting(''philo.tenant_id'')) WITH CHECK ("tenant_id" = current_setting(''philo.tenant_id''))',
      "t"
    );
  END LOOP;
END
$$;
