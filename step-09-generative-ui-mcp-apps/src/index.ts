import { McpServer } from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, type Auth } from "./auth";
import { registerCompanyTools } from "./company";
import { renderConsentPage } from "./consent";
import { handleAcceptInvitation } from "./invitation";
import { renderLoginPage } from "./login";
import {
  handleEmailAuthWithAccountHint,
  parseAccountHints,
} from "./login-accounts";
import { handleCompanySso, handleSsoSignin } from "./company-sso";
import { handlePicker } from "./picker";
import { registerRetrievalTools } from "./retrieval";
import { registerSalesTools } from "./sales";
import { resolveTenant, type TenantContext } from "./tenant";
import { DATABASE_BINDINGS } from "./tenant-router";
import { registerWidgetResources } from "./widgets";

// A tool error the model can read and act on, rather than a crash.
function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true as const,
  };
}

// The request path always resolves an identity before a tool can run, so this
// is a defensive answer rather than an expected one.
function noIdentity() {
  return errorResult(
    "This request has no verified identity, so the server cannot tell who is calling or which company they belong to. Reconnect and sign in again.",
  );
}

/**
 * The identity of the caller, already verified and resolved for this request.
 *
 * `authInfo` is the SDK's per-request channel from the HTTP layer to the server
 * factory. We carry the tenant context on it so every tool built by
 * `createServerWithAuth` sees the same user, company and role.
 */
export type McpIdentity = AuthInfo & { tenant?: TenantContext };

