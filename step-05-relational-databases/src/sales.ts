/**
 * The read-only sales tools: a fixed, reviewed query behind each question.
 *
 * The model never sends SQL. It picks one of the named questions below, and the
 * server runs the matching statement with the company id from the verified
 * token. That keeps the queries reviewable and keeps a prompt injection from
 * turning into an arbitrary query.
 *
 * Scoping rule: every query filters `org_id = $1`, and `$1` is always
 * `tenant.orgId`, never a tool argument. No tool takes a company or user id, so
 * a caller cannot ask for another company's data. Step 6 adds row-level
 * security, which enforces the same rule inside the database.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDb, type DatabaseEnv, type Db } from "./db";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Shared result helpers
// ---------------------------------------------------------------------------

export function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true as const,
  };
}

export function noIdentity() {
  return errorResult(
    "This request has no verified identity, so the server cannot tell who is calling or which company's sales to read. Reconnect and sign in again.",
  );
}

const cellSchema = z.union([z.string(), z.number(), z.null()]);

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// The ten questions
//
// Each entry is one reviewed statement per side of the comparison. `flatSql`
// exists only for questions the staging spreadsheet can answer; the names
// without it are questions the flat design cannot answer without inventing
// rows, which is the point of the step.
// ---------------------------------------------------------------------------

type Question = {
  title: string;
  description: string;
  columns: string[];
  sql: string;
  /** The same question over staging.flat_sales, when it is possible at all. */
  flatSql?: string;
};

