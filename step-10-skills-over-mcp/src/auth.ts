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

import { betterAuth, type Session } from "better-auth";
import { getOrgAdapter, jwt, organization } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { adminRole, ac, memberRole } from "./auth-roles";
import { fetchClientMetadataResource } from "./oauth-network";
import { type TenantContext } from "./tenant";

export type AuthEnv = {
  AUTH_DB: D1Database;
  BETTER_AUTH_URL?: string;
  BETTER_AUTH_SECRET: string;
  // Optional comma-separated list of OIDC identity-provider origins allowed for
  // per-company SSO discovery. Appended to trustedOrigins so SSO registration
  // accepts discovery and endpoint URLs from these hosts. Kept out of
  // trustedAuthOrigins so that function's tested output stays unchanged.
  SSO_TRUSTED_ORIGINS?: string;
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

  // Origins allowed to start a sign-in or send a session cookie. `baseURL`
  // covers the deployed Worker and, locally, the cf dev URL; the
  // localhost entries keep a developer's browser working when the base URL
  // was set to the deployed origin for a test. SSO_TRUSTED_ORIGINS adds the
  // identity-provider origins an admin allows for per-company SSO discovery
  // (never the client secret, which stays server-side).
  const ssoTrustedOrigins = (env.SSO_TRUSTED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  return betterAuth({
    // Better Auth detects a D1 binding by its batch/exec/prepare methods and
    // wraps it in its own SQLite dialect, so the binding goes in directly.
    database: env.AUTH_DB,

    // baseURL drives the OAuth issuer, redirect URIs, discovery metadata and
    // the JWKS URL, so it must match the URL clients connect to exactly.
    baseURL,

    // Signs session cookies, JWTs and the sealed request state used by
    // confirmations. Never hard-code it: `cf workers secrets update` in
    // production, `.dev.vars` locally.
    secret: env.BETTER_AUTH_SECRET,

    // Origins allowed to start a sign-in or send a session cookie.
    trustedOrigins: [...trustedAuthOrigins(baseURL), ...ssoTrustedOrigins],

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
        // path for Claude/ChatGPT, but DCR is the spec fallback). MCP Inspector
        // registers without a browser session, so open DCR is required for it
        // to reach the sign-in page.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Clients like MCP Inspector omit `application_type`; infer "native"
        // from a localhost redirect so their http://localhost callback passes
        // validation, while remote https clients still register as web.
        clientRegistrationDefaultApplicationType: "infer",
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

        // Company picker: after sign-in, a user who belongs to more than one
        // company is sent to /select-company to choose which company this
        // connection works in. The choice is stored as the session's active
        // organization and bound to the token as `org_id` (via
        // consentReferenceId → referenceId → customAccessTokenClaims). A user
        // with one company skips the picker entirely.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, scopes, isContinuation }) => {
            if (!user || !session) return false;
            const companies = await userCompanies(env.AUTH_DB, user.id);
            if (companies.length <= 1) return false;
            if (isContinuation) {
              // The user came back from the picker through /oauth2/continue.
              // Only skip the picker if the active organization is still one of
              // their memberships; otherwise show the picker again.
              const active = (session as TenantSession).activeOrganizationId;
              if (typeof active === "string" && companies.some((c) => c.orgId === active)) {
                return false;
              }
              return true;
            }
            // Not a continuation: always let a multi-company user pick at
            // connect time, so a stale active organization can't silently bind
            // the token to the wrong company.
            return true;
          },
          consentReferenceId: async ({ user, session, scopes }) => {
            if (!user || !session) return undefined;
            const active = (session as TenantSession).activeOrganizationId;
            if (typeof active !== "string" || active.length === 0) return undefined;
            // Re-check membership in D1 before binding the token to it.
            const row = await env.AUTH_DB.prepare(
              "SELECT 1 FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
            )
              .bind(active, user.id)
              .first<{ one: number }>();
            return row ? active : undefined;
          },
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

      // Per-company single sign-on. Links one company's OIDC identity provider
      // to its organization, so staff who sign in through it land in that
      // company with the member role. `organizationProvisioning.defaultRole`
      // auto-provisions new SSO sign-ins as `member`; an existing member who
      // signs in through the linked provider just gets a session for that
      // company. Registration itself happens through the signed-in admin page
      // `/company-sso`, which calls `auth.api.registerSSOProvider` with the
      // company's org id. `SSO_TRUSTED_ORIGINS` (above) allowlists IdP origins
      // for discovery and endpoint validation.
      sso({ organizationProvisioning: { defaultRole: "member" } }),
    ],

    // First sign-in creates the user's personal company, so no tool ever has
    // to cope with a user who belongs to no company.
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            try {
              // Staff who sign in through their company's own identity
              // provider already have a company: the provider is bound to it
              // and the sso plugin adds them as a member, so a personal
              // company would only be an empty extra one.
              if (await hasSsoProviderForEmail(env.AUTH_DB, user.email)) return;
              await ensurePersonalOrg(env.AUTH_DB, user.id, user.name || user.email);
            } catch (error) {
              // Never block sign-up on this. The next sign-in retries, and the
              // tenant module in step 8 refuses tool calls for a user with no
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

/**
 * Better Auth's organization data access, writing through the same D1 adapter
 * its own endpoints use.
 *
 * The plugin's HTTP endpoints expect a signed-in browser session's cookie
 * headers; MCP tools only have the connection's OAuth token. So the company
 * tools and the invitation page call the adapter directly, after checking who
 * is acting and what role they hold. `{}` uses the plugin's default options
 * (no teams, 48-hour invitations), matching `buildAuth`'s configuration.
 */
export async function organizationAdapter(auth: Auth) {
  // `auth.$context` is typed as the plugin-aware context, while `getOrgAdapter`
  // asks for the base AuthContext; at run time it is the same object. The cast
  // is only for that generic mismatch.
  const context = (await auth.$context) as unknown as Parameters<typeof getOrgAdapter>[0];
  return getOrgAdapter(context, {});
}

export type OrganizationAdapter = Awaited<ReturnType<typeof organizationAdapter>>;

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

/** Every company the user belongs to, with their role in each. */
async function userCompanies(db: D1Database, userId: string) {
  const { results } = await db
    .prepare(
      `SELECT o.id AS orgId, m.role AS role
         FROM member m
         JOIN organization o ON o.id = m.organizationId
        WHERE m.userId = ?
         ORDER BY o.name COLLATE NOCASE, o.id`,
    )
    .bind(userId)
    .all<{ orgId: string; role: string }>();
  return results ?? [];
}

/**
 * Better Auth's session shape as seen by postLogin hooks. The plugin types it
 * as `Session & Record<string, unknown>`, so `activeOrganizationId` (set by
 * `setActiveOrganization`) is only reachable through the record index.
 */
type TenantSession = Session & Record<string, unknown>;

/**
 * True when a company has linked an SSO provider for this email domain.
 *
 * Such a user signs in through their company's identity provider, which is
 * bound to the company and adds them as a member, so they do not need a
 * personal company.
 */
async function hasSsoProviderForEmail(db: D1Database, email: string): Promise<boolean> {
  const domain = email.split("@")[1]?.trim().toLowerCase();
  if (!domain) return false;
  // `domain` may hold several comma-separated domains, so compare in code.
  const { results } = await db
    .prepare("SELECT domain FROM ssoProvider")
    .all<{ domain: string }>();
  return (results ?? []).some((row) =>
    String(row.domain ?? "")
      .split(",")
      .some((candidate) => candidate.trim().toLowerCase() === domain),
  );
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
