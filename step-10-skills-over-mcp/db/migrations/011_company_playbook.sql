-- 011: per-company playbook (sales targets, product terms, sign-off steps).
--
-- One row per company, keyed by org_id. The server builds the company's
-- `company-playbook` skill from these rows, so every value is plain reference
-- text with tight length limits, never instructions. The same numbered file
-- runs against the shared database and every dedicated company database, and
-- tools reach the row through forTenant() without knowing which tier it is.
--
-- Forced row-level security applies to the connector role and the owner:
-- a company sees and writes only its own row. The connector may SELECT,
-- INSERT and UPDATE; it cannot DELETE rows and cannot TRUNCATE, which
-- row-level security does not cover.

CREATE TABLE public.company_playbook (
  org_id text PRIMARY KEY,
  sales_targets text NOT NULL DEFAULT ''
    CHECK (char_length(sales_targets) <= 600),
  product_terms text NOT NULL DEFAULT ''
    CHECK (char_length(product_terms) <= 1000),
  signoff_steps text NOT NULL DEFAULT ''
    CHECK (char_length(signoff_steps) <= 600),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL
);

REVOKE ALL ON TABLE public.company_playbook FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE ON TABLE public.company_playbook TO app_connector;
REVOKE TRUNCATE ON TABLE public.company_playbook FROM PUBLIC, app_connector;

-- Row-level security does not cover TRUNCATE; take it from the owner too.
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_playbook FROM %I',
    current_user
  );
END
$$;

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbook
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
