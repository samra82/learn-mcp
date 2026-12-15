# Step 05 notes: from a flat spreadsheet to five tables

Live server: `https://learn-mcp-step-05.stockroomsamra.workers.dev/mcp`

This step moves Stockroom's sales data out of Workers KV and into Neon Postgres. Sign-in data stays in D1; the business data is a year of orders (2026), first loaded exactly as it arrives in a customer's spreadsheet, then normalized one form at a time.

Nothing in this step accepts SQL from the model. Every query the server will run later is written by hand in `src/`, and every schema change is a numbered file in `db/migrations/` applied by `npm run db:migrate`.

## The migration chain

| File | What it does |
| --- | --- |
| `001_staging_flat_sales.sql` | `staging.flat_sales`: 72 order lines, 25 orders, 8 customers. Customer and product details repeat on every line, and four rows hold several products in one cell. |
| `002_first_normal_form.sql` | `staging.flat_sales_1nf`: the lists split, one product per line (77 lines), `product_price` now `numeric`. |
| `003_second_normal_form.sql` | `staging.orders_2nf` (one row per order) and `staging.order_lines_2nf` (one row per line). |
| `004_third_normal_form.sql` | `public.customers`, `categories`, `products`, `orders`, `order_items`, with `org_id` in every key, constraints, and the demo company's rows. |

The staging tables stay after normalization on purpose: the step's `compare_designs` tool runs the same question against the flat table and the normalized one to show what the flat design costs.

## 1NF: one value per cell

**Rule.** Each cell holds a single value: no repeating groups and no lists inside a cell. There is no way to see inside a text cell, so the database cannot enforce this; we enforce it by splitting the data.

**What broke it.** In `staging.flat_sales`, `product_name`, `product_category` and `product_price` were lists in four rows, separated by `"; "`:

| order | date | cell |
| --- | --- | --- |
| SO-2026-006 | 2026-03-18 | `Wholesale Coffee Beans 1kg; Paper Cups 12oz (500)` |
| SO-2026-009 | 2026-05-09 | `Sourdough Loaf; Almond Croissant` |
| SO-2026-016 | 2026-08-22 | `Oat Milk 1L; Kraft Takeaway Bags (250); Compostable Lids 12oz (500)` |
| SO-2026-020 | 2026-10-21 | `Raw Cane Sugar 1kg; Organic Honey 500g` |

No query can count or price those cells: one cell means several different products at several different prices. `product_price` was text only because of them.

**The fix (`002`).** `string_to_array` + `unnest ... WITH ORDINALITY` splits the three lists position by position, giving one row per product line, and adds `line_no` so each line has an identity inside its order. The bundled quantity is kept on each split line, because the spreadsheet never said how a bundled quantity was divided; that is a staging detail, and the normalized tables store one quantity per product line. Result: **77 lines, key `(order_id, line_no)`**.

The table is still flat: customer details and product category and price are repeated on every line.

## 2NF: depend on the whole key

**Rule.** The table is in 1NF, and every non-key column depends on the whole primary key, not part of it. A column that depends on only one part of a composite key belongs in a table keyed by that part.

**What broke it.** In `staging.flat_sales_1nf` the key is `(order_id, line_no)`, and these columns depend on `order_id` alone:

- `order_date`
- `customer_name`
- `customer_email`
- `customer_city`

They were repeated on every line of the same order, so changing one order's date or one customer's city meant editing many rows.

`product_name`, `product_category`, `product_price` and `quantity` describe the line itself, so they depend on the whole key and stay.

**The fix (`003`).**

- `staging.orders_2nf`: `order_id` (key), `order_date`, `customer_name`, `customer_email`, `customer_city`. One row per order, inserted with `SELECT DISTINCT` because the repeated values within one order are consistent.
- `staging.order_lines_2nf`: `(order_id, line_no)` (key), `product_name`, `product_category`, `product_price`, `quantity`, with a foreign key back to `orders_2nf`.

Still not finished: in `orders_2nf`, the customer columns describe the customer, not the order; in `order_lines_2nf`, category and price describe the product, not the line.

## 3NF: each fact in one place

**Rule.** The table is in 2NF, and no non-key column depends on another non-key column. Every fact is stored once, in the table for the thing it describes.

**What broke it.**

- `orders_2nf`: `customer_name`, `customer_email` and `customer_city` depend on each other. Cedar & Sage Cafe still showed **two cities**: orders in January, April and November said Karachi, July, September and December said Lahore. That is the update anomaly surviving 2NF.
- `order_lines_2nf`: `product_category` and `product_price` depend on `product_name`. A price or category change had to be repeated on every line the product ever sold on, and a product that has not been ordered yet could not be recorded at all.

