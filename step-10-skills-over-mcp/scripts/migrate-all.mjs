#!/usr/bin/env node
/**
 * Applies every pending numbered migration to every tenant database:
 *
 * - the shared database (`DATABASE_URL`, binding `HYPERDRIVE`), and
 * - each dedicated tenant database (`DATABASE_URL_ENTERPRISE`, binding
 *   `HYPERDRIVE_ENTERPRISE`, and any future binding mapped in OWNER_URL_ENV).
 *
 * Run it with:  npm run db:migrate:all
 *
 * The same files in db/migrations/ run against each database, so the shared
 * tables and every enterprise company's database stay on the same schema. A
 * database is reached with its owner connection string (migrations change the
 * schema; the Worker's connector role cannot); these values stay in the
 * git-ignored .dev.vars, never in the Worker.
 *
 * Bindings come from two places:
 * - every non-shared binding whose owner connection variable is set, so a
 *   newly created enterprise database is migrated even before its first
 *   tenant row; and
 * - the shared database's public.tenants table, so a tenant row naming a
 *   binding this script does not know fails loudly instead of being skipped.
 *
 * On Neon the owner role has BYPASSRLS, so reading tenants sees every row
 * even though the table has forced row-level security.
 */

import { pathToFileURL } from "node:url";
import path from "node:path";
import pg from "pg";
import { runMigrations } from "./migrate.mjs";

const { Client } = pg;

export const SHARED_BINDING = "HYPERDRIVE";

// Binding name -> environment variable holding that database's owner URL.
// Add a row here when a new dedicated database and binding are created.
export const OWNER_URL_ENV = {
  HYPERDRIVE: "DATABASE_URL",
  HYPERDRIVE_ENTERPRISE: "DATABASE_URL_ENTERPRISE",
};

function ownerUrlFor(binding) {
  const envName = OWNER_URL_ENV[binding];
  if (!envName) {
    throw new Error(
      `No owner connection variable is mapped to database binding ${binding}. Add it to OWNER_URL_ENV in scripts/migrate-all.mjs.`,
    );
  }
  const url = process.env[envName];
  if (!url) {
    throw new Error(
      `${envName} is not set. Put the ${binding} database's owner connection string in .dev.vars, then run \`npm run db:migrate:all\` again.`,
    );
  }
  return url;
}

async function bindingsInSharedRegistry(sharedUrl) {
  const client = new Client({
    connectionString: sharedUrl,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
  client.on("error", (error) => {
    console.error("migrate-all: Postgres connection error", error.code ?? "unknown");
  });
  await client.connect();
  try {
    const { rows } = await client.query(
      "SELECT DISTINCT database_binding FROM public.tenants ORDER BY database_binding",
    );
    return rows.map((row) => row.database_binding);
  } finally {
    try {
      await client.end();
    } catch (error) {
      console.error("migrate-all: failed to close Postgres connection", error.code ?? "unknown");
    }
  }
}

export async function migrateAllTenantDatabases({ log = console.log } = {}) {
  const sharedUrl = ownerUrlFor(SHARED_BINDING);
  const bindings = new Set([SHARED_BINDING]);

  // Every dedicated binding whose owner connection string is configured.
  for (const [binding, envName] of Object.entries(OWNER_URL_ENV)) {
    if (binding !== SHARED_BINDING && process.env[envName]) {
      bindings.add(binding);
    }
  }

  log("== Shared database (HYPERDRIVE) ==");
  await runMigrations({ databaseUrl: sharedUrl, log });

  // Read the registry after the shared migration created public.tenants.
  for (const binding of await bindingsInSharedRegistry(sharedUrl)) {
    if (!(binding in OWNER_URL_ENV)) {
      throw new Error(
        `The tenants table names database binding ${JSON.stringify(binding)}, which scripts/migrate-all.mjs does not know. Add its owner connection variable to OWNER_URL_ENV in scripts/migrate-all.mjs.`,
      );
    }
    bindings.add(binding);
  }

  const dedicated = [...bindings].filter((binding) => binding !== SHARED_BINDING);
  for (const binding of dedicated) {
    log(`== Tenant database (${binding}) ==`);
    await runMigrations({ databaseUrl: ownerUrlFor(binding), log });
  }

  const list = [...bindings].join(", ");
  log(
    dedicated.length === 0
      ? `Done: the shared database is up to date (no dedicated databases configured).`
      : `Done: migrations applied across ${bindings.size} databases (${list}).`,
  );
  return { bindings: [...bindings] };
}

async function main() {
  try {
    await migrateAllTenantDatabases();
  } catch (error) {
    console.error(`migrate-all: ${error.message}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