export const QUESTIONS = {
  monthly_revenue: {
    title: "Monthly revenue",
    description: "Revenue and order count for each month, oldest first.",
    columns: ["month", "orders", "revenue"],
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue
        FROM public.orders AS o
        JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
       GROUP BY 1
       ORDER BY 1`,
    flatSql: `
      SELECT to_char(f.order_date, 'YYYY-MM') AS month,
             count(DISTINCT f.order_id)::int AS orders,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(string_to_array(f.product_price, '; '))
          AS items(product_price)
       GROUP BY 1
       ORDER BY 1`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "Units sold and revenue for each product category.",
    columns: ["category", "units", "revenue"],
    sql: `
      SELECT c.name AS category,
             sum(oi.quantity)::int AS units,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue
        FROM public.order_items AS oi
        JOIN public.products AS p
          ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        JOIN public.categories AS c
          ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE oi.org_id = $1
       GROUP BY c.name
       ORDER BY sum(oi.quantity * oi.unit_price) DESC, c.name`,
    flatSql: `
      SELECT items.product_category AS category,
             sum(f.quantity)::int AS units,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(
          string_to_array(f.product_category, '; '),
          string_to_array(f.product_price, '; ')
        ) AS items(product_category, product_price)
       GROUP BY 1
       ORDER BY sum(f.quantity * items.product_price::numeric) DESC, 1`,
  },
  top_products: {
    title: "Top products",
    description: "The ten products with the most revenue, with units sold.",
    columns: ["product", "category", "units", "revenue"],
    sql: `
      SELECT p.name AS product,
             c.name AS category,
             sum(oi.quantity)::int AS units,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue
        FROM public.order_items AS oi
        JOIN public.products AS p
          ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        JOIN public.categories AS c
          ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE oi.org_id = $1
       GROUP BY p.name, c.name
       ORDER BY sum(oi.quantity * oi.unit_price) DESC
       LIMIT 10`,
    flatSql: `
      SELECT items.product_name AS product,
             items.product_category AS category,
             sum(f.quantity)::int AS units,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(
          string_to_array(f.product_name, '; '),
          string_to_array(f.product_category, '; '),
          string_to_array(f.product_price, '; ')
        ) AS items(product_name, product_category, product_price)
       GROUP BY 1, 2
       ORDER BY sum(f.quantity * items.product_price::numeric) DESC
       LIMIT 10`,
  },
  top_customers: {
    title: "Top customers",
    description: "The ten customers with the most revenue, with their order count.",
    columns: ["customer", "email", "orders", "revenue"],
    sql: `
      SELECT c.name AS customer,
             c.email,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue
        FROM public.orders AS o
        JOIN public.customers AS c
          ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
       GROUP BY c.name, c.email
       ORDER BY sum(oi.quantity * oi.unit_price) DESC
       LIMIT 10`,
    flatSql: `
      SELECT f.customer_name AS customer,
             f.customer_email AS email,
             count(DISTINCT f.order_id)::int AS orders,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(string_to_array(f.product_price, '; '))
          AS items(product_price)
       GROUP BY 1, 2
       ORDER BY sum(f.quantity * items.product_price::numeric) DESC
       LIMIT 10`,
  },
  orders_by_city: {
    title: "Orders by city",
    description: "Orders and revenue for each customer city.",
    columns: ["city", "orders", "revenue"],
    sql: `
      SELECT c.city,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue
        FROM public.orders AS o
        JOIN public.customers AS c
          ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
       GROUP BY c.city
       ORDER BY sum(oi.quantity * oi.unit_price) DESC, c.city`,
    flatSql: `
      SELECT f.customer_city AS city,
             count(DISTINCT f.order_id)::int AS orders,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(string_to_array(f.product_price, '; '))
          AS items(product_price)
       GROUP BY 1
       ORDER BY sum(f.quantity * items.product_price::numeric) DESC, 1`,
  },
  average_order_value: {
    title: "Average order value",
    description: "Total revenue divided by the number of orders.",
    columns: ["orders", "revenue", "average_order_value"],
    sql: `
      SELECT count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue,
             round(sum(oi.quantity * oi.unit_price)
                   / NULLIF(count(DISTINCT o.order_id), 0), 2)::text AS average_order_value
        FROM public.orders AS o
        JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1`,
    flatSql: `
      SELECT count(DISTINCT f.order_id)::int AS orders,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue,
             round(sum(f.quantity * items.product_price::numeric)
                   / NULLIF(count(DISTINCT f.order_id), 0), 2)::text AS average_order_value
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(string_to_array(f.product_price, '; '))
          AS items(product_price)`,
  },
  biggest_orders: {
    title: "Biggest orders",
    description: "The ten orders with the highest value, with their customer.",
    columns: ["order_id", "order_date", "customer", "revenue"],
    sql: `
      SELECT o.order_id,
             to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
             c.name AS customer,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue
        FROM public.orders AS o
        JOIN public.customers AS c
          ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
       GROUP BY o.order_id, o.order_date, c.name
       ORDER BY sum(oi.quantity * oi.unit_price) DESC
       LIMIT 10`,
    flatSql: `
      SELECT f.order_id,
             to_char(f.order_date, 'YYYY-MM-DD') AS order_date,
             f.customer_name AS customer,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(string_to_array(f.product_price, '; '))
          AS items(product_price)
       GROUP BY f.order_id, f.order_date, f.customer_name
       ORDER BY sum(f.quantity * items.product_price::numeric) DESC
       LIMIT 10`,
  },
  repeat_customers: {
    title: "Repeat customers",
    description: "Customers with more than one order, with their order count and revenue.",
    columns: ["customer", "email", "orders", "revenue"],
    sql: `
      SELECT c.name AS customer,
             c.email,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::text AS revenue
        FROM public.orders AS o
        JOIN public.customers AS c
          ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
       GROUP BY c.name, c.email
      HAVING count(DISTINCT o.order_id) > 1
       ORDER BY count(DISTINCT o.order_id) DESC,
                sum(oi.quantity * oi.unit_price) DESC`,
    flatSql: `
      SELECT f.customer_name AS customer,
             f.customer_email AS email,
             count(DISTINCT f.order_id)::int AS orders,
             round(sum(f.quantity * items.product_price::numeric), 2)::text AS revenue
        FROM staging.flat_sales AS f
        CROSS JOIN LATERAL unnest(string_to_array(f.product_price, '; '))
          AS items(product_price)
       GROUP BY 1, 2
      HAVING count(DISTINCT f.order_id) > 1
       ORDER BY count(DISTINCT f.order_id) DESC,
                sum(f.quantity * items.product_price::numeric) DESC`,
  },
  unsold_products: {
    title: "Products never ordered",
    description:
      "Products in the catalog with no order line. A product can exist before anyone buys it: the flat sheet could not record that.",
    columns: ["product_id", "product", "category", "catalog_price"],
    sql: `
      SELECT p.product_id,
             p.name AS product,
             c.name AS category,
             p.unit_price::text AS catalog_price
        FROM public.products AS p
        JOIN public.categories AS c
          ON c.org_id = p.org_id AND c.category_id = p.category_id
        LEFT JOIN public.order_items AS oi
          ON oi.org_id = p.org_id AND oi.product_id = p.product_id
       WHERE p.org_id = $1 AND oi.order_id IS NULL
       ORDER BY p.name`,
  },
  price_check: {
    title: "Catalog price vs price charged",
    description:
      "Products sold at a price other than today's catalog price. An empty result means every sale used today's price, so the deliberate copy on order_items equals the catalog.",
    columns: ["product", "catalog_price", "lowest_charged", "highest_charged", "lines"],
    sql: `
      SELECT p.name AS product,
             p.unit_price::text AS catalog_price,
             min(oi.unit_price)::text AS lowest_charged,
             max(oi.unit_price)::text AS highest_charged,
             count(*)::int AS lines
        FROM public.order_items AS oi
        JOIN public.products AS p
          ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1
       GROUP BY p.name, p.unit_price
      HAVING min(oi.unit_price) <> max(oi.unit_price)
       ORDER BY p.name`,
  },
} as const satisfies Record<string, Question>;

export const QUESTION_NAMES = Object.keys(QUESTIONS) as Array<
  keyof typeof QUESTIONS
>;

/** Names that make sense over the flat spreadsheet too. */
export const COMPARABLE_NAMES = (
  Object.entries(QUESTIONS) as Array<[keyof typeof QUESTIONS, Question]>
)
  .filter(([, question]) => Boolean(question.flatSql))
  .map(([name]) => name);

// ---------------------------------------------------------------------------
// describe_schema
// ---------------------------------------------------------------------------

type ColumnRow = {
  table_schema: string;
  table_name: string;
  column_name: string;
  data_type: string;
  character_maximum_length: number | null;
  numeric_precision: number | null;
  numeric_scale: number | null;
  is_nullable: "YES" | "NO";
  ordinal_position: number;
};

type ConstraintRow = {
  schema: string;
  table_name: string;
  constraint_name: string;
  kind: "p" | "u" | "f";
  columns: string[];
  references_table: string | null;
  references_columns: string[] | null;
};

const PUBLIC_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;

function readableType(column: ColumnRow): string {
  if (column.data_type === "numeric") {
    return `numeric(${column.numeric_precision},${column.numeric_scale})`;
  }
  if (column.character_maximum_length) {
    return `${column.data_type}(${column.character_maximum_length})`;
  }
  return column.data_type;
}

async function readSchema(db: Db, orgId: string) {
  const columns = await db.query<ColumnRow>(`
    SELECT table_schema, table_name, column_name, data_type,
           character_maximum_length, numeric_precision, numeric_scale,
           is_nullable, ordinal_position
      FROM information_schema.columns
     WHERE table_schema IN ('public', 'staging')
       AND table_name IN ('customers', 'categories', 'products', 'orders',
                          'order_items', 'flat_sales')
     ORDER BY table_schema, table_name, ordinal_position`);

  // pg_catalog instead of information_schema for constraints: it keeps the
  // column order of composite keys aligned on both sides of a foreign key.
  const constraints = await db.query<ConstraintRow>(`
    SELECT n.nspname AS schema,
           tbl.relname AS table_name,
           con.conname AS constraint_name,
           con.contype AS kind,
           array_agg(att.attname::text ORDER BY k.ord) AS columns,
           ref.relname AS references_table,
           array_agg(fatt.attname::text ORDER BY k.ord)
             FILTER (WHERE con.contype = 'f') AS references_columns
      FROM pg_constraint AS con
      JOIN pg_class AS tbl ON tbl.oid = con.conrelid
      JOIN pg_namespace AS n ON n.oid = tbl.relnamespace
      LEFT JOIN pg_class AS ref ON ref.oid = con.confrelid
      JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
      JOIN pg_attribute AS att
        ON att.attrelid = con.conrelid AND att.attnum = k.attnum
      LEFT JOIN LATERAL unnest(con.confkey) WITH ORDINALITY AS fk(attnum, ord)
        ON fk.ord = k.ord
      LEFT JOIN pg_attribute AS fatt
        ON fatt.attrelid = con.confrelid AND fatt.attnum = fk.attnum
     WHERE n.nspname IN ('public', 'staging')
       AND con.contype IN ('p', 'u', 'f')
     GROUP BY n.nspname, tbl.relname, con.conname, con.contype, ref.relname
     ORDER BY n.nspname, tbl.relname, con.contype DESC, con.conname`);

  // Counts are per company, so the model can tell an empty company from a
  // populated one. No sample values: a schema tool should not leak rows.
  const counts = await db.query<Record<string, number>>(`
    SELECT (SELECT count(*) FROM public.customers   WHERE org_id = $1)::int AS customers,
           (SELECT count(*) FROM public.categories  WHERE org_id = $1)::int AS categories,
           (SELECT count(*) FROM public.products    WHERE org_id = $1)::int AS products,
           (SELECT count(*) FROM public.orders      WHERE org_id = $1)::int AS orders,
           (SELECT count(*) FROM public.order_items WHERE org_id = $1)::int AS order_items
  `, [orgId]);

  const rowCounts = counts.rows[0] ?? {};

  const keysByColumn = new Map<string, Set<string>>();
  const addKey = (schema: string, table: string, column: string, label: string) => {
    const key = `${schema}.${table}.${column}`;
    const labels = keysByColumn.get(key) ?? new Set<string>();
    labels.add(label);
    keysByColumn.set(key, labels);
  };

  for (const constraint of constraints.rows) {
    for (const column of constraint.columns) {
      const label =
        constraint.kind === "p"
          ? "PK"
          : constraint.kind === "u"
            ? "UNIQUE"
            : "FK";
      addKey(constraint.schema, constraint.table_name, column, label);
    }
  }

  const tables = new Map<
    string,
    {
      schema: "public" | "staging";
      name: string;
      rows: number | null;
      columns: Array<{
        name: string;
        type: string;
        nullable: boolean;
        keys: string[];
      }>;
      primaryKey: string[];
      unique: string[][];
      foreignKeys: Array<{ columns: string[]; references: string }>;
    }
  >();

  for (const column of columns.rows) {
    const schema = column.table_schema as "public" | "staging";
    const id = `${schema}.${column.table_name}`;
    let table = tables.get(id);
    if (!table) {
      table = {
        schema,
        name: column.table_name,
        rows: schema === "public" ? (rowCounts[column.table_name] ?? 0) : null,
        columns: [],
        primaryKey: [],
        unique: [],
        foreignKeys: [],
      };
      tables.set(id, table);
    }

    table.columns.push({
      name: column.column_name,
      type: readableType(column),
      nullable: column.is_nullable === "YES",
      keys: [...(keysByColumn.get(`${schema}.${column.table_name}.${column.column_name}`) ?? [])],
    });
  }

  for (const constraint of constraints.rows) {
    const table = tables.get(`${constraint.schema}.${constraint.table_name}`);
    if (!table) continue;

    if (constraint.kind === "p") {
      table.primaryKey = constraint.columns;
    } else if (constraint.kind === "u") {
      table.unique.push(constraint.columns);
    } else {
      table.foreignKeys.push({
        columns: constraint.columns,
        references: `${constraint.references_table} (${(constraint.references_columns ?? []).join(", ")})`,
      });
    }
  }

  return [...tables.values()].sort((a, b) =>
    a.schema === b.schema
      ? a.name.localeCompare(b.name)
      : a.schema.localeCompare(b.schema),
  );
}

// ---------------------------------------------------------------------------
// Comparisons
// ---------------------------------------------------------------------------

const NUMERIC_COLUMNS = new Set([
  "orders",
  "units",
  "revenue",
  "average_order_value",
  "lines",
]);

type Difference = {
  key: string;
  column: string;
  flat: string | number | null;
  normalized: string | number | null;
};

function compareRows(
  question: keyof typeof QUESTIONS,
  flatRows: Row[],
  normalizedRows: Row[],
): Difference[] {
  const { columns } = QUESTIONS[question];
  // average_order_value is a single summary row; every other question has a
  // natural key in its first column.
  const keyOf = (row: Row) =>
    question === "average_order_value" ? "all orders" : String(row[columns[0]]);

  const flat = new Map(flatRows.map((row) => [keyOf(row), row]));
  const normalized = new Map(normalizedRows.map((row) => [keyOf(row), row]));
  const keys = new Set([...flat.keys(), ...normalized.keys()]);
  const differences: Difference[] = [];

  for (const key of keys) {
    const left = flat.get(key);
    const right = normalized.get(key);

    if (!left || !right) {
      differences.push({
        key,
        column: "row",
        flat: left ? "present" : null,
        normalized: right ? "present" : null,
      });
      continue;
    }

    for (const column of columns) {
      if (!NUMERIC_COLUMNS.has(column)) continue;
      const a = Number(left[column]);
      const b = Number(right[column]);
      if (Number.isNaN(a) || Number.isNaN(b)) continue;
      // Money and averages compare within a cent; anything larger is a real
      // difference in the answer, not a rounding artefact.
      if (Math.abs(a - b) > 0.005) {
        differences.push({
          key,
          column,
          flat: left[column] as string | number | null,
          normalized: right[column] as string | number | null,
        });
      }
    }
  }

  return differences.slice(0, 50);
}

type Anomaly = { name: string; finding: string; count: number };

async function readAnomalies(db: Db): Promise<Anomaly[]> {
  const { rows } = await db.query<{
    multi_value_cells: number;
    customers_with_two_cities: number;
    customers_with_one_line: number;
    products_with_one_line: number;
    flat_rows: number;
  }>(`
    SELECT
      (SELECT count(*) FROM staging.flat_sales
        WHERE product_name LIKE '%;%')::int AS multi_value_cells,
      (SELECT count(*) FROM (
         SELECT 1 FROM staging.flat_sales
          GROUP BY customer_email
         HAVING count(DISTINCT customer_city) > 1
       ) AS cities)::int AS customers_with_two_cities,
      (SELECT count(*) FROM (
         SELECT 1 FROM staging.flat_sales
          GROUP BY customer_email
         HAVING count(*) = 1
       ) AS one_line_customers)::int AS customers_with_one_line,
      (SELECT count(*) FROM (
         SELECT 1 FROM staging.flat_sales
          GROUP BY product_name
         HAVING count(*) = 1
       ) AS one_line_products)::int AS products_with_one_line,
      (SELECT count(*) FROM staging.flat_sales)::int AS flat_rows`);

  const row = rows[0];

  return [
    {
      name: "first normal form",
      finding:
        "Cells in the flat sheet hold several products, categories and prices, so one cell has no single value to count or price.",
      count: row.multi_value_cells,
    },
    {
      name: "update anomaly",
      finding:
        "One customer has more than one city in the flat sheet, so moving house left stale rows behind.",
      count: row.customers_with_two_cities,
    },
    {
      name: "delete anomaly (customers)",
      finding:
        "Customers whose whole record is a single order line: deleting that line erases the customer.",
      count: row.customers_with_one_line,
    },
    {
      name: "delete anomaly (products)",
      finding:
        "Products sold only once: deleting that line erases the product, its category and its price.",
      count: row.products_with_one_line,
    },
  ];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function rowsText(columns: string[], rows: Row[], limit = 25): string {
  if (rows.length === 0) return "No rows.";

  const shown = rows.slice(0, limit);
  const lines = [
    columns.join(" | "),
    ...shown.map((row) => columns.map((column) => String(row[column] ?? "")).join(" | ")),
  ];

  if (rows.length > shown.length) {
    lines.push(`… ${rows.length - shown.length} more rows not shown.`);
  }
  return lines.join("\n");
}

function schemaText(tables: Awaited<ReturnType<typeof readSchema>>): string {
  return tables
    .map((table) => {
      const keys =
        table.primaryKey.length > 0
          ? ` key (${table.primaryKey.join(", ")})`
          : "";
      const rows =
        table.rows === null ? "" : `, ${table.rows} row(s) for your company`;
      const columnList = table.columns
        .map((column) => `${column.name} ${column.type}${column.keys.length ? ` [${column.keys.join(", ")}]` : ""}`)
        .join(", ");
      const links = table.foreignKeys
        .map((foreignKey) => `FK (${foreignKey.columns.join(", ")}) -> ${foreignKey.references}`)
        .join("; ");
      return `${table.schema}.${table.name}${keys}${rows}: ${columnList}${links ? `. ${links}` : ""}`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerSalesTools(
  server: McpServer,
  options: { env: DatabaseEnv; tenant: TenantContext | undefined },
) {
  const { env, tenant } = options;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Explain the business database design: the tables, their columns and types, primary keys, unique constraints and foreign keys, plus how many rows your company has in each. Use when the user asks how the sales data is structured, what a table or key is, or why the design is normalized. It returns metadata and row counts only, never sample rows, and reads only your company's counts.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            schema: z.enum(["public", "staging"]),
            name: z.string(),
            rows: z
              .number()
              .int()
              .nullable()
              .describe("Rows for your company in a business table; null for staging."),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
                keys: z.array(z.string()).describe("PK, FK or UNIQUE when the column is part of one."),
              }),
            ),
            primaryKey: z.array(z.string()),
            unique: z.array(z.array(z.string())),
            foreignKeys: z.array(
              z.object({
                columns: z.array(z.string()),
                references: z.string().describe("Target table and columns."),
              }),
            ),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!tenant) return noIdentity();

      try {
        const tables = await withDb(env, (db) => readSchema(db, tenant.orgId));
        if (tables.length === 0) {
          return errorResult(
            "The sales schema is empty: no migrations have been applied to this database. Run `npm run db:migrate`, then try again.",
          );
        }

        return {
          content: [{ type: "text", text: schemaText(tables) }],
          structuredContent: { tables },
        };
      } catch (error) {
        console.error("sales: describe_schema failed", error);
        return errorResult(
          "Could not read the sales schema right now. Tell the user the database lookup failed and try again once; if it keeps failing, check that DATABASE_URL is set and the migrations have run.",
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten named sales questions for the signed-in user's company, each by a fixed, parameterized query. Use when the user asks about revenue, top products or customers, orders by city, repeat customers, unsold products or the catalog price versus the price charged. Pass the question name only: the server never accepts SQL, a table name or a company id.",
      inputSchema: z.object({
        question: z
          .enum(QUESTION_NAMES)
          .describe(
            "Which fixed question to run. monthly_revenue, revenue_by_category, top_products, top_customers, orders_by_city, average_order_value, biggest_orders, repeat_customers, unsold_products or price_check.",
          ),
      }),
      outputSchema: z.object({
        question: z.string(),
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), cellSchema)),
        rowCount: z.number().int(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      if (!tenant) return noIdentity();

      const definition = QUESTIONS[question];
      try {
        const { rows } = await withDb(env, (db) =>
          db.query<Row>(definition.sql, [tenant.orgId]),
        );

        const data = {
          question,
          columns: definition.columns,
          rows: rows as Row[],
          rowCount: rows.length,
        };

        const emptyNote =
          question === "price_check" && rows.length === 0
            ? "\n\nNo product was ever sold at a price other than today's catalog price, so the copies agree."
            : question === "unsold_products" && rows.length === 0
              ? "\n\nEvery catalog product has been ordered at least once."
              : rows.length === 0
                ? "\n\nYour company has no rows yet. If you have not run `npm run db:seed -- --to <orgId>`, seed it and try again."
                : "";

        return {
          content: [
            {
              type: "text",
              text: `${definition.title}:\n${rowsText(definition.columns, rows)}${emptyNote}`,
            },
          ],
          structuredContent: data,
        };
      } catch (error) {
        console.error(`sales: question ${question} failed`, error);
        return errorResult(
          `Could not run the ${question} query right now. Tell the user the sales database lookup failed and try again once; if it keeps failing, check that DATABASE_URL is set and the migrations have run.`,
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat sheet with the normalized design",
      description:
        "Run one named question twice, once over staging.flat_sales (the sample spreadsheet) and once over the normalized tables for your company, then report where the answers differ and which anomalies the flat design has. Use when the user asks what normalization fixed, why the old spreadsheet was wrong, or why a customer appears with two cities. The flat table is the sample sheet; the normalized side is your company's rows.",
      inputSchema: z.object({
        question: z
          .enum(COMPARABLE_NAMES as [string, ...string[]])
          .describe(
            "Which comparable question to run: monthly_revenue, revenue_by_category, top_products, top_customers, orders_by_city, average_order_value, biggest_orders or repeat_customers.",
          ),
      }),
      outputSchema: z.object({
        question: z.string(),
        flatRows: z.number().int(),
        normalizedRows: z.number().int(),
        differences: z.array(
          z.object({
            key: z.string(),
            column: z.string(),
            flat: cellSchema,
            normalized: cellSchema,
          }),
        ),
        anomalies: z.array(
          z.object({
            name: z.string(),
            finding: z.string(),
            count: z.number().int(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      if (!tenant) return noIdentity();

      const definition: Question = QUESTIONS[question as keyof typeof QUESTIONS];
      if (!definition.flatSql) {
        return errorResult(
          `${question} cannot be answered from the flat sheet at all: it has no products or customers table to ask. That inability is the point. Try monthly_revenue, top_products or orders_by_city.`,
        );
      }

      try {
        const { flat, normalized, anomalies } = await withDb(env, async (db) => {
          const [flatResult, normalizedResult, anomalyResult] = await Promise.all([
            db.query<Row>(definition.flatSql as string),
            db.query<Row>(definition.sql, [tenant.orgId]),
            readAnomalies(db),
          ]);
          return {
            flat: flatResult.rows,
            normalized: normalizedResult.rows,
            anomalies: anomalyResult,
          };
        });

        const differences = compareRows(
          question as keyof typeof QUESTIONS,
          flat,
          normalized,
        );

        const differenceText =
          differences.length === 0
            ? "The two designs agree row for row on this question."
            : `${differences.length} difference(s):\n` +
              differences
                .map(
                  (difference) =>
                    `- ${difference.key} ${difference.column}: flat ${difference.flat ?? "(missing)"} vs normalized ${difference.normalized ?? "(missing)"}`,
                )
                .join("\n");

        const anomalyText = anomalies
          .filter((anomaly) => anomaly.count > 0)
          .map((anomaly) => `- ${anomaly.name} (${anomaly.count}): ${anomaly.finding}`)
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `Flat sheet vs normalized, ${definition.title.toLowerCase()}:\n${differenceText}\n\nAnomalies still in the flat sheet:\n${anomalyText || "- none found"}`,
            },
          ],
          structuredContent: {
            question,
            flatRows: flat.length,
            normalizedRows: normalized.length,
            differences,
            anomalies,
          },
        };
      } catch (error) {
        console.error(`sales: compare_designs ${question} failed`, error);
        return errorResult(
          `Could not compare the designs right now. Tell the user the database lookup failed and try again once; if it keeps failing, check that the migrations have run.`,
        );
      }
    },
  );
}