**The fix (`004`).** Five tables in the `public` schema:

| Table | One row per | Primary key |
| --- | --- | --- |
| `customers` | customer of one company | `(org_id, customer_id)` |
| `categories` | product category | `(org_id, category_id)` |
| `products` | product in the catalog | `(org_id, product_id)` |
| `orders` | order placed | `(org_id, order_id)` |
| `order_items` | product line in an order | `(org_id, order_id, product_id)` |

`org_id` is the company from step 4 and it leads every key. That is book lesson 19.7's shared-table design:

- two companies can both use `C-01` as a customer id without colliding, because the key is the pair;
- every foreign key includes `org_id`, so an order can only point at a customer of its own company and a line only at its own company's product. Postgres refuses a cross-company reference: inserting an order for `other-company` that names `C-01` fails with `23503`, even though `C-01` exists under `demo-stockroom`.

Normalization also forces a decision the flat sheet avoided: `customers` has one row per email, so the migration keeps the city from the customer's **most recent order** (`DISTINCT ON ... ORDER BY order_date DESC`). Cedar & Sage Cafe is Lahore everywhere now, which is the correct current address; the Karachi rows were stale.

### Constraints

- `PRIMARY KEY` on every table, with `org_id` first.
- `UNIQUE (org_id, email)` on customers, so one company cannot enter the same customer twice.
- `UNIQUE (org_id, name)` on categories and products.
- `NOT NULL` on every business column.
- `CHECK`: non-empty names and city, an `@` in the email, `unit_price > 0`, `quantity > 0`.
- Two indexes for the reverse lookups: a product's sales and a customer's orders.

### The copy we keep on purpose

`order_items.unit_price` duplicates `products.unit_price`, which 3NF says not to do. It stays because the two answer different questions:

- `products.unit_price` — what the product costs **today**;
- `order_items.unit_price` — what the customer was **charged in this sale**.

An invoice must not change when the catalog price changes, and last year's revenue must stay last year's revenue. Tried on the dev branch inside a rolled-back transaction: raising Oat Milk 1L from 3.20 to 3.60 changed `products.unit_price` to `3.60` while every `order_items` row for it stayed at `3.20`. That is a controlled copy with a reason, not the accidental repetition the flat sheet had.

## ER diagram

