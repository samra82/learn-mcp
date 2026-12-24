-- 005: a least-privilege connector role for the Worker.
--
-- The Worker should not connect as the owner role that runs migrations. This
-- role can read and write business rows, but it cannot change the schema, and
-- it is created here in SQL so it gets NOBYPASSRLS. A role created in the Neon
-- console or API joins neon_superuser, which has BYPASSRLS; BYPASSRLS skips
-- every row-level security policy, so that shortcut would silently undo step 6.
--
-- No password is set in this file. A password is set per Neon branch, outside
-- git, and never appears in a migration.
--
-- This migration also takes TRUNCATE away from the table owner: row-level
-- security does not apply to TRUNCATE, so if either role could truncate a
-- table, a bad query could empty another company's data.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_connector') THEN
    CREATE ROLE app_connector
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- The attributes above are set on creation. A CREATE ROLE that leaves out a
-- NO... option would still default to it; writing NOBYPASSRLS explicitly makes
-- the guarantee easy to read and review. (ALTER ROLE with some of these admin
-- options is refused to a non-superuser role on Neon.)

-- Connect to this database and use the app schemas. No CREATE on a schema, no
-- ownership and no role memberships (especially not neon_superuser).
DO $$
BEGIN
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO app_connector',
    current_database()
  );
END
$$;

GRANT USAGE ON SCHEMA public, staging TO app_connector;
REVOKE CREATE ON SCHEMA public, staging FROM app_connector;

-- The five business tables: read and write rows, never change the schema.
REVOKE ALL ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
FROM app_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO app_connector;

-- Shared sample sheet used only by compare_designs; it has no tenant rows.
GRANT SELECT ON TABLE staging.flat_sales TO app_connector;

-- RLS does not cover TRUNCATE. Take it from PUBLIC, the connector and the
-- owner (the owner can revoke its own ordinary privilege).
REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
FROM PUBLIC, app_connector;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.customers, public.categories, public.products, public.orders, public.order_items, staging.flat_sales FROM %I',
    current_user
  );
END
$$;
