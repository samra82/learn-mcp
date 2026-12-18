-- 001: the flat sales spreadsheet, loaded as it arrives.
--
-- staging.flat_sales is a raw landing table: one row per order line, exactly
-- like the spreadsheet Stockroom's customers send. It is deliberately messy,
-- and every flaw below is there to be seen (and fixed) in the next migrations:
--
--   * Customer details (name, email, city) are repeated on every order line.
--     When a customer moves, some rows get updated and others do not.
--   * Product details (name, category, price) are repeated on every line.
--     A price or category change means editing every row for that product.
--   * A few rows squeeze several products into one cell, separated by "; ",
--     breaking first normal form (one value per cell).
--   * product_price is text, because those multi-product rows hold several
--     prices in one cell ("18.50; 24.00").
--   * Nothing links rows to customers or products: there are no foreign keys,
--     because there are no customers or products tables yet.
--
-- This schema is for staging only. No MCP tool reads it except compare_designs,
-- which shows the anomalies the normalized tables remove.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id         text NOT NULL,
  order_date       date NOT NULL,
  customer_name    text NOT NULL,
  customer_email   text NOT NULL,
  customer_city    text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  product_price    text NOT NULL,
  quantity         integer NOT NULL CHECK (quantity > 0)
);

COMMENT ON TABLE staging.flat_sales IS
  'Raw flat sales spreadsheet: one row per order line, customer and product details repeated, some cells hold several products.';

