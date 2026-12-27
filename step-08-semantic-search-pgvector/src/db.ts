/**
 * The business database: Neon Postgres behind Cloudflare Hyperdrive.
 *
 * Sign-in data stays in D1 (`AUTH_DB`); sales data lives in Neon. The Worker
 * asks the tenant router (`tenant-router.ts`) for the right Hyperdrive
 * binding: the shared database for shared-tier companies, or an enterprise
 * company's own database behind its own Hyperdrive config. The tool never
 * sees which one it got.
 *
 * - A Worker can be restarted at any time and many copies answer requests, so
 *   a Client kept in a module-level variable would be shared unsafely and
 *   could be closed under another request.
 * - Hyperdrive keeps the underlying Postgres connections warm, so creating a
 *   Client per call is cheap. The connection string comes from the binding the
 *   router chooses, never from a tool argument.
 *
 * Every tool runs inside `forTenant`, which starts a transaction, sets
 * `app.tenant_id` from the verified tenant with `set_config(..., true)`, runs
 * the tool's queries on that same client and commits. Because the setting is
 * local to the transaction, a pooled connection never carries one company's
 * tenant into the next transaction.
 */

import type { Client } from "pg";
import { logDbError } from "./pg-errors";
import type { TenantContext } from "./tenant";
import { tenantClient, type TenantDatabaseEnv } from "./tenant-router";

export { dbErrorCode, logDbError } from "./pg-errors";

export type DatabaseEnv = TenantDatabaseEnv;

// What a tool handler receives. It is the pg Client narrowed to `query`, so a
// tool can run parameterized SQL and nothing else.
export type Db = Pick<Client, "query">;

export type TenantDbContext = {
  env: DatabaseEnv;
  tenant: TenantContext;
};

export async function forTenant<T>(
  ctx: TenantDbContext,
  run: (db: Db) => Promise<T>,
): Promise<T> {
  // The tenant router returns the right client for this company's binding.
  // A missing binding fails with a clear error before any connection opens.
  const client = tenantClient(ctx.env, ctx.tenant);

  // pg reports a dropped or failed connection as an "error" event. An
  // EventEmitter with no "error" listener throws it as an unhandled error,
  // which would crash the whole request. Closing the socket in Workers can
  // also surface as a socket-closed error event, so ignore that during our own
  // cleanup and log only its code for real failures.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) logDbError("db: Postgres connection error", error);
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
    closing = true;
    try {
      await client.end();
    } catch (error) {
      logDbError("db: failed to close Postgres connection", error);
    }
  }
}
