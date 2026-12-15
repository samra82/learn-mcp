/**
 * Per-request tenant context.
 *
 * Every tool call needs to know three things, and it must not be able to
 * choose them:
 *
 * - **who** is calling: the user id, from the verified token's `sub` claim;
 * - **which company**: the org id the token was issued for, from its `org_id`
 *   claim. It is never a tool argument, so a model cannot ask for another
 *   company's data;
 * - **what they may do**: their role, read from the `member` table on *every*
 *   request. The role is deliberately not trusted from the token or from
 *   anything the user chose earlier, because a company admin can demote or
 *   remove someone at any time and the next call must respect that.
 *
 * Keeping this in one module means every tool gets the same answer, and there
 * is a single place to audit.
 */

import type { JWTPayload } from "jose";

export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

export type TenantContext = {
  userId: string;
  orgId: string;
  role: Role;
};

export type TenantResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; status: 401 | 403; message: string };

/**
 * Resolves the caller's identity from verified token claims plus a D1 lookup.
 *
 * Call this once per request, after the token has been verified and before any
 * tool runs. A failure here means "do not serve this request": the token may be
 * valid, but the person is no longer entitled to act for that company.
 */
export async function resolveTenant(
  db: D1Database,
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

  const row = await db
    .prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1")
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

  // Unknown role values collapse to the least privilege, so a typo in the
  // database never grants admin rights.
  return {
    ok: true,
    tenant: { userId, orgId, role: row.role === "admin" ? "admin" : "member" },
  };
}
