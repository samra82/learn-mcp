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
    columns: ["product_id", "name", "category_id", "unit_price"],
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
    "seed: DATABASE_URL is not set. Put your Neon dev branch connection string in .dev.vars and try again.",
  );
  process.exit(1);
}

const client = new Client({ connectionString });
client.on("error", (error) => {
  console.error("seed: Postgres connection error", error);
});

await client.connect();
try {
  await client.query("BEGIN");

  const source = await client.query(
    "SELECT 1 FROM public.orders WHERE org_id = $1 LIMIT 1",
    [from],
  );
  if (source.rowCount === 0) {
    throw new Error(
      `Company ${from} has no orders, so there is nothing to copy. Run \`npm run db:migrate\` first.`,
    );
  }

  // Clear any earlier copy for the target, child tables first.
  for (const { table } of [...COPIES].reverse()) {
    await client.query(`DELETE FROM public.${table} WHERE org_id = $1`, [to]);
  }

  for (const { table, columns } of COPIES) {
    const list = columns.join(", ");
    const { rowCount } = await client.query(
      `INSERT INTO public.${table} (org_id, ${list})
       SELECT $1, ${list}
         FROM public.${table}
        WHERE org_id = $2`,
      [to, from],
    );
    console.log(`seed: ${table}: ${rowCount} rows`);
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
