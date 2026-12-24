/**
 * Per-request tenant context and tenant-scoped helpers.
 *
 * Every tool call needs to know five things, and it must not be able to
 * choose them:
 *
 * - **who** is calling: the user id, from the verified token's `sub` claim;
 * - **which company**: the org id the token was issued for, from its `org_id`
 *   claim. It is never a tool argument, so a model cannot ask for another
 *   company's data;
 * - **what they may do**: their role, read from the `member` table on *every*
 *   request. The role is deliberately not trusted from the token or from
 *   anything the user chose earlier, because a company admin can demote or
 *   remove someone at any time and the next call must respect that;
 * - **which isolation tier** the company is on (`shared` or `dedicated`),
 *   read from the shared database's `tenants` table. A missing row means
 *   `shared`, the default;
 * - **which database binding** routes its queries (`HYPERDRIVE` for shared
 *   tables, `HYPERDRIVE_ENTERPRISE` for an enterprise company's own Neon
 *   database). Only the tenant router (`tenant-router.ts`) turns it into a
 *   connection; tool code never reads it or branches on the tier.
 *
 * Keeping this in one module means every tool gets the same answer, and there
 * is a single place to audit.
 */

import type { JWTPayload } from "jose";
import { logDbError } from "./pg-errors";
import {
  loadTenantRoute,
  type DatabaseBinding,
  type TenantDatabaseEnv,
} from "./tenant-router";

export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

export const TIERS = ["shared", "dedicated"] as const;
export type TenantTier = (typeof TIERS)[number];

export type TenantContext = {
  userId: string;
  orgId: string;
  role: Role;
  tier: TenantTier;
  databaseBinding: DatabaseBinding;
};

/**
 * The company and user carried with every background message, Workflow run,
 * task and event. Handlers re-check the user's current membership and role
 * before acting on it.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export type TenantResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; status: 401 | 403 | 500; message: string };

/** What `resolveTenant` needs: the auth D1 database and the tenant bindings. */
export type TenantResolveEnv = { AUTH_DB: D1Database } & TenantDatabaseEnv;

/**
 * Resolves the caller's identity from verified token claims plus the auth
 * and tenant databases.
 *
 * Call this once per request, after the token has been verified and before any
 * handler runs. A failure here means "do not serve this request": the token
 * may be valid, but the person is no longer entitled to act for that company,
 * or the company's route could not be read.
 */
export async function resolveTenant(
  env: TenantResolveEnv,
  claims: JWTPayload,
): Promise<TenantResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  if (!userId) {
    return {
      ok: false,
      status: 401,
      message: "The access token has no subject claim, so it does not identify a user.",
    };
  }

  // The company comes from the token the client was issued for. If a token has
  // no company bound to it, it cannot be used with a server that keeps each
  // company's data apart.
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!orgId) {
    return {
      ok: false,
      status: 403,
      message:
        "This access token is not bound to a company. Disconnect and connect again, choosing a company.",
    };
  }

  // Is this person still a member of the token's company, and what is their
  // current role there? A missing row means removed (or never added), so the
  // next call after a removal is refused even while the token is valid.
  const row = await env.AUTH_DB.prepare(
    "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
  )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!row) {
    return {
      ok: false,
      status: 403,
      message:
        "You are not a member of this company any more. Ask a company admin to add you again, then reconnect.",
    };
  }

  // Which database routes this company? Read the tenants registry from the
  // shared database. A failure here refuses the request instead of guessing a
  // tier, and the error is logged as a Postgres code only.
  let route;
  try {
    route = await loadTenantRoute(env, orgId);
  } catch (error) {
    logDbError("tenant: could not load the company's database route", error);
    return {
      ok: false,
      status: 500,
      message:
        "Could not check which database this company uses right now. Try again in a moment; if it keeps failing, ask Stockroom to check the server's tenant routing.",
    };
  }

  // Unknown role values collapse to the least privilege, so a typo in the
  // database never grants admin rights.
  return {
    ok: true,
    tenant: {
      userId,
      orgId,
      role: row.role === "admin" ? "admin" : "member",
      tier: route.tier,
      databaseBinding: route.databaseBinding,
    },
  };
}

/**
 * A single tenant-scoped key segment. Colons separate segments, so a value that
 * contains one could make two different builders produce the same key.
 */
function segment(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  if (value.includes(":")) {
    throw new RangeError(
      `${label} cannot contain ":" because keys use it as the separator.`,
    );
  }
  return value;
}

/**
 * Builds a KV key that no other company can share, for example
 * `tenantKey(ctx, "settings")` → `org:<orgId>:settings`.
 */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  const orgId = segment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new RangeError(
      "tenantKey needs at least one key part, for example tenantKey(ctx, 'settings').",
    );
  }
  const suffix = parts.map((part, index) => segment(part, `key part ${index + 1}`));
  return `org:${orgId}:${suffix.join(":")}`;
}

export type TenantObjectScope = "user" | "company";

/**
 * Builds the name of a Durable Object. The default is per user
 * (`org:<orgId>:user:<userId>`); `scope: "company"` names company-wide state
 * (`org:<orgId>`). Never build a name from tool input.
 */
export function tenantObjectName(
  ctx: TenantContext,
  scope: TenantObjectScope = "user",
): string {
  const orgId = segment(ctx.orgId, "orgId");
  if (scope === "company") return `org:${orgId}`;
  if (scope === "user") {
    const userId = segment(ctx.userId, "userId");
    return `org:${orgId}:user:${userId}`;
  }
  throw new RangeError(`Unknown tenant object scope: ${String(scope)}`);
}

/**
 * Builds the envelope that later steps attach to queue messages, Workflow
 * parameters, tasks and events. A fresh request id is generated when none is
 * supplied.
 */
export function tenantEnvelope(
  ctx: TenantContext,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  if (typeof requestId !== "string" || requestId.length === 0) {
    throw new TypeError("requestId must be a non-empty string.");
  }
  return {
    orgId: segment(ctx.orgId, "orgId"),
    userId: segment(ctx.userId, "userId"),
    requestId,
  };
}
