/**
 * The tenant router: the one place that turns a resolved tenant into a
 * database client.
 *
 * - A shared-tier company uses the shared Hyperdrive binding (`HYPERDRIVE`)
 *   pointing at the shared Neon database, where forced row-level security
 *   keeps its rows apart from everyone else's.
 * - An enterprise company has a row in `public.tenants` naming its own
 *   binding (`HYPERDRIVE_ENTERPRISE`), which points at its own Neon database.
 *
 * Tools never see the tier or the binding. They call `forTenant(ctx, run)` in
 * db.ts exactly as in step 6, and `forTenant` asks this module for the right
 * client. Moving a company between tiers changes its `tenants` row and the
 * binding in cloudflare.config.ts, not a line of tool code.
 *
 * The registry lives in the shared database because the router must read it
 * before it knows which database to open. A missing row means `shared`, so a
 * new company needs no insert; only a move to a dedicated database writes a
 * row. Forced row-level security on `tenants` lets the connector read only
 * its own company's row, and the connector has SELECT only (never UPDATE).
 */

import { Client } from "pg";
import { logDbError } from "./pg-errors";
import type { TenantContext, TenantTier } from "./tenant";

export const DATABASE_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type DatabaseBinding = (typeof DATABASE_BINDINGS)[number];

/** The Hyperdrive bindings the router may use, keyed by binding name. */
export type TenantDatabaseEnv = Partial<
  Record<DatabaseBinding, { connectionString?: string }>
>;

export function isDatabaseBinding(value: unknown): value is DatabaseBinding {
  return (
    typeof value === "string" &&
    (DATABASE_BINDINGS as readonly string[]).includes(value)
  );
}

export function isTenantTier(value: unknown): value is TenantTier {
  return value === "shared" || value === "dedicated";
}

/**
 * Returns the connection string for a binding, failing with a clear message
 * if the binding or its local connection string is missing. The password
 * lives only in the binding (from the Hyperdrive config in production, or
 * the git-ignored `.env` locally), never in code.
 */
export function connectionStringFor(
  env: TenantDatabaseEnv,
  binding: DatabaseBinding,
): string {
  if (!isDatabaseBinding(binding)) {
    throw new RangeError(`Unknown tenant database binding: ${String(binding)}`);
  }
  const connectionString = env[binding]?.connectionString;
  if (!connectionString) {
    throw new Error(
      `The ${binding} Hyperdrive binding has no connection string. Locally set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding} in .env; in production bind its Hyperdrive config in cloudflare.config.ts.`,
    );
  }
  return connectionString;
}

export type TenantRoute = {
  tier: TenantTier;
  databaseBinding: DatabaseBinding;
};

/** The route for a company with no row in `public.tenants`. */
export const DEFAULT_TENANT_ROUTE: TenantRoute = {
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

/**
 * Turns a `tenants` row into a route, or fails closed. Unknown values and a
 * tier that disagrees with its binding (a shared company pointing at a
 * dedicated database, or the reverse) are refused rather than guessed.
 */
export function parseTenantRoute(
  row: { tier: unknown; database_binding: unknown } | null | undefined,
): TenantRoute {
  if (!row) return DEFAULT_TENANT_ROUTE;

  if (!isTenantTier(row.tier) || !isDatabaseBinding(row.database_binding)) {
    throw new Error(
      "This company's tenant route has an unrecognised tier or database binding.",
    );
  }

  const isSharedTier = row.tier === "shared";
  const isSharedBinding = row.database_binding === "HYPERDRIVE";
  if (isSharedTier !== isSharedBinding) {
    throw new Error(
      "This company's tenant route tier and database binding disagree.",
    );
  }

  return { tier: row.tier, databaseBinding: row.database_binding };
}

/**
 * Reads a company's route from `public.tenants` in the shared database,
 * inside a transaction with the company set so row-level security applies.
 * Returns the default shared route when the company has no row.
 */
export async function loadTenantRoute(
  env: TenantDatabaseEnv,
  orgId: string,
): Promise<TenantRoute> {
  const connectionString = connectionStringFor(env, "HYPERDRIVE");
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
  let closing = false;
  client.on("error", (error) => {
    // Closing the socket in Workers can surface as a socket-closed error event.
    // That is our own cleanup, not a failed query, so only log real failures.
    if (!closing) logDbError("tenant-router: Postgres connection error", error);
  });

  await client.connect();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [
      orgId,
    ]);
    const { rows } = await client.query<{
      tier: string;
      database_binding: string;
    }>(
      "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1 LIMIT 1",
      [orgId],
    );
    await client.query("COMMIT");
    inTransaction = false;
    return parseTenantRoute(rows[0] ?? null);
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        logDbError("tenant-router: rollback failed", rollbackError);
      }
    }
    throw error;
  } finally {
    closing = true;
    try {
      await client.end();
    } catch (error) {
      logDbError("tenant-router: failed to close Postgres connection", error);
    }
  }
}

/**
 * Creates the Postgres client for a tenant's database. The caller connects,
 * runs a transaction with the tenant set and closes it (see db.ts's
 * `forTenant`).
 */
export function tenantClient(
  env: TenantDatabaseEnv,
  tenant: Pick<TenantContext, "databaseBinding">,
): Client {
  const connectionString = connectionStringFor(env, tenant.databaseBinding);
  return new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
}
