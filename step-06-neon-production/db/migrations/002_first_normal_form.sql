-- 002: first normal form (1NF).
--
-- Rule: every cell holds one value, there are no repeating groups such as
-- "product1, product2", and each row is one instance of the thing the table
-- describes. Postgres cannot enforce 1NF itself, because text can always hold
-- a list; 1NF is a design rule we enforce by splitting the data.
--
-- What breaks it: in staging.flat_sales, product_name, product_category and
-- product_price hold lists in four rows, separated by "; ":
--
--   SO-2026-006  Wholesale Coffee Beans 1kg; Paper Cups 12oz (500)
--   SO-2026-009  Sourdough Loaf; Almond Croissant
--   SO-2026-016  Oat Milk 1L; Kraft Takeaway Bags (250); Compostable Lids 12oz (500)
--   SO-2026-020  Raw Cane Sugar 1kg; Organic Honey 500g
--
-- No query can price or count those cells: one cell contains several products
-- with several prices. The fix is to split each list into one row per product
-- line, keeping the three lists aligned by position.
--
-- Result: staging.flat_sales_1nf has one row per order line (77 instead of
-- 72). It is still flat on purpose: the customer's details and the product's
-- category and price are repeated on every line, so 2NF has work left to do.

CREATE TABLE staging.flat_sales_1nf (
  order_id         text NOT NULL,
  order_date       date NOT NULL,
  line_no          integer NOT NULL CHECK (line_no > 0),
  customer_name    text NOT NULL,
  customer_email   text NOT NULL,
  customer_city    text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  -- A real number now, not text: each cell holds exactly one price.
  product_price    numeric(10,2) NOT NULL CHECK (product_price > 0),
  quantity         integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, line_no)
);

COMMENT ON TABLE staging.flat_sales_1nf IS
  'The flat sheet in first normal form: one row per product line, lists split. Customer and product details are still repeated.';

INSERT INTO staging.flat_sales_1nf
  (order_id, order_date, line_no, customer_name, customer_email, customer_city,
   product_name, product_category, product_price, quantity)
SELECT
  f.order_id,
  f.order_date,
  row_number() OVER (PARTITION BY f.order_id ORDER BY f.row_id, p.ordinality) AS line_no,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  p.product_name,
  p.product_category,
  p.product_price::numeric(10,2),
  -- The sheet never said how a bundled quantity split, so each split line
  -- keeps the bundled quantity. Staging data only; the normalized tables
  -- store one quantity per product line.
  f.quantity
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, '; '),
  string_to_array(f.product_category, '; '),
  string_to_array(f.product_price, '; ')
) WITH ORDINALITY AS p(product_name, product_category, product_price, ordinality);

COMMENT ON COLUMN staging.flat_sales_1nf.line_no IS
  'Position of this product line within its order, 1..n.';
