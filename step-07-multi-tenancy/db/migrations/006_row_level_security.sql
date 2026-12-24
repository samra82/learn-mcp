-- 006: forced row-level security on every business table.
--
-- Every business table gets ENABLE and FORCE ROW LEVEL SECURITY, and one
-- policy for ALL roles (TO PUBLIC, not only the connector role):
--
--   USING      (org_id = current_setting('app.tenant_id', true))
--   WITH CHECK (org_id = current_setting('app.tenant_id', true))
--
-- The tool's forTenant() helper sets app.tenant_id with set_config(..., true)
-- inside a transaction, using the company from the verified token as a bound
-- parameter. With set_config's third argument true the setting lasts only for
-- that transaction, so a pooled connection never carries one company's setting
-- into the next call.
--
-- Fail closed: current_setting('app.tenant_id', true) returns null when no
-- company has been set, and org_id = null is never true. A query with no
-- company set sees no rows and a write is refused.
--
-- FORCE applies the policies to the table owner too. On Neon the owner role
-- also has BYPASSRLS, but the seed and migration scripts still set the company
-- the same way so they work under any owner role.

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.customers
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.categories
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.orders
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
