-- 007: the tenant registry: which isolation tier each company is on and
-- which Hyperdrive binding routes its queries.
--
-- Every company starts on shared tables with forced row-level security
-- (tier `shared`, binding `HYPERDRIVE`). An enterprise company that has a
-- contract for its own database gets a row with tier `dedicated` and binding
-- `HYPERDRIVE_ENTERPRISE`. A missing row means shared, so a new company needs
-- no insert; only a move to a dedicated database writes a row.
--
-- The table lives in the shared database because the router reads it before
-- it knows which database to open. The same numbered migrations are applied
-- to every tenant database, so a dedicated database gets this table too.
--
-- RLS is forced on this table like every other table carrying org_id. The
-- connector role may only SELECT its own company's row; it cannot change its
-- own route. The router reads the row inside a transaction with app.tenant_id
-- set from the verified token.

CREATE TABLE public.tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL DEFAULT 'shared'
    CHECK (tier IN ('shared', 'dedicated')),
  database_binding text NOT NULL DEFAULT 'HYPERDRIVE'
    CHECK (database_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE'))
);

-- A dedicated binding is declared in cloudflare.config.ts. When a new
-- enterprise database is added, add its binding there and to DATABASE_BINDINGS
-- in src/tenant-router.ts, and widen the CHECK above in a new numbered file.

GRANT SELECT ON TABLE public.tenants TO app_connector;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.tenants FROM PUBLIC, app_connector;

-- Row-level security does not cover TRUNCATE; take it from the owner too.
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.tenants FROM %I',
    current_user
  );
END
$$;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