function createServerWithAuth(ctx: { authInfo?: AuthInfo }) {
  const identity = ctx.authInfo as McpIdentity | undefined;
  const tenant = identity?.tenant;

  const server = new McpServer(
    {
      name: "learn-mcp-step-09",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom's sales data lives in a normalized Postgres database, scoped to the signed-in user's company. Tools render interactive widgets in the chat: list_orders shows an OrdersTable for browsing or searching orders, get_sales_summary shows a SalesChart for charts, trends and comparisons by month, product or customer, and open_order_form or create_order shows an OrderForm. Use describe_schema to explain the tables, keys and how many rows the company has; answer_business_question to answer one of ten named questions (revenue, top products and customers, cities, repeat customers, unsold products, price checks); list_orders to filter and page through orders; get_sales_summary for charted totals by month, product or customer; open_order_form when the user wants a blank order form to fill in; create_order to add an order and its lines after the user confirms them; and compare_designs to show what the old flat spreadsheet gets wrong next to the normalized tables. The server runs fixed parameterized queries and never accepts SQL or a company id. For policy questions that the tables cannot answer (discounts, returns, credit terms), use search_sales_policy: it searches the company's own policy documents by meaning, returns up to three passages with the document id and line to cite, and abstains when nothing is close enough, in which case say plainly that the company's policies do not cover the question instead of answering from memory. Use find_products to find products from the company's catalog by what the user needs, citing the product id and name from the results. An admin can use add_policy_document to add or replace a company policy document. Use whoami to see which user, company, role and tier this connection belongs to, and list_company_members (admins only) to see the people in that company. For company administration, use list_my_companies to see the companies the user belongs to (to work in another one they disconnect and reconnect this app, choosing that company; no tool can switch it), get_company_settings to read the company's currency, fiscal year start and sales threshold, and the admin-only tools update_company_settings, invite_member (returns a link to share; the server sends no email) and remove_member. A member's call to an admin-only tool is refused with a forbidden error.",
    },
  );

  // Static React widgets served as ui:// resources. Tools link to these
  // resources with _meta.ui.resourceUri; the resources themselves contain no
  // company data.
  registerWidgetResources(server);

  // A small read-only tool that shows what the server knows about the caller.
  // It exists so a signed-in user (and we, while testing a deployment) can see
  // which company this connection is scoped to and what role the server
  // resolved, without reading any sales data. Neither value comes from the model.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show the signed-in user's id, the company this connection is scoped to, the user's current role in that company, and the company's isolation tier and database binding. Use when the user asks who they are signed in as or which company they are working in. Reads no sales data and changes nothing.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        userId: z.string().describe("The signed-in user's id."),
        orgId: z.string().describe("The company this connection is scoped to."),
        role: z.enum(["admin", "member"]).describe("The user's current role in that company."),
        tier: z
          .enum(["shared", "dedicated"])
          .describe("The company's isolation tier: shared tables or a dedicated database."),
        databaseBinding: z
          .enum(DATABASE_BINDINGS)
          .describe(
            "The Hyperdrive binding the tenant router uses for this company: HYPERDRIVE (shared database) or HYPERDRIVE_ENTERPRISE (its own database).",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!tenant) return noIdentity();

      return {
        _meta: { cacheScope: "private" },
        content: [
          {
            type: "text",
            text: `Signed in as ${tenant.userId} in company ${tenant.orgId} with role ${tenant.role} on the ${tenant.tier} tier (database binding ${tenant.databaseBinding}).`,
          },
        ],
        structuredContent: tenant,
      };
    },
  );

  // Admin-only. The role check runs in the handler on every call: hiding a tool
  // from a member's tool list is not a permission, because a client can call a
  // tool by name. The company comes from the verified token, never an argument,
  // so an admin can only ever see their own company's people.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the signed-in user's company with their role. Admins only: a member's call returns a forbidden error. Use when an admin asks who is in the company or who has which role. Returns userId, name, email and role.",
      inputSchema: z
        .object({
          limit: z
            .number()
            .int()
            .min(1, "Use a limit of at least 1.")
            .max(100, "Use a limit of at most 100.")
            .default(50)
            .describe("Maximum members to return. Between 1 and 100."),
        })
        .strict(),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.enum(["admin", "member"]),
          }),
        ),
        total: z.number().int().describe("Total members in the company before applying limit."),
        truncated: z.boolean().describe("True when more members exist than were returned."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      if (!tenant) return noIdentity();

      if (tenant.role !== "admin") {
        return errorResult(
          'Forbidden (403): only an admin of this company may list its members. Your role is "member". Ask a company admin to do this, or to make you an admin.',
        );
      }

      try {
        const totalRow = await env.AUTH_DB.prepare(
          "SELECT COUNT(*) AS total FROM member WHERE organizationId = ?",
        )
          .bind(tenant.orgId)
          .first<{ total: number }>();

        const rows = await env.AUTH_DB.prepare(
          `SELECT m.userId AS userId, m.role AS role, u.name AS name, u.email AS email
             FROM member m
             JOIN user u ON u.id = m.userId
            WHERE m.organizationId = ?
            ORDER BY u.name COLLATE NOCASE, m.userId
            LIMIT ?`,
        )
          .bind(tenant.orgId, limit)
          .all<{ userId: string; role: string; name: string; email: string }>();

        const members = (rows.results ?? []).map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          // Same collapse as the tenant module: anything unexpected is a member.
          role: row.role === "admin" ? ("admin" as const) : ("member" as const),
        }));

        const total = totalRow?.total ?? members.length;
        const truncated = total > members.length;

        const listText =
          members.length === 0
            ? "This company has no members."
            : members.map((member) => `- ${member.name} (${member.email}) — ${member.role}`).join("\n");

        return {
          // The member list depends on the caller's company, so it must never
          // be served to another caller from a shared cache.
          _meta: { cacheScope: "private" },
          content: [
            {
              type: "text",
              text: truncated
                ? `${listText}\n\nShowing ${members.length} of ${total} members.`
                : listText,
            },
          ],
          structuredContent: { members, total, truncated },
        };
      } catch (error) {
        console.error("members: D1 query failed", error);
        return errorResult(
          "Could not list the company's members right now. Tell the user the lookup failed and try again once.",
        );
      }
    },
  );

  // The read-only sales tools: describe_schema, answer_business_question and
  // compare_designs. Each one runs a fixed query with the company from the
  // verified token, so the model never supplies SQL or a company id.
  registerSalesTools(server, { env, tenant });

  // Policy and catalog search by meaning: embeddings from Workers AI, passages
  // under forced row-level security, citations and a threshold that abstains.
  registerRetrievalTools(server, { env, tenant });

  // Company administration: the caller's companies, company settings (cached
  // in KV under the tenant's key) and admin-only invitations and removals.
  registerCompanyTools(server, { env, tenant });

  return server;
}

