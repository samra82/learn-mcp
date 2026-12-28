#!/usr/bin/env node
/**
 * Copies the demo company's sample sales into another company, so the account
 * you signed in with (step 4) sees data in its own tenant.
 *
 *   npm run db:seed -- --to <orgId>
 *
 * The org id is the `orgId` that `whoami` reports in Claude. The copy keeps
 * every customer, product, order and line id unchanged, because org_id leads
 * every key: C-01 under demo-stockroom and C-01 under your company are two
 * different rows.
 *
 * It is safe to run more than once: inside one transaction it deletes the
 * target company's rows in foreign-key order, then copies the demo rows in.
 * Nothing is written if any step fails.
 *
 * Row-level security is forced on every business table, so the owner role is
 * subject to the policies too. This script sets `app.tenant_id` with
 * set_config(..., true) for each statement, changing it between the source
 * company (read) and the target company (delete/insert), because a policy
 * checks one company at a time.
 */

import pg from "pg";

const { Client } = pg;

const SOURCE_ORG = "demo-stockroom";

// Parent tables first: when copying in this order, every row a foreign key
// points at already exists. Deleting runs in the reverse order.
const COPIES = [
  { table: "categories", columns: ["category_id", "name"] },
  { table: "customers", columns: ["customer_id", "name", "email", "city"] },
  {
    table: "products",
    columns: [
      "product_id",
      "name",
      "category_id",
      "unit_price",
      "description",
      "description_embedding",
    ],
  },
  { table: "orders", columns: ["order_id", "order_date", "customer_id"] },
  {
    table: "order_items",
    columns: ["order_id", "product_id", "quantity", "unit_price"],
  },
];

function parseArgs(argv) {
  const args = { to: undefined, from: SOURCE_ORG };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--to") args.to = argv[i + 1];
    else if (argv[i] === "--from") args.from = argv[i + 1];
  }
  return args;
}

const { to, from } = parseArgs(process.argv.slice(2));

if (!to) {
  console.error(
    "seed: tell me which company to fill, e.g.\n" +
      "  npm run db:seed -- --to <orgId>\n" +
      "Use the orgId that `whoami` shows in Claude.",
  );
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error(
    "seed: DATABASE_URL is not set. Put your Neon dev branch owner connection string in .dev.vars and try again.",
  );
  process.exit(1);
}

const client = new Client({
  connectionString,
  connectionTimeoutMillis: 15_000,
  query_timeout: 15_000,
});
client.on("error", (error) => {
  console.error("seed: Postgres connection error", error);
});

async function setTenant(orgId) {
  await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [
    orgId,
  ]);
}

await client.connect();
try {
  await client.query("BEGIN");

  // Read the source company under its own tenant.
  await setTenant(from);
  const source = await client.query(
    "SELECT 1 FROM public.orders WHERE org_id = $1 LIMIT 1",
    [from],
  );
  if (source.rowCount === 0) {
    throw new Error(
      `Company ${from} has no orders, so there is nothing to copy. Run \`npm run db:migrate\` first.`,
    );
  }

  // Read every source row while the setting is the source company.
  const rowsByTable = [];
  for (const { table, columns } of COPIES) {
    const { rows } = await client.query(
      `SELECT ${columns.join(", ")}
         FROM public.${table}
        WHERE org_id = $1`,
      [from],
    );
    rowsByTable.push(rows);
  }

  // Clear any earlier copy for the target, child tables first.
  await setTenant(to);
  for (const { table } of [...COPIES].reverse()) {
    await client.query(`DELETE FROM public.${table} WHERE org_id = $1`, [to]);
  }

  // Insert each table's rows for the target, parents first. Every value is a
  // bound parameter; org_id is the target company from the command line.
  for (let index = 0; index < COPIES.length; index += 1) {
    const { table, columns } = COPIES[index];
    const rows = rowsByTable[index];
    const columnList = ["org_id", ...columns].join(", ");
    const placeholders = ["$1", ...columns.map((_, i) => `$${i + 2}`)].join(", ");
    const insertSql = `INSERT INTO public.${table} (${columnList}) VALUES (${placeholders})`;
    for (const row of rows) {
      await client.query(insertSql, [to, ...columns.map((column) => row[column])]);
    }
    console.log(`seed: ${table}: ${rows.length} rows`);
  }

  await client.query("COMMIT");
  console.log(`seed: copied ${from} into ${to}`);
} catch (error) {
  await client.query("ROLLBACK");
  console.error(`seed: ${error.message}`);
  process.exitCode = 1;
} finally {
  try {
    await client.end();
  } catch (error) {
    console.error("seed: failed to close Postgres connection", error);
  }
}
