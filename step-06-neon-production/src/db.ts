/**
 * The business database: Neon Postgres behind Cloudflare Hyperdrive.
 *
 * Sign-in data stays in D1 (`AUTH_DB`); sales data lives in Neon. The Worker
 * connects through the `HYPERDRIVE` binding, which pools connections to Neon,
 * and opens one short-lived `pg` Client per tool call:
 *
 * - A Worker can be restarted at any time and many copies answer requests, so
 *   a Client kept in a module-level variable would be shared unsafely and
 *   could be closed under another request.
 * - Hyperdrive keeps the underlying Postgres connections warm, so creating a
 *   Client per call is cheap. The connection string comes from the binding
 *   (`env.HYPERDRIVE.connectionString`), never from a tool argument.
 *
 * Every tool runs inside `forTenant`, which starts a transaction, sets
 * `app.tenant_id` from the verified tenant with `set_config(..., true)`, runs
 * the tool's queries on that same client and commits. Because the setting is
 * local to the transaction, a pooled connection never carries one company's
 * tenant into the next transaction.
 */

import { Client } from "pg";
import type { TenantContext } from "./tenant";

export type DatabaseEnv = {
  HYPERDRIVE: { connectionString: string };
};

// What a tool handler receives. It is the pg Client narrowed to `query`, so a
// tool can run parameterized SQL and nothing else.
export type Db = Pick<Client, "query">;

export type TenantDbContext = {
  env: DatabaseEnv;
  tenant: TenantContext;
};

/** The Postgres SQLSTATE on a thrown error, when it has one. */
export function dbErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const value = (error as { code?: unknown }).code;
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Pull only a Postgres error code for logs. Error messages and details can
 * include row values (for example a unique-constraint message), so they must
 * not be written to logs or returned to the model.
 */
export function logDbError(context: string, error: unknown): void {
  const code = dbErrorCode(error) ?? "unknown";
  console.error(`${context} (Postgres code ${code})`);
}

export async function forTenant<T>(
  ctx: TenantDbContext,
  run: (db: Db) => Promise<T>,
): Promise<T> {
  const connectionString = ctx.env.HYPERDRIVE?.connectionString;
  if (!connectionString) {
    throw new Error(
      "The HYPERDRIVE binding has no connection string. Locally set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env (or your shell); in production bind a Hyperdrive config to HYPERDRIVE.",
    );
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });

  // pg reports a dropped or failed connection as an "error" event. An
  // EventEmitter with no "error" listener throws it as an unhandled error,
  // which would crash the whole request. Logging only its code lets the
  // request's own error handling answer the tool call and leaves a trace.
  client.on("error", (error) => {
    logDbError("db: Postgres connection error", error);
  });

  await client.connect();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;
    // The company comes only from the verified tenant, and is passed as a
    // bound parameter. `true` (is_local) makes the setting last only until the
    // transaction ends, so a pooled connection never carries it into the next
    // transaction.
    await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [
      ctx.tenant.orgId,
    ]);
    const result = await run(client);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        logDbError("db: rollback failed", rollbackError);
      }
    }
    throw error;
  } finally {
    // Always close the connection, even when the query fails, so a failed
    // call cannot hold a Neon connection until the Worker is evicted.
    try {
      await client.end();
    } catch (error) {
      logDbError("db: failed to close Postgres connection", error);
    }
  }
}
