#!/usr/bin/env node
/**
 * Applies the numbered SQL files in db/migrations/ in order and records each
 * one in a `schema_migrations` table, so every Neon branch (dev, step-06 and
 * the throwaway test branches) ends up with the same schema.
 *
 * Run it with:  npm run db:migrate
 * It reads DATABASE_URL from the environment. The npm script loads .dev.vars
 * first (--env-file-if-exists=.dev.vars); a test or CI job can pass its own
 * value instead.
 *
 * Why the runner lives in this project:
 * - The same numbered files are what git, tests and deploys use, so there is
 *   no hand-run SQL drifting between branches.
 * - It uses the same `pg` driver as the Worker: no extra CLI or ORM to install.
 * - It is short enough to read, which is the point of this step.
 *
 * Rules that keep it safe:
 * - Each file runs inside its own transaction: either the whole file and its
 *   record apply, or neither does.
 * - A file is applied at most once, in filename order.
 * - If an already-applied file's contents changed, the run stops, because
 *   editing a migration that already ran leaves branches out of step. Add a
 *   new numbered file instead.
 */

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const { Client } = pg;

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL("../db/migrations/", import.meta.url),
);

function checksum(sql) {
  return createHash("sha256").update(sql).digest("hex");
}

export async function runMigrations({
  databaseUrl,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  migrationTenant = "demo-stockroom",
  log = console.log,
} = {}) {
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is not set. Put your Neon dev branch connection string in .dev.vars, then run `npm run db:migrate` again.",
    );
  }

  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  const client = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
  client.on("error", (error) => {
    console.error("migrate: Postgres connection error", error);
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now(),
        checksum text NOT NULL
      )
    `);

    const applied = new Map(
      (await client.query("SELECT id, checksum FROM schema_migrations")).rows.map(
        (row) => [row.id, row.checksum],
      ),
    );

    let appliedCount = 0;
    for (const file of files) {
      const sql = await readFile(path.join(migrationsDir, file), "utf8");
      const hash = checksum(sql);

      if (applied.has(file)) {
        if (applied.get(file) !== hash) {
          throw new Error(
            `Migration ${file} was already applied but its contents changed. Do not edit an applied migration; add a new numbered file instead.`,
          );
        }
        log(`Already applied ${file}`);
        continue;
      }

      log(`Applying ${file}...`);
      await client.query("BEGIN");
      try {
        // Forced row-level security applies the policies to the table owner
        // too. Data statements in a migration only touch the demo company
        // (004 seeds it), so set the same tenant the tools set. DDL is not
        // affected by row-level security.
        await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [
          migrationTenant,
        ]);
        // A multi-statement SQL string uses pg's simple query protocol, which
        // cannot take parameters; migration files never take input anyway.
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)",
          [file, hash],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(
          `Migration ${file} failed and was rolled back: ${error.message}`,
          { cause: error },
        );
      }
      appliedCount += 1;
      log(`Applied ${file}`);
    }

    log(
      appliedCount === 0
        ? "No new migrations."
        : `Done: ${appliedCount} migration(s) applied.`,
    );
    return { applied: appliedCount };
  } finally {
    try {
      await client.end();
    } catch (error) {
      console.error("migrate: failed to close Postgres connection", error);
    }
  }
}

async function main() {
  try {
    await runMigrations({ databaseUrl: process.env.DATABASE_URL });
  } catch (error) {
    console.error(`migrate: ${error.message}`);
    process.exitCode = 1;
  }
}

// Run only when invoked as a script, so a test or seed script can import
// runMigrations and point it at its own database.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