`org_id` is in every key; it is shown first, and the relationship labels include it because each foreign key is a pair. Mermaid cannot draw a composite primary key, so both parts are tagged `PK`.

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : "org_id, customer_id"
    CATEGORIES ||--o{ PRODUCTS : "org_id, category_id"
    ORDERS ||--o{ ORDER_ITEMS : "org_id, order_id"
    PRODUCTS ||--o{ ORDER_ITEMS : "org_id, product_id"

    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
    }

    CATEGORIES {
        text org_id PK
        text category_id PK
        text name UK
    }

    PRODUCTS {
        text org_id PK
        text product_id PK
        text name UK
        text category_id FK
        numeric unit_price
    }

    ORDERS {
        text org_id PK
        text order_id PK
        date order_date
        text customer_id FK
    }

    ORDER_ITEMS {
        text org_id PK
        text order_id PK
        text product_id PK
        integer quantity
        numeric unit_price
    }
```

## The demo company and the seed script

`004` loads the year of sales under `org_id = 'demo-stockroom'`, a company that exists only in the database. Your own company — the one Better Auth created when you signed in — starts empty, so the seed script copies the demo rows into it.

```text
npm run db:seed -- --to <orgId>
```

`<orgId>` is the `orgId` field that the `whoami` tool reports in Claude. The copy keeps the same ids (`C-01`, `P-01`, …) and just changes `org_id`, because ids only have to be unique inside a company. Running it again replaces that company's earlier copy; it is one transaction, so a failure leaves nothing half-copied.

What I checked on `step-05-dev`:

| Check | Result |
| --- | --- |
| Row counts after `004` | 4 categories, 8 customers, 11 products, 25 orders, 77 order lines |
| Revenue | 5,851.70 |
| Cedar & Sage Cafe | one row, Lahore |
| Duplicate `(order, product)` lines | none |
| Cross-company foreign key | refused (`23503`) |
| Price copy | catalog 3.60, charged 3.20 (rolled back) |
| `db:seed` run twice into a test company | same 4/8/11/25/77 rows each time, demo company unchanged after cleanup |

## Deployed

| Item | Value |
| --- | --- |
| Worker | `learn-mcp-step-05` at https://learn-mcp-step-05.stockroomsamra.workers.dev/mcp |
| Neon branch | `step-05` in project `stockroom-bootcamp` (fresh, created from `production`), with `001`–`004` applied on 2026-12-15 |
| Demo data on it | 4 categories, 8 customers, 11 products, 25 orders, 77 order lines; 5,851.70 revenue |
| Secrets | `BETTER_AUTH_SECRET` and `DATABASE_URL`, set at deploy time |
| Remote D1 | `learn-mcp-step-05-auth`, auth tables present, no users yet |
| Local `.dev.vars` | `DATABASE_URL` now points at the same `step-05` branch, so `npm run db:seed` writes where the Worker reads |

The first deploy used a temporary secrets file (`cf deploy --secrets-file`, deleted afterwards) because a Worker that does not exist yet cannot take secrets with `cf workers secrets update`. Later changes use `cf workers secrets update DATABASE_URL` from the learner's own terminal.

Sign-in creates your company on first use. Until it is seeded, every business question returns zero rows:

```text
npm run db:seed -- --to <orgId>     # <orgId> from whoami in Claude
```

`step-05-dev` is no longer used by this checkout; delete it in Neon when convenient.

## Commands

```text
npm run db:migrate          # apply db/migrations/*.sql in order, recording each
npm run db:seed -- --to …   # copy the demo company into your company
npm test                    # the step 5 suite against the real database in .dev.vars
```

Migrations are recorded in `schema_migrations` with a SHA-256 checksum, so an edited migration is refused: add a new numbered file instead. `DATABASE_URL` comes from `.dev.vars` locally and from `cf workers secrets update DATABASE_URL` in production, and never appears in a tool argument.

## The three read-only tools

The notes tools from step 4 are gone, with the `NOTES` binding, `note://` resources and the `summarize_notes` prompt. In their place, `src/sales.ts` registers three tools:

| Tool | What it does | Why it can be trusted |
| --- | --- | --- |
| `describe_schema` | Reads `information_schema.columns` and `pg_catalog.pg_constraint` for the five business tables and `staging.flat_sales`, plus the caller's row counts | Metadata and counts only, no sample rows |
| `answer_business_question` | Runs one of ten named questions, each a fixed statement | The model passes a name, never SQL; `$1` is always the verified `orgId` |
| `compare_designs` | Runs a comparable question over `staging.flat_sales` and over the caller's tables, diffs them, and lists the flat sheet's anomalies | Same fixed statements; the flat table is shared sample data, the normalized side is the caller's company |

The ten questions are `monthly_revenue`, `revenue_by_category`, `top_products`, `top_customers`, `orders_by_city`, `average_order_value`, `biggest_orders`, `repeat_customers`, `unsold_products` and `price_check`. The first eight also have a `flatSql`, so `compare_designs` offers exactly those; `unsold_products` and `price_check` cannot be answered from the flat sheet at all, which is the point.

What I checked against `step-05-dev` (and what `test/sales.spec.ts` asserts):

| Check | Result |
| --- | --- |
| `describe_schema` counts for `demo-stockroom` | 8 customers, 4 categories, 11 products, 25 orders, 77 lines; `staging.flat_sales` has no per-company count |
| `monthly_revenue` | 12 months, 25 orders, 5,851.70 total |
| `average_order_value` | 25 orders, 5,851.70, average 234.07 |
| `price_check` | empty: every sale used today's catalog price |
| Another company (`org_test_empty`) | 0 rows for every question, and `describe_schema` reports 0 |
| `compare_designs` on `orders_by_city` | Karachi 7 vs 4 orders, Lahore 10 vs 13: the flat sheet's November row still says Karachi |
| `compare_designs` on `monthly_revenue` | no differences: both designs can count revenue, even with multi-product cells |
| Anomalies | 4 multi-product cells, 1 customer with two cities, 1 customer with a single line, 5 products with a single line |

The flat-sheet queries split `'; '` lists by unnesting the product, category and price columns side by side with a lateral join, and every normalized query filters `org_id = $1`. No tool takes a company, user or SQL argument. `test/sales.spec.ts` runs against the real Neon database in `.dev.vars`, not a mock: `npm test` passes 39 tests across four files, and `npm run typecheck` is clean.



### Screenshots

https://claude.ai/share/67954588-a01f-4e1b-99a4-37749ba04557 - whole claude chat link

https://chatgpt.com/share/6b20f2c8-f978-83ec-b51c-79b9c12315df - whole chatgpt chat link 


## Reflection

- I learned how row level security works and how table,rows colums relate to each other and how NF works 
- In the starting understanding relations in databases and normal forms are quite hard because i haven't worked with rational databases but after chapter read I learned and now it becomes quite good 
- I will learn more about organization and networking through https://neon.com/docs/cli/orgs
