#!/usr/bin/env node
/**
 * Creates the enterprise tier's own database, `stockroom_enterprise`, in the
 * same Neon project and branch as `DATABASE_URL`, if it does not exist yet.
 *
 * Run it once with:  npm run db:create:enterprise
 *
 * The owner connection string (`DATABASE_URL`) must be allowed to create
 * databases (`rolcreatedb`, which Neon's owner role has). The database starts
 * empty: `npm run db:migrate:all` then applies every numbered migration to it,
 * and the router reaches it through the `HYPERDRIVE_ENTERPRISE` binding with
 * the least-privilege `app_connector` role (a role is shared by every database
 * in the Postgres cluster, so the role created by 005_connector_role.sql
 * works here and gets its grants when the migrations run on this database).
 */

import pg from "pg";

const { Client } = pg;
const DEDICATED_DATABASE = "stockroom_enterprise";

const adminUrl = process.env.DATABASE_URL;
if (!adminUrl) {
  console.error(
    "create-dedicated: DATABASE_URL is not set. Put the owner connection string in .dev.vars and try again.",
  );
  process.exit(1);
}

const client = new Client({
  connectionString: adminUrl,
  connectionTimeoutMillis: 15_000,
  query_timeout: 15_000,
});
client.on("error", (error) => {
  console.error("create-dedicated: Postgres connection error", error.code ?? "unknown");
});

await client.connect();
try {
  const existing = await client.query(
    "SELECT 1 FROM pg_database WHERE datname = $1",
    [DEDICATED_DATABASE],
  );
  if (existing.rowCount > 0) {
    console.log(`Database ${DEDICATED_DATABASE} already exists.`);
  } else {
    // Database names cannot be passed as a query parameter. The name is a
    // constant in this file, never user input.
    await client.query(`CREATE DATABASE ${DEDICATED_DATABASE}`);
    console.log(`Created database ${DEDICATED_DATABASE}.`);
  }
} catch (error) {
  console.error(`create-dedicated: ${error.message}`);
  process.exitCode = 1;
} finally {
  try {
    await client.end();
  } catch (error) {
    console.error("create-dedicated: failed to close Postgres connection", error.code ?? "unknown");
  }
}
