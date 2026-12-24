-- 008: per-company settings (currency, fiscal year start, sales threshold).
--
-- One row per company, keyed by org_id, with a default row returned by the
-- tools until an admin saves settings. The same numbered file runs against
-- the shared database and every dedicated company database, so tools reach
-- settings through forTenant() and never know which tier they are on.
--
-- Forced row-level security applies to the connector role and the owner:
-- a company sees and writes only its own row. The connector may SELECT,
-- INSERT and UPDATE; it cannot DELETE rows (a company has no delete-settings
-- tool) and cannot TRUNCATE, which row-level security does not cover.

CREATE TABLE public.company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD'
    CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint NOT NULL DEFAULT 1
    CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL
);

REVOKE ALL ON TABLE public.company_settings FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE ON TABLE public.company_settings TO app_connector;
REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, app_connector;

-- Row-level security does not cover TRUNCATE; take it from the owner too.
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_settings FROM %I',
    current_user
  );
END
$$;

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
