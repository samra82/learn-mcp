-- 004: third normal form (3NF) and the real business tables.
--
-- Rule: a table must already be in 2NF, and no non-key column may depend on
-- another non-key column. Each fact lives in the one table for the thing it
-- describes, so there is a single place to change it and no way to record two
-- different versions of it.
--
-- What breaks it:
--
--   staging.orders_2nf
--     customer_name, customer_email and customer_city depend on each other
--     (on customer_email), not on order_id. One customer with six orders
--     repeats their name and city six times, and the November row of Cedar &
--     Sage Cafe still says Karachi while its other orders say Lahore. That is
--     the update anomaly surviving 2NF.
--
--   staging.order_lines_2nf
--     product_category and product_price depend on product_name, not on
--     (order_id, line_no). A price change has to be repeated on every line
--     that product was sold on, and a new product cannot exist without an
--     order line (the insert anomaly).
--
-- The fix is five tables in the public schema, each row owned by a company:
--
--   customers    (org_id, customer_id)              one company's customer
--   categories   (org_id, category_id)              one product category
--   products     (org_id, product_id)               one product in the catalog
--   orders       (org_id, order_id)                 one order placed
--   order_items  (org_id, order_id, product_id)     one product line in an order
--
-- org_id is the company (tenant) from step 4 and it is in every primary key.
-- That does two things at once:
--
--   * Two companies can both have customer C-01 without colliding.
--   * Every foreign key includes org_id, so an order can only point at a
--     customer of its own company and a line can only point at its own
--     company's product. Postgres refuses a cross-company reference, which is
--     the database half of tenant isolation (step 6 adds row-level security).
--
-- The one deliberate break from 3NF: order_items.unit_price. It looks like it
-- depends on products, so 3NF says keep only products.unit_price. We keep
-- both, because they answer different questions:
--
--   products.unit_price     what the product costs today
--   order_items.unit_price  what the customer was charged in this order
--
-- An invoice must not change when the catalog price changes, and last year's
-- revenue must stay what it was. So the sale price is copied deliberately at
-- the moment of sale. That is a controlled copy, with a reason, not the
-- accidental repetition the flat sheet had.

CREATE TABLE public.customers (
  org_id      text NOT NULL,
  customer_id text NOT NULL,
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  email       text NOT NULL CHECK (position('@' in email) > 1),
  city        text NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  -- One customer per company per email, so the same person cannot be entered twice.
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id      text NOT NULL,
  category_id text NOT NULL,
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id      text NOT NULL,
  product_id  text NOT NULL,
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  category_id text NOT NULL,
  -- The current catalog price. What was actually charged is on the order line.
  unit_price  numeric(10,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id      text NOT NULL,
  order_id    text NOT NULL,
  order_date  date NOT NULL,
  customer_id text NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id     text NOT NULL,
  order_id   text NOT NULL,
  product_id text NOT NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  -- The price charged in this sale: the deliberate copy explained above.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

-- The primary keys already start with org_id, which covers the usual
-- "this company's orders" lookups. These two indexes help the other direction:
-- a product's sales, and a customer's orders.
CREATE INDEX order_items_product_idx ON public.order_items (org_id, product_id);
CREATE INDEX orders_customer_idx ON public.orders (org_id, customer_id);

COMMENT ON TABLE public.customers IS 'One row per customer of a company; the company is in the key.';
COMMENT ON TABLE public.categories IS 'One row per product category of a company.';
COMMENT ON TABLE public.products IS 'One row per product in a company''s catalog, with the current price.';
COMMENT ON TABLE public.orders IS 'One row per order placed by a company''s customer.';
COMMENT ON TABLE public.order_items IS
  'One row per product in an order; unit_price is the price charged, copied on purpose.';

-- ---------------------------------------------------------------------------
-- Load the year of sample sales into the demo company.
--
-- ids are readable and stable: C-01, CAT-01, P-01. They only have to be
-- unique inside a company, because org_id leads every key.
-- ---------------------------------------------------------------------------
-- Customers: group the repeated names, emails and cities down to one row each.
-- Cedar & Sage Cafe appears with two cities, so we take the city from its most
-- recent order (Lahore, December). Normalization forces that choice: with one
-- row per customer, there can only be one city, and the fixed version has to
-- say which one it is.
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT
  'demo-stockroom',
  'C-' || lpad(row_number() OVER (ORDER BY latest.email)::text, 2, '0'),
  latest.customer_name,
  latest.email,
  latest.customer_city
FROM (
  SELECT DISTINCT ON (customer_email)
    customer_email AS email,
    customer_name,
    customer_city
  FROM staging.orders_2nf
  ORDER BY customer_email, order_date DESC, order_id DESC
) AS latest;

INSERT INTO public.categories (org_id, category_id, name)
SELECT
  'demo-stockroom',
  'CAT-' || lpad(row_number() OVER (ORDER BY name)::text, 2, '0'),
  name
FROM (SELECT DISTINCT product_category AS name FROM staging.order_lines_2nf) AS c;

-- Products: one row per product name. The flat data always gives a product the
-- same category and price; GROUP BY makes that an assumption the migration
-- states, and min() would surface a surprise rather than hide it.
INSERT INTO public.products (org_id, product_id, name, category_id, unit_price)
SELECT
  'demo-stockroom',
  'P-' || lpad(row_number() OVER (ORDER BY p.product_name)::text, 2, '0'),
  p.product_name,
  cat.category_id,
  p.product_price
FROM (
  SELECT product_name, min(product_category) AS product_category, min(product_price) AS product_price
  FROM staging.order_lines_2nf
  GROUP BY product_name
) AS p
JOIN public.categories AS cat
  ON cat.org_id = 'demo-stockroom' AND cat.name = p.product_category;

INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
SELECT
  'demo-stockroom',
  o.order_id,
  o.order_date,
  c.customer_id
FROM staging.orders_2nf AS o
JOIN public.customers AS c
  ON c.org_id = 'demo-stockroom' AND c.email = o.customer_email;

-- Each line keeps the price charged, which is also today's price in this
-- sample. Editing the catalog later must not change these rows.
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  'demo-stockroom',
  l.order_id,
  p.product_id,
  l.quantity,
  l.product_price
FROM staging.order_lines_2nf AS l
JOIN public.products AS p
  ON p.org_id = 'demo-stockroom' AND p.name = l.product_name;
