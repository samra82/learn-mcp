-- 009: search by meaning with pgvector.
--
-- Two things share one Neon database and one set of row-level security rules:
--
--   policy_documents   one row per policy document a company has loaded
--   policy_passages    one row per rule of a document, with the rule's line
--                      number and its 1,024-number embedding
--
--   products.description            a plain sentence about the product
--   products.description_embedding  that sentence's embedding, for search by
--                                   meaning ("something cold for drinks")
--
-- The embedding model is `@cf/baai/bge-m3` on Workers AI, which returns
-- 1,024 numbers. The vector columns must declare the same 1,024 dimensions;
-- Postgres refuses a vector of another length rather than silently comparing
-- it.
--
-- Every row carries org_id, and forced row-level security applies to both the
-- connector role and the table owner. The connector may read, insert, update
-- and delete its company's rows (add_policy_document replaces a document) and
-- may not TRUNCATE, which row-level security does not cover. No separate
-- vector database, no second copy of the documents and no second isolation
-- model: this is the same database and the same rules as step 6.

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE public.products
  ADD COLUMN description text
    CHECK (description IS NULL OR length(trim(description)) > 0),
  ADD COLUMN description_embedding vector(1024);

-- One plain sentence for each sample product in the demo company. The
-- embedding for each sentence is filled by `npm run embed`, not written here,
-- so the migration does not depend on a network call. Other companies created
-- later copy these descriptions with `npm run db:seed` or embed their own.
UPDATE public.products AS p
   SET description = sample.description
  FROM (
    VALUES
      ('P-01', 'A flaky almond croissant baked fresh for cafes and breakfast counters.'),
      ('P-02', 'A smooth cold brew coffee concentrate in a one-litre bottle, served chilled over ice.'),
      ('P-03', 'A case of five hundred compostable takeaway cup lids sized for twelve-ounce drinks.'),
      ('P-04', 'A one-kilogram bag of dark-roasted espresso coffee beans for espresso machines.'),
      ('P-05', 'A pack of two hundred fifty brown kraft paper carry bags for takeaway orders.'),
      ('P-06', 'A one-litre carton of barista oat milk for coffee and tea drinks.'),
      ('P-07', 'A five-hundred-gram jar of organic wildflower honey for sweetening drinks and baking.'),
      ('P-08', 'A case of five hundred disposable twelve-ounce paper cups for hot takeaway drinks.'),
      ('P-09', 'A one-kilogram bag of unrefined raw cane sugar for baking and hot drinks.'),
      ('P-10', 'A crusty artisan sourdough loaf baked slowly with a tangy starter.'),
      ('P-11', 'A one-kilogram bag of whole bean house blend coffee roasted for wholesale cafes.')
  ) AS sample(product_id, description)
 WHERE p.org_id = 'demo-stockroom'
   AND p.product_id = sample.product_id;

CREATE TABLE public.policy_documents (
  org_id      text NOT NULL,
  document_id text NOT NULL,
  title       text NOT NULL CHECK (length(trim(title)) > 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id      text NOT NULL,
  document_id text NOT NULL,
  line        integer NOT NULL CHECK (line > 0),
  content     text NOT NULL CHECK (length(trim(content)) > 0),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

COMMENT ON TABLE public.policy_documents IS
  'One row per policy document of a company; the company is in the key.';
COMMENT ON TABLE public.policy_passages IS
  'One row per rule of a policy document, with its line number and embedding.';
COMMENT ON COLUMN public.products.description IS
  'One plain sentence describing the product for search by meaning.';
COMMENT ON COLUMN public.products.description_embedding IS
  'The bge-m3 embedding (1,024 dimensions) of products.description.';

-- Least privilege. The connector may read and write its company's policy rows
-- (including DELETE so replacing a document is one transaction), never change
-- the schema and never TRUNCATE.
REVOKE ALL ON TABLE public.policy_documents, public.policy_passages
  FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.policy_documents, public.policy_passages
  TO app_connector;
REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages
  FROM PUBLIC, app_connector;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages FROM %I',
    current_user
  );
END
$$;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