-- A year of Stockroom sales (2026): 25 orders for 8 business customers.
-- Two deliberate facts to notice:
--   * Cedar & Sage Cafe moved from Karachi to Lahore in July 2026. Three
--     old rows were updated to Lahore, two later rows (Sep, Dec) were, and
--     the November order still says Karachi: the update anomaly.
--   * Cold Brew Concentrate 1L was ordered once (Sep) and Sunrise Kiosk
--     placed one order (Dec). Deleting those rows erases the only record of
--     that product or customer: the delete anomaly.
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, product_price, quantity)
VALUES
  -- January
  ('SO-2026-001', '2026-01-12', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 10),
  ('SO-2026-001', '2026-01-12', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 4),
  ('SO-2026-001', '2026-01-12', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Oat Milk 1L', 'Beverages', '3.20', 24),
  ('SO-2026-002', '2026-01-27', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Espresso Blend 1kg', 'Beverages', '21.00', 6),
  ('SO-2026-002', '2026-01-27', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Oat Milk 1L', 'Beverages', '3.20', 12),
  ('SO-2026-002', '2026-01-27', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Almond Croissant', 'Bakery', '2.80', 20),

  -- February
  ('SO-2026-003', '2026-02-09', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Raw Cane Sugar 1kg', 'Pantry', '2.40', 30),
  ('SO-2026-003', '2026-02-09', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Organic Honey 500g', 'Pantry', '7.80', 8),
  ('SO-2026-003', '2026-02-09', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Kraft Takeaway Bags (250)', 'Packaging', '14.00', 5),
  ('SO-2026-004', '2026-02-21', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Sourdough Loaf', 'Bakery', '4.50', 40),
  ('SO-2026-004', '2026-02-21', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 4),
  ('SO-2026-004', '2026-02-21', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 2),

  -- March
  ('SO-2026-005', '2026-03-04', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Kraft Takeaway Bags (250)', 'Packaging', '14.00', 10),
  ('SO-2026-005', '2026-03-04', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Compostable Lids 12oz (500)', 'Packaging', '19.50', 4),
  ('SO-2026-005', '2026-03-04', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Oat Milk 1L', 'Beverages', '3.20', 18),
  -- Several products squeezed into one cell (breaks 1NF).
  ('SO-2026-006', '2026-03-18', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Wholesale Coffee Beans 1kg; Paper Cups 12oz (500)', 'Beverages; Packaging', '18.50; 24.00', 3),
  ('SO-2026-006', '2026-03-18', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Oat Milk 1L', 'Beverages', '3.20', 20),
  ('SO-2026-006', '2026-03-18', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Almond Croissant', 'Bakery', '2.80', 18),

  -- April
  ('SO-2026-007', '2026-04-02', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Oat Milk 1L', 'Beverages', '3.20', 16),
  ('SO-2026-007', '2026-04-02', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Espresso Blend 1kg', 'Beverages', '21.00', 5),
  ('SO-2026-007', '2026-04-02', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Sourdough Loaf', 'Bakery', '4.50', 15),
  ('SO-2026-008', '2026-04-19', 'The Corner Pantry', 'orders@cornerpantry.example', 'Faisalabad',
   'Organic Honey 500g', 'Pantry', '7.80', 12),
  ('SO-2026-008', '2026-04-19', 'The Corner Pantry', 'orders@cornerpantry.example', 'Faisalabad',
   'Raw Cane Sugar 1kg', 'Pantry', '2.40', 20),
  ('SO-2026-008', '2026-04-19', 'The Corner Pantry', 'orders@cornerpantry.example', 'Faisalabad',
   'Compostable Lids 12oz (500)', 'Packaging', '19.50', 2),

  -- May
  -- Several products in one cell again.
  ('SO-2026-009', '2026-05-09', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Sourdough Loaf; Almond Croissant', 'Bakery; Bakery', '4.50; 2.80', 6),
  ('SO-2026-009', '2026-05-09', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Kraft Takeaway Bags (250)', 'Packaging', '14.00', 3),
  ('SO-2026-009', '2026-05-09', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 2),
  ('SO-2026-010', '2026-05-26', 'Maple Street Store', 'orders@maplestreet.example', 'Multan',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 5),
  ('SO-2026-010', '2026-05-26', 'Maple Street Store', 'orders@maplestreet.example', 'Multan',
   'Raw Cane Sugar 1kg', 'Pantry', '2.40', 25),
  ('SO-2026-010', '2026-05-26', 'Maple Street Store', 'orders@maplestreet.example', 'Multan',
   'Oat Milk 1L', 'Beverages', '3.20', 12),

  -- June
  ('SO-2026-011', '2026-06-08', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 6),
  ('SO-2026-011', '2026-06-08', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Organic Honey 500g', 'Pantry', '7.80', 10),
  ('SO-2026-011', '2026-06-08', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Kraft Takeaway Bags (250)', 'Packaging', '14.00', 6),
  ('SO-2026-012', '2026-06-24', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Espresso Blend 1kg', 'Beverages', '21.00', 4),
  ('SO-2026-012', '2026-06-24', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Almond Croissant', 'Bakery', '2.80', 24),
  ('SO-2026-012', '2026-06-24', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Sourdough Loaf', 'Bakery', '4.50', 20),

  -- July: Cedar & Sage Cafe has moved to Lahore.
  ('SO-2026-013', '2026-07-14', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Oat Milk 1L', 'Beverages', '3.20', 20),
  ('SO-2026-013', '2026-07-14', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 8),
  ('SO-2026-013', '2026-07-14', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 3),
  ('SO-2026-014', '2026-07-30', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Compostable Lids 12oz (500)', 'Packaging', '19.50', 6),
  ('SO-2026-014', '2026-07-30', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Kraft Takeaway Bags (250)', 'Packaging', '14.00', 8),
  ('SO-2026-014', '2026-07-30', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Raw Cane Sugar 1kg', 'Pantry', '2.40', 15),

  -- August
  ('SO-2026-015', '2026-08-11', 'Maple Street Store', 'orders@maplestreet.example', 'Multan',
   'Oat Milk 1L', 'Beverages', '3.20', 10),
  ('SO-2026-015', '2026-08-11', 'Maple Street Store', 'orders@maplestreet.example', 'Multan',
   'Organic Honey 500g', 'Pantry', '7.80', 6),
  ('SO-2026-015', '2026-08-11', 'Maple Street Store', 'orders@maplestreet.example', 'Multan',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 3),
  -- Three products in one cell.
  ('SO-2026-016', '2026-08-22', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Oat Milk 1L; Kraft Takeaway Bags (250); Compostable Lids 12oz (500)',
   'Beverages; Packaging; Packaging', '3.20; 14.00; 19.50', 2),
  ('SO-2026-016', '2026-08-22', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Sourdough Loaf', 'Bakery', '4.50', 12),

  -- September
  ('SO-2026-017', '2026-09-03', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 5),
  ('SO-2026-017', '2026-09-03', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 4),
  ('SO-2026-017', '2026-09-03', 'Blue Door Bakery', 'orders@bluedoorbakery.example', 'Lahore',
   'Raw Cane Sugar 1kg', 'Pantry', '2.40', 18),
  -- Cold Brew Concentrate 1L is ordered only in this order.
  ('SO-2026-018', '2026-09-19', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Cold Brew Concentrate 1L', 'Beverages', '12.50', 6),
  ('SO-2026-018', '2026-09-19', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Oat Milk 1L', 'Beverages', '3.20', 16),
  ('SO-2026-018', '2026-09-19', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Espresso Blend 1kg', 'Beverages', '21.00', 4),

  -- October
  ('SO-2026-019', '2026-10-05', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 6),
  ('SO-2026-019', '2026-10-05', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Almond Croissant', 'Bakery', '2.80', 18),
  ('SO-2026-019', '2026-10-05', 'Northside Mini Mart', 'buying@northsideminimart.example', 'Islamabad',
   'Espresso Blend 1kg', 'Beverages', '21.00', 3),
  -- Two products in one cell.
  ('SO-2026-020', '2026-10-21', 'The Corner Pantry', 'orders@cornerpantry.example', 'Faisalabad',
   'Raw Cane Sugar 1kg; Organic Honey 500g', 'Pantry; Pantry', '2.40; 7.80', 5),
  ('SO-2026-020', '2026-10-21', 'The Corner Pantry', 'orders@cornerpantry.example', 'Faisalabad',
   'Kraft Takeaway Bags (250)', 'Packaging', '14.00', 4),

  -- November
  ('SO-2026-021', '2026-11-06', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 12),
  ('SO-2026-021', '2026-11-06', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Compostable Lids 12oz (500)', 'Packaging', '19.50', 8),
  ('SO-2026-021', '2026-11-06', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Oat Milk 1L', 'Beverages', '3.20', 30),
  ('SO-2026-021', '2026-11-06', 'Riverside Grocers', 'orders@riversidegrocers.example', 'Lahore',
   'Sourdough Loaf', 'Bakery', '4.50', 10),
  -- A row missed when the customer's city was updated: still says Karachi.
  ('SO-2026-022', '2026-11-14', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Espresso Blend 1kg', 'Beverages', '21.00', 6),
  ('SO-2026-022', '2026-11-14', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Oat Milk 1L', 'Beverages', '3.20', 18),
  ('SO-2026-022', '2026-11-14', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Karachi',
   'Almond Croissant', 'Bakery', '2.80', 16),
  ('SO-2026-023', '2026-11-28', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Kraft Takeaway Bags (250)', 'Packaging', '14.00', 12),
  ('SO-2026-023', '2026-11-28', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 5),
  ('SO-2026-023', '2026-11-28', 'Harbour View Deli', 'orders@harbourviewdeli.example', 'Karachi',
   'Raw Cane Sugar 1kg', 'Pantry', '2.40', 14),

  -- December
  ('SO-2026-024', '2026-12-04', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Wholesale Coffee Beans 1kg', 'Beverages', '18.50', 6),
  ('SO-2026-024', '2026-12-04', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Oat Milk 1L', 'Beverages', '3.20', 18),
  ('SO-2026-024', '2026-12-04', 'Cedar & Sage Cafe', 'hello@cedarsage.example', 'Lahore',
   'Paper Cups 12oz (500)', 'Packaging', '24.00', 3),
  -- Sunrise Kiosk's only order: deleting this row erases the customer entirely.
  ('SO-2026-025', '2026-12-09', 'Sunrise Kiosk', 'orders@sunrisekiosk.example', 'Islamabad',
   'Organic Honey 500g', 'Pantry', '7.80', 6);