const mcpHandler = createMcpHandler(createServerWithAuth);

// ============================================================================
// Authentication
// ============================================================================

/**
 * Protects `/mcp` and hands the verified token claims to the MCP handler.
 *
 * `requireMcpAuth` must be given the auth *instance*: it reads that instance's
 * context for the issuer and the local JWKS. So the wrapper is built inside the
 * request, where `env` exists — a Worker's D1 binding and secrets are
 * request-time values, never module-level ones.
 */
function protectMcp(env: Env, baseURL: string, auth: Auth) {
  return requireMcpAuth(
    auth,
    // Runs only after the token's signature, issuer, audience, expiry and
    // scopes have been verified.
    async (request: Request, claims: JWTPayload) => {
      // A valid token is not enough: the person must still belong to the
      // company the token was issued for. This lookup happens per request, so
      // a removal or demotion applies to the very next call, and a token can
      // never be used to reach another company.
      const resolved = await resolveTenant(env, claims);
      if (!resolved.ok) {
        return tenantError(resolved.status, resolved.message);
      }

      const identity: McpIdentity = {
        token: request.headers.get("authorization")?.slice(7) ?? "",
        clientId: (claims.azp as string) ?? "",
        scopes: readScopes(claims),
        expiresAt: claims.exp ? claims.exp * 1000 : undefined,
        resource: new URL(`${baseURL}/mcp`),
        tenant: resolved.tenant,
      };

      return mcpHandler.fetch(request, { authInfo: identity });
    },
    { resource: `${baseURL}/mcp`, requiredScopes: ["mcp:tools"] },
  );
}

/**
 * A JSON-RPC error for a caller whose token is valid but who may not act for
 * that company. It is not a `WWW-Authenticate` challenge: signing in again as
 * the same person would not help.
 */
function tenantError(status: 401 | 403 | 500, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function addMcpCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Session-Id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mcpPreflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Accept, Authorization, Content-Type, Last-Event-ID, MCP-Method, MCP-Name, MCP-Protocol-Version, MCP-Session-Id",
      "Access-Control-Max-Age": "86400",
    },
  });
}

// OAuth access tokens carry `scope`; some providers also emit `scopes`.
function readScopes(claims: JWTPayload): string[] {
  const raw = claims.scope ?? claims.scopes;
  return typeof raw === "string" ? raw.split(" ").filter(Boolean) : [];
}

