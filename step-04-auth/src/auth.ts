/**
 * Better Auth configuration for the MCP server.
 *
 * This file runs inside the Cloudflare Worker, so the auth instance is built
 * lazily: `env.AUTH_DB` (the D1 binding) and the secrets only exist at request
 * time, and a D1 binding cannot be opened at module scope.
 *
 * Auth data (users, sessions, OAuth clients, organizations) lives in D1.
 * Business data stays in Workers KV here and moves to Neon from step 5.
 */

import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { adminRole, ac, memberRole } from "./auth-roles";
import { fetchClientMetadataResource } from "./oauth-network";

export type AuthEnv = {
  AUTH_DB: D1Database;
  BETTER_AUTH_URL?: string;
  BETTER_AUTH_SECRET: string;
};

export function trustedAuthOrigins(baseURL: string): string[] {
  const hostname = new URL(baseURL).hostname;
  const isLocalBaseURL =
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";

  return [
    ...new Set(
      isLocalBaseURL
        ? [baseURL, "http://localhost:8787", "http://127.0.0.1:8787"]
        : [baseURL],
    ),
  ];
}

function buildAuth(env: AuthEnv) {
  const baseURL = (env.BETTER_AUTH_URL ?? "http://localhost:8787").replace(/\/$/, "");

  return betterAuth({
    // Better Auth detects a D1 binding by its batch/exec/prepare methods and
    // wraps it in its own SQLite dialect, so the binding goes in directly.
    database: env.AUTH_DB,

    // baseURL drives the OAuth issuer, redirect URIs, discovery metadata and
    // the JWKS URL, so it must match the URL clients connect to exactly.
    baseURL,

    // Signs session cookies, JWTs and the sealed request state used by
    // confirmations. Never hard-code it: `wrangler secret put` in production,
    // `.dev.vars` locally.
    secret: env.BETTER_AUTH_SECRET,

    // Origins allowed to start a sign-in or send a session cookie. `baseURL`
    // covers the deployed Worker and, locally, the wrangler dev URL; the
    // localhost entries keep a developer's browser working when the base URL
    // was set to the deployed origin for a test.
    trustedOrigins: trustedAuthOrigins(baseURL),

    plugins: [
      // The jwt() plugin publishes the JWKS endpoint that access tokens are
      // verified against. We disable its cookie header mode because MCP
      // clients send `Authorization: Bearer`, not cookies.
      jwt({ disableSettingJwtHeader: true }),

      // mcp() is the OAuth 2.1 authorization server *and* the protected
      // resource: it registers clients, issues tokens bound to this resource,
      // serves the RFC 9728 protected-resource metadata, and points discovery
      // at the endpoints Claude and ChatGPT expect. Because it already is the
      // OAuth provider, we must not add oauthProvider() alongside it.
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        // The canonical resource identifier. Tokens are audienced to it, and
        // requireMcpAuth rejects a token minted for anything else.
        resource: `${baseURL}/mcp`,
        scopes: ["mcp:tools"],
        // Enable dynamic client registration for testing (CIMD is the preferred
        // path for Claude/ChatGPT, but DCR is the spec fallback).
        allowDynamicClientRegistration: true,
        // Bind the token to the company the user connected with. `referenceId`
        // is the active organization when the client asked for one; otherwise
        // we bind it to the user's own (personal) company, so every token names
        // exactly one tenant.
        //
        // Only the company id goes in the token. The user's role is NOT a claim:
        // it is read from the membership table on every request, so a demotion
        // or removal takes effect on the next call rather than when the token
        // expires.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};
          const orgId = referenceId ?? (await findPersonalOrgId(env.AUTH_DB, user.id));
          if (!orgId) return {};
          return { org_id: orgId };
        },
      }),

      // Client ID Metadata Documents: the client hosts a JSON document at an
      // HTTPS URL that is also its client_id. This is the preferred way for
      // Claude and ChatGPT to register, and needs no prior registration.
      // Dynamic Client Registration stays available as the fallback the spec
      // still allows.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        metadataStaleIfError: "6h",
      }),

      // Companies (tenants) and roles. The first person to create a company is
      // its admin; everyone else joins as a member.
      organization({
        creatorRole: "admin",
        ac,
        roles: { admin: adminRole, member: memberRole },
      }),
    ],

    // First sign-in creates the user's personal company, so no tool ever has
    // to cope with a user who belongs to no company.
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            try {
              await ensurePersonalOrg(env.AUTH_DB, user.id, user.name || user.email);
            } catch (error) {
              // Never block sign-up on this. The next sign-in retries, and the
              // tenant module in step 7 refuses tool calls for a user with no
              // company rather than leaking data.
              console.error("auth: could not create the personal company", error);
            }
          },
        },
      },
    },

    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // refresh at most once a day
      cookieCache: { enabled: true, maxAge: 60 * 5 },
    },

    emailAndPassword: { enabled: true, requireEmailVerification: false },

    advanced: { database: { generateId: () => crypto.randomUUID() } },
  });
}

export type Auth = ReturnType<typeof buildAuth>;

let cached: { db: D1Database; auth: Auth } | undefined;

export async function getAuth(env: AuthEnv): Promise<Auth> {
  if (cached?.db === env.AUTH_DB) return cached.auth;

  const auth = buildAuth(env);
  // Resolve Better Auth's request-bound context before caching the instance.
  // Otherwise its lazy promise may first be created by one request and reused
  // by a later Worker request after the creator has ended.
  await auth.$context;
  cached = { db: env.AUTH_DB, auth };
  return auth;
}

async function findPersonalOrgId(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1")
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

/**
 * Creates the personal company a new user starts in.
 *
 * Runs from the user-create hook, which fires inside sign-up. We write the two
 * rows directly rather than calling `auth.api.createOrganization`, because that
 * API needs a session (request headers) which the hook does not have.
 */
async function ensurePersonalOrg(db: D1Database, userId: string, displayName: string) {
  const existing = await findPersonalOrgId(db, userId);
  if (existing) return;

  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const now = Date.now();
  const orgName = `${displayName}'s company`;
  // Slugs are unique, so derive one from the user id rather than the name.
  const slug = `personal-${userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16).toLowerCase()}`;

  await db.batch([
    db
      .prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      )
      .bind(orgId, orgName, slug, now),
    db
      .prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(memberId, orgId, userId, "admin", now),
  ]);
}
