-- 010: vector indexes for search by meaning.
--
-- Both search tools order rows by cosine distance (`<=>`):
--
--   policy_passages.embedding         search_sales_policy
--   products.description_embedding    find_products
--
-- HNSW is an approximate nearest-neighbour index. It makes finding close
-- vectors fast on a large table without comparing every row, and it is
-- approximate: with the default settings it can miss a true nearest neighbour.
-- The planner only chooses it when the table is large enough and the ORDER BY
-- matches the index operator class (`vector_cosine_ops`); on the small demo
-- tables it usually keeps the exact sequential scan, which is fast at that
-- size. Row-level security still filters the rows before any row is returned,
-- and every search query also filters org_id from the verified tenant.
--
-- IF NOT EXISTS keeps the migration safe on a branch that already has one of
-- these indexes from an earlier experiment. The indexes do not widen access:
-- they are owned by the migration owner, not app_connector, and the connector
-- only has DML on the tables.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);
