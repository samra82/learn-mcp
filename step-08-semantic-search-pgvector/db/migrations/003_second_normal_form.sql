-- 003: second normal form (2NF).
--
-- Rule: a table must already be in 1NF, and every non-key column must depend
-- on the whole primary key, not just part of it. A column that depends on
-- only one part of a composite key belongs in its own table, keyed by that
-- part.
--
-- What breaks it: staging.flat_sales_1nf has the composite key
-- (order_id, line_no). These columns depend on order_id alone:
--
--   order_date      one date per order
--   customer_name   one customer per order
--   customer_email  one customer per order
--   customer_city   one customer per order
--
-- So they are repeated on every line of the same order: change an order's
-- date or the customer's city and every line for that order must change too.
-- That is the same update anomaly as before, only smaller. product_name,
-- product_category, product_price and quantity depend on the whole key: they
-- describe this line, which product it is and how many, so they stay.
--
-- The fix: split the header from the lines.
--   staging.orders_2nf       one row per order      key: order_id
--   staging.order_lines_2nf  one row per order line key: (order_id, line_no)
--
-- 2NF is not the end. In orders_2nf, customer_name/email/city describe the
-- customer, not the order; in order_lines_2nf, category and price describe
-- the product, not the line. Those transitive dependencies are 3NF's job.

CREATE TABLE staging.orders_2nf (
  order_id       text PRIMARY KEY,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL
);

CREATE TABLE staging.order_lines_2nf (
  order_id         text NOT NULL REFERENCES staging.orders_2nf (order_id),
  line_no          integer NOT NULL CHECK (line_no > 0),
  product_name     text NOT NULL,
  product_category text NOT NULL,
  product_price    numeric(10,2) NOT NULL CHECK (product_price > 0),
  quantity         integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, line_no)
);

COMMENT ON TABLE staging.orders_2nf IS
  '2NF: the part of each order that depends on order_id alone (date and customer).';
COMMENT ON TABLE staging.order_lines_2nf IS
  '2NF: one row per product line, keyed by (order_id, line_no); product details are still repeated here.';

-- DISTINCT collapses the lines of one order back to a single header row.
-- The source data is consistent within an order, so this loses nothing.
INSERT INTO staging.orders_2nf
  (order_id, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
FROM staging.flat_sales_1nf;

INSERT INTO staging.order_lines_2nf
  (order_id, line_no, product_name, product_category, product_price, quantity)
SELECT
  order_id,
  line_no,
  product_name,
  product_category,
  product_price,
  quantity
FROM staging.flat_sales_1nf;