async function handleLogin(
  request: Request,
  auth: Auth,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }

  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") === "signup" ? "signup" : "signin";
  const accounts = parseAccountHints(request.headers.get("cookie"));

  // The whole query string is the signed OAuth request (client_id,
  // redirect_uri, scope, code_challenge, sig, ...), not a single parameter.
  // `mode` and `account` are ours, so remove them before handing the rest back
  // as a hidden field: the signature covers these parameters and an extra one
  // would break verification.
  const oauthParams = new URLSearchParams(url.searchParams);
  oauthParams.delete("mode");
  const accountParam = url.searchParams.get("account");
  oauthParams.delete("account");
  const selectedAccount =
    mode === "signin" && accountParam && /^\d+$/.test(accountParam)
      ? accounts[Number(accountParam)]
      : undefined;

  return new Response(
    renderLoginPage({
      oauthQuery: oauthParams.toString(),
      mode,
      accounts,
      prefillEmail:
        mode === "signin"
          ? (selectedAccount?.email ?? accounts[0]?.email ?? "")
          : "",
    }),
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

async function handleConsent(
  request: Request,
  auth: Auth,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    // Same as the login page: the URL's query string is the signed
    // authorization request. Better Auth verifies it when the decision is
    // submitted, so the values here are only for display.
    const clientId = url.searchParams.get("client_id") ?? "";
    const scopes = (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean);

    return new Response(
      renderConsentPage({
        oauthQuery: url.searchParams.toString(),
        clientName: displayNameFor(clientId),
        clientId,
        scopes,
      }),
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  // The HTML form posts urlencoded data, but Better Auth's consent endpoint
  // takes JSON. Translate rather than asking the page to run JavaScript.
  const form = await request.formData();
  const body = JSON.stringify({
    accept: form.get("consent") === "allow",
    oauth_query: String(form.get("oauth_query") ?? ""),
  });

  const headers = new Headers(request.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("Content-Length");

  const response = await auth.handler(
    new Request(new URL("/api/auth/oauth2/consent", request.url), {
      method: "POST",
      headers,
      body,
    }),
  );

  if (!response.ok) {
    // A bad or expired signature lands here. Pass Better Auth's explanation
    // through instead of showing a false success.
    return response;
  }

  // The consent endpoint answers with { redirect: true, url } rather than a
  // real redirect, so turn it into one for the browser.
  const result = (await response.json()) as { url?: string };
  if (!result.url) {
    return new Response("Consent was recorded but no next step was returned.", { status: 500 });
  }

  return new Response(null, { status: 302, headers: { Location: result.url } });
}

// A readable label for the client: its hostname when the client id is a CIMD
// URL, otherwise the registered id.
function displayNameFor(clientId: string): string {
  if (!clientId) return "An application";
  try {
    return new URL(clientId).hostname;
  } catch {
    return clientId;
  }
}

// ============================================================================
// Main fetch handler
// ============================================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    const auth = await getAuth(env);
    const baseURL = (env.BETTER_AUTH_URL ?? url.origin).replace(/\/$/, "");

    // 1. Per-company single sign-on pages and the SSO sign-in entry. These are
    // our own pages, checked before the /api/auth/* catch-all so they keep
    // their short URLs; the actual SSO work happens inside `auth.handler`.
    if (path === "/company-sso") {
      return handleCompanySso(request, { auth, env });
    }
    if (path === "/select-company") {
      return handlePicker(request, { auth, env });
    }
    if (path === "/sso-signin" && request.method === "POST") {
      return handleSsoSignin(request, { auth });
    }

    // 2. Better Auth API routes (/api/auth/*), which also serve the OAuth
    // token, authorize and JWKS endpoints. POST /api/auth/sign-in/sso (SSO
    // sign-in, served by the sso plugin) lands here.
    if (path.startsWith("/api/auth/")) {
      // Remember the email of a successful email sign-in/sign-up so the login
      // page can show it under "Saved accounts" next time.
      if (
        request.method === "POST" &&
        (path === "/api/auth/sign-in/email" ||
          path === "/api/auth/sign-up/email")
      ) {
        return handleEmailAuthWithAccountHint(request, auth, env.AUTH_DB);
      }
      return auth.handler(request);
    }

    // 3. Sign-in and consent pages the mcp() plugin redirects to, and the
    // invitation acceptance page the company tools link to.
    if (path === "/login") return handleLogin(request, auth);
    if (path === "/consent") return handleConsent(request, auth);
    if (path === "/accept-invitation") {
      return handleAcceptInvitation(request, { auth });
    }

    // 4. Discovery metadata. Clients fetch these before they have a token, so
    // they must stay public: RFC 8414 (authorization server), RFC 9728
    // protected resource and OIDC configuration.
    if (path.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // 5. The MCP endpoint itself. No token means a 401 carrying the RFC 9728
    // `WWW-Authenticate` challenge, which is how Claude and ChatGPT discover
    // where to sign in.
    if (path === "/mcp") {
      if (request.method === "OPTIONS") return mcpPreflightResponse();
      return addMcpCorsHeaders(await protectMcp(env, baseURL, auth)(request));
    }

    // 5. Health check.
    if (path === "/" || path === "/health") {
      return new Response(JSON.stringify({ status: "ok", service: "learn-mcp-step-09" }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * Test seam: run the MCP handler with an identity that has already been
 * verified.
 *
 * The Worker path (`protectMcp`) verifies the access token first. Tests that
 * focus on tool behaviour skip that step and pass the identity in directly;
 * tests that cover the auth layer call the Worker itself and get a 401.
 */
export function fetchMcpAs(request: Request, identity: McpIdentity): Promise<Response> {
  return mcpHandler.fetch(request, { authInfo: identity });
}
