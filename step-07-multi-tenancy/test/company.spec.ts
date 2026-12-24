import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { getAuth, type Auth, type AuthEnv } from "../src/auth";
import { forTenant } from "../src/db";
import { fetchMcpAs, type McpIdentity } from "../src/index";
import {
  resolveTenant,
  type TenantContext,
  type TenantResolveEnv,
} from "../src/tenant";

// These tests talk to the real auth D1 database and the real Neon databases
// (shared and enterprise) configured by `.dev.vars` / `.env`, not mocks. Each
// test uses its own deterministic company ids so tests and re-runs do not
// depend on each other's data.

const MCP_URL = "http://localhost/mcp";
const ORIGIN = "http://localhost:8787";
const PROTOCOL_VERSION = "2026-07-28";

const testEnv = env as unknown as AuthEnv &
  TenantResolveEnv & {
    SETTINGS_KV: KVNamespace;
    TENANT_TEST_OWNER_URL?: string;
  };
const db = testEnv.AUTH_DB;
const sharedOwnerUrl = testEnv.TENANT_TEST_OWNER_URL || undefined;

// Companies and users seeded once for the whole file.
const ORG_SHARED = "org_company_shared";
const USER_SHARED_ADMIN = "user_company_shared_admin";
const USER_SHARED_MEMBER = "user_company_shared_member";

const ORG_SECOND = "org_company_second";

const ORG_DEDICATED = "org_company_dedicated";
const USER_DEDICATED_ADMIN = "user_company_dedicated_admin";
const USER_DEDICATED_MEMBER = "user_company_dedicated_member";

const ORG_SETTINGS_DEFAULT = "org_company_settings_default";
const USER_SETTINGS_DEFAULT_ADMIN = "user_company_settings_default_admin";

const ORG_SETTINGS_WRITE = "org_company_settings_write";
const USER_SETTINGS_WRITE_ADMIN = "user_company_settings_write_admin";
const USER_SETTINGS_WRITE_MEMBER = "user_company_settings_write_member";

const ORG_SETTINGS_DEDICATED = "org_company_settings_dedicated";
const USER_SETTINGS_DEDICATED_ADMIN = "user_company_settings_dedicated_admin";
const USER_SETTINGS_DEDICATED_MEMBER = "user_company_settings_dedicated_member";

const ORG_INVITE = "org_company_invite";
const USER_INVITE_ADMIN = "user_company_invite_admin";
const USER_INVITE_MEMBER = "user_company_invite_member";
const EMAIL_INVITE_MEMBER = "company-invite-member@example.test";

const ORG_INVITE_CAP = "org_company_invite_cap";
const USER_INVITE_CAP_ADMIN = "user_company_invite_cap_admin";

const ORG_REMOVE = "org_company_remove";
const USER_REMOVE_ADMIN = "user_company_remove_admin";
const USER_REMOVE_MEMBER = "user_company_remove_member";
const EMAIL_REMOVE_MEMBER = "company-remove-member@example.test";

const ORG_LAST_ADMIN = "org_company_last_admin";
const USER_LAST_ADMIN = "user_company_last_admin";

const ORG_TWO_ADMINS = "org_company_two_admins";
const USER_TWO_ADMINS_FIRST = "user_company_two_admins_first";
const USER_TWO_ADMINS_SECOND = "user_company_two_admins_second";
const EMAIL_TWO_ADMINS_SECOND = "company-two-admins-second@example.test";

const NOW = Date.now();

const SETTINGS_ORGS = [
  ORG_SHARED,
  ORG_DEDICATED,
  ORG_SETTINGS_DEFAULT,
  ORG_SETTINGS_WRITE,
  ORG_SETTINGS_DEDICATED,
];

let auth: Auth;

async function insertOrganization(orgId: string, name = `Company ${orgId}`) {
  await db
    .prepare(
      `INSERT INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(orgId, name, `slug-${orgId.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`, NOW)
    .run();
}

async function insertUser(
  userId: string,
  email = `${userId}@example.test`,
  emailVerified = 1,
  name = `Test ${userId}`,
) {
  await db
    .prepare(
      `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(userId, name, email, emailVerified, NOW, NOW)
    .run();
}

async function addMember(orgId: string, userId: string, role: "admin" | "member") {
  await db
    .prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(`member-${orgId}-${userId}`, orgId, userId, role, NOW)
    .run();
}

// `public.tenants` lives in the shared Neon database and the connector role
// may only SELECT its own row, so dedicated routes are written as the owner.
const routedOrgs: string[] = [];

async function setTenantRoute(
  orgId: string,
  tier: "shared" | "dedicated",
  databaseBinding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE",
) {
  if (!sharedOwnerUrl) {
    throw new Error(
      "DATABASE_URL is not set. Run `npm test` (it loads .dev.vars) so the suite can set up tenant routes.",
    );
  }
  routedOrgs.push(orgId);
  const client = new Client({
    connectionString: sharedOwnerUrl,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE
         SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
      [orgId, tier, databaseBinding],
    );
  } finally {
    await client.end();
  }
}

async function cleanupTenantRoutes() {
  if (routedOrgs.length === 0 || !sharedOwnerUrl) return;
  const client = new Client({
    connectionString: sharedOwnerUrl,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("DELETE FROM public.tenants WHERE org_id = ANY($1::text[])", [
      routedOrgs,
    ]);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  auth = await getAuth(testEnv);
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();

  await insertOrganization(ORG_SHARED);
  await insertOrganization(ORG_SECOND);
  await insertOrganization(ORG_DEDICATED);
  await insertOrganization(ORG_SETTINGS_DEFAULT);
  await insertOrganization(ORG_SETTINGS_WRITE);
  await insertOrganization(ORG_SETTINGS_DEDICATED);
  await insertOrganization(ORG_INVITE);
  await insertOrganization(ORG_INVITE_CAP);
  await insertOrganization(ORG_REMOVE);
  await insertOrganization(ORG_LAST_ADMIN);
  await insertOrganization(ORG_TWO_ADMINS);

  await insertUser(USER_SHARED_ADMIN, "shared-admin@example.test");
  await insertUser(USER_SHARED_MEMBER, "shared-member@example.test", 1, "Shared Member");
  await addMember(ORG_SHARED, USER_SHARED_ADMIN, "admin");
  await addMember(ORG_SHARED, USER_SHARED_MEMBER, "member");
  // The same person also belongs to a second company, as a member.
  await addMember(ORG_SECOND, USER_SHARED_ADMIN, "member");

  await insertUser(USER_DEDICATED_ADMIN, "dedicated-admin@example.test");
  await insertUser(USER_DEDICATED_MEMBER, "dedicated-member@example.test");
  await addMember(ORG_DEDICATED, USER_DEDICATED_ADMIN, "admin");
  await addMember(ORG_DEDICATED, USER_DEDICATED_MEMBER, "member");
  await setTenantRoute(ORG_DEDICATED, "dedicated", "HYPERDRIVE_ENTERPRISE");

  await insertUser(USER_SETTINGS_DEFAULT_ADMIN, "settings-default-admin@example.test");
  await addMember(ORG_SETTINGS_DEFAULT, USER_SETTINGS_DEFAULT_ADMIN, "admin");

  await insertUser(USER_SETTINGS_WRITE_ADMIN, "settings-write-admin@example.test");
  await insertUser(USER_SETTINGS_WRITE_MEMBER, "settings-write-member@example.test");
  await addMember(ORG_SETTINGS_WRITE, USER_SETTINGS_WRITE_ADMIN, "admin");
  await addMember(ORG_SETTINGS_WRITE, USER_SETTINGS_WRITE_MEMBER, "member");

  await insertUser(
    USER_SETTINGS_DEDICATED_ADMIN,
    "settings-dedicated-admin@example.test",
  );
  await insertUser(
    USER_SETTINGS_DEDICATED_MEMBER,
    "settings-dedicated-member@example.test",
  );
  await addMember(ORG_SETTINGS_DEDICATED, USER_SETTINGS_DEDICATED_ADMIN, "admin");
  await addMember(ORG_SETTINGS_DEDICATED, USER_SETTINGS_DEDICATED_MEMBER, "member");
  await setTenantRoute(ORG_SETTINGS_DEDICATED, "dedicated", "HYPERDRIVE_ENTERPRISE");

  await insertUser(USER_INVITE_ADMIN, "invite-admin@example.test");
  await insertUser(USER_INVITE_MEMBER, EMAIL_INVITE_MEMBER);
  await addMember(ORG_INVITE, USER_INVITE_ADMIN, "admin");
  await addMember(ORG_INVITE, USER_INVITE_MEMBER, "member");

  await insertUser(USER_INVITE_CAP_ADMIN, "invite-cap-admin@example.test");
  await addMember(ORG_INVITE_CAP, USER_INVITE_CAP_ADMIN, "admin");

  await insertUser(USER_REMOVE_ADMIN, "remove-admin@example.test");
  await insertUser(USER_REMOVE_MEMBER, EMAIL_REMOVE_MEMBER, 1, "Remove Me");
  await addMember(ORG_REMOVE, USER_REMOVE_ADMIN, "admin");
  await addMember(ORG_REMOVE, USER_REMOVE_MEMBER, "member");

  await insertUser(USER_LAST_ADMIN, "last-admin@example.test");
  await addMember(ORG_LAST_ADMIN, USER_LAST_ADMIN, "admin");

  await insertUser(USER_TWO_ADMINS_FIRST, "two-admins-first@example.test");
  await insertUser(
    USER_TWO_ADMINS_SECOND,
    EMAIL_TWO_ADMINS_SECOND,
    1,
    "Second Admin",
  );
  await addMember(ORG_TWO_ADMINS, USER_TWO_ADMINS_FIRST, "admin");
  await addMember(ORG_TWO_ADMINS, USER_TWO_ADMINS_SECOND, "admin");
});

afterAll(async () => {
  await cleanupTenantRoutes();
});

beforeEach(async () => {
  // The settings cache lives in KV across calls; start every test with no
  // cached settings for the test companies.
  await Promise.all(
    SETTINGS_ORGS.map((orgId) => testEnv.SETTINGS_KV.delete(`org:${orgId}:settings`)),
  );
});

// ---------------------------------------------------------------------------
// MCP helpers
// ---------------------------------------------------------------------------

async function tenantFor(userId: string, orgId: string): Promise<TenantContext> {
  const resolved = await resolveTenant(testEnv, { sub: userId, org_id: orgId });
  if (!resolved.ok) {
    throw new Error(`Could not resolve tenant ${orgId} for ${userId}: ${resolved.message}`);
  }
  return resolved.tenant;
}

function identityFor(tenant: TenantContext): McpIdentity {
  return {
    token: "test-access-token",
    clientId: "vitest",
    scopes: ["mcp:tools"],
    tenant,
  };
}

type ToolResult = {
  _meta?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type JsonRpcResponse<T = unknown> = {
  id?: number;
  result?: T;
  error?: { code: number; message: string };
};

function callToolRaw(
  name: string,
  args: Record<string, unknown>,
  identity: McpIdentity,
) {
  return fetchMcpAs(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    identity,
  );
}

async function readJsonRpc<T>(response: Response): Promise<JsonRpcResponse<T>> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const dataLines = text.split(/\r?\n/).filter((line) => line.startsWith("data:"));
    const lastData = dataLines.at(-1);
    if (!lastData) throw new Error("No SSE data event in response");
    return JSON.parse(lastData.slice("data:".length).trim()) as JsonRpcResponse<T>;
  }
  return (await response.json()) as JsonRpcResponse<T>;
}

function textOf(result: ToolResult): string {
  return (result.content ?? []).map((block) => block.text ?? "").join("\n");
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  tenant: TenantContext,
): Promise<ToolResult> {
  const response = await callToolRaw(name, args, identityFor(tenant));
  const body = await readJsonRpc<ToolResult>(response);
  if (body.error) {
    throw new Error(`tools/call ${name} returned an error: ${body.error.message}`);
  }
  if (!body.result) throw new Error(`tools/call ${name} returned no result`);
  return body.result;
}

/** Expects a tool call to be refused, and returns its error text. */
async function expectToolError(
  name: string,
  args: Record<string, unknown>,
  tenant: TenantContext,
): Promise<string> {
  const response = await callToolRaw(name, args, identityFor(tenant));
  const body = await readJsonRpc<ToolResult>(response);
  if (body.error) return body.error.message;
  const result = body.result;
  expect(result?.isError, `${name} should have failed`).toBe(true);
  return textOf(result ?? {});
}

// ---------------------------------------------------------------------------
// Invitation page helpers
// ---------------------------------------------------------------------------

async function getPage(path: string, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  return exports.default.fetch(`http://localhost${path}`, {
    method: "GET",
    headers,
    redirect: "manual",
  });
}

async function postForm(
  path: string,
  fields: Record<string, string>,
  cookie?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: ORIGIN,
  };
  if (cookie) headers.Cookie = cookie;
  return exports.default.fetch(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

async function createAccount(
  email: string,
  name: string,
  verified: boolean,
): Promise<{ userId: string; password: string }> {
  const password = "correct-horse-battery";
  const result = await auth.api.signUpEmail({ body: { name, email, password } });
  const userId = result.user.id;
  if (verified) {
    await db.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(userId).run();
  }
  return { userId, password };
}

async function signInThroughAcceptPage(
  invitationId: string,
  email: string,
  password: string,
): Promise<Response> {
  return postForm(`/accept-invitation?id=${encodeURIComponent(invitationId)}`, {
    intent: "signin",
    invitationId,
    email,
    password,
  });
}

async function acceptThroughPage(
  invitationId: string,
  cookie: string,
): Promise<Response> {
  return postForm(
    `/accept-invitation?id=${encodeURIComponent(invitationId)}`,
    { intent: "accept", invitationId },
    cookie,
  );
}

async function invitationIdFor(email: string, orgId = ORG_INVITE): Promise<string> {
  const row = await db
    .prepare(
      "SELECT id FROM invitation WHERE email = ? AND organizationId = ? ORDER BY createdAt DESC LIMIT 1",
    )
    .bind(email, orgId)
    .first<{ id: string }>();
  if (!row) throw new Error(`No invitation for ${email} in ${orgId}`);
  return row.id;
}

// ---------------------------------------------------------------------------
// list_my_companies and admin-only refusals
// ---------------------------------------------------------------------------

describe("list_my_companies", () => {
  it("lists only the caller's companies with their roles and explains how to switch", async () => {
    const tenant = await tenantFor(USER_SHARED_ADMIN, ORG_SHARED);
    const result = await runTool("list_my_companies", {}, tenant);

    expect(result.isError).toBeFalsy();
    expect(result._meta?.cacheScope).toBe("private");

    const data = result.structuredContent as {
      currentOrgId: string;
      companies: Array<{ orgId: string; name: string; slug: string; role: string }>;
    };
    expect(data.currentOrgId).toBe(ORG_SHARED);
    expect(data.companies.map((company) => company.orgId)).toEqual(
      expect.arrayContaining([ORG_SHARED, ORG_SECOND]),
    );
    expect(data.companies.map((company) => company.orgId)).not.toContain(ORG_DEDICATED);
    expect(data.companies.find((company) => company.orgId === ORG_SHARED)?.role).toBe(
      "admin",
    );
    expect(data.companies.find((company) => company.orgId === ORG_SECOND)?.role).toBe(
      "member",
    );
    expect(textOf(result)).toMatch(/disconnect and reconnect/i);
  });

  it("shows a member only the companies they belong to", async () => {
    const tenant = await tenantFor(USER_SHARED_MEMBER, ORG_SHARED);
    const result = await runTool("list_my_companies", {}, tenant);
    const data = result.structuredContent as {
      companies: Array<{ orgId: string }>;
    };
    expect(data.companies.map((company) => company.orgId)).toEqual([ORG_SHARED]);
  });
});

describe("admin-only company tools", () => {
  it("refuses update_company_settings, invite_member and remove_member for a member", async () => {
    const tenant = await tenantFor(USER_SHARED_MEMBER, ORG_SHARED);

    const updateText = await expectToolError(
      "update_company_settings",
      { currency: "EUR" },
      tenant,
    );
    expect(updateText).toMatch(/Forbidden \(403\)/);

    const inviteText = await expectToolError(
      "invite_member",
      { email: "new-person@example.test" },
      tenant,
    );
    expect(inviteText).toMatch(/Forbidden \(403\)/);
    const invitationCount = await db
      .prepare("SELECT COUNT(*) AS total FROM invitation WHERE email = ?")
      .bind("new-person@example.test")
      .first<{ total: number }>();
    expect(invitationCount?.total).toBe(0);

    const removeText = await expectToolError(
      "remove_member",
      { email: "shared-admin@example.test" },
      tenant,
    );
    expect(removeText).toMatch(/Forbidden \(403\)/);
    const adminRow = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_SHARED, USER_SHARED_ADMIN)
      .first<{ id: string }>();
    expect(adminRow).not.toBeNull();

    // Reading settings is still allowed for a member, and the refused update
    // left the defaults in place.
    const settings = await runTool("get_company_settings", {}, tenant);
    expect(settings.structuredContent).toEqual({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Company settings
// ---------------------------------------------------------------------------

describe("company settings", () => {
  it("returns defaults without writing a row and caches the read in KV under the tenant key", async () => {
    const tenant = await tenantFor(USER_SETTINGS_DEFAULT_ADMIN, ORG_SETTINGS_DEFAULT);
    const key = `org:${ORG_SETTINGS_DEFAULT}:settings`;

    const first = await runTool("get_company_settings", {}, tenant);
    expect(first.isError).toBeFalsy();
    expect(first._meta?.cacheScope).toBe("private");
    expect(first.structuredContent).toEqual({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
    });

    const cached = await testEnv.SETTINGS_KV.get(key, "json");
    expect(cached).toEqual({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
    });

    const rowCount = await forTenant({ env: testEnv, tenant }, async (client) => {
      const { rows } = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM public.company_settings WHERE org_id = $1",
        [tenant.orgId],
      );
      return Number(rows[0]?.count ?? "0");
    });
    expect(rowCount).toBe(0);

    // A valid cached value is served without asking Neon again.
    await testEnv.SETTINGS_KV.put(
      key,
      JSON.stringify({ currency: "EUR", fiscalYearStart: 4, salesThreshold: 9 }),
    );
    const fromCache = await runTool("get_company_settings", {}, tenant);
    expect(fromCache.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 9,
    });
  });

  it("lets an admin update (merging partial updates), clears the cache and persists to Neon for members to read", async () => {
    const admin = await tenantFor(USER_SETTINGS_WRITE_ADMIN, ORG_SETTINGS_WRITE);
    const member = await tenantFor(USER_SETTINGS_WRITE_MEMBER, ORG_SETTINGS_WRITE);
    const key = `org:${ORG_SETTINGS_WRITE}:settings`;

    // Simulate a stale cached read from another request.
    await testEnv.SETTINGS_KV.put(
      key,
      JSON.stringify({ currency: "JPY", fiscalYearStart: 7, salesThreshold: 123 }),
    );

    const updated = await runTool(
      "update_company_settings",
      { currency: "eur", fiscalYearStart: 4, salesThreshold: 2500.5 },
      admin,
    );
    expect(updated.isError).toBeFalsy();
    expect(updated.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 2500.5,
    });
    // The stale cache entry is gone, not left behind.
    expect(await testEnv.SETTINGS_KV.get(key)).toBeNull();

    // The member's read returns the saved values, not the stale cache.
    const readByMember = await runTool("get_company_settings", {}, member);
    expect(readByMember.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 2500.5,
    });
    expect(await testEnv.SETTINGS_KV.get(key, "json")).toEqual({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 2500.5,
    });

    // A partial update keeps the settings it did not mention.
    const partial = await runTool(
      "update_company_settings",
      { salesThreshold: 0 },
      admin,
    );
    expect(partial.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 0,
    });
    expect(await testEnv.SETTINGS_KV.get(key)).toBeNull();

    const afterPartial = await runTool("get_company_settings", {}, member);
    expect(afterPartial.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 0,
    });

    const row = await forTenant({ env: testEnv, tenant: admin }, async (client) => {
      const { rows } = await client.query<{
        org_id: string;
        currency: string;
        fiscal_year_start: number;
        sales_threshold: string;
        updated_by: string;
      }>(
        `SELECT org_id, currency, fiscal_year_start, sales_threshold::text AS sales_threshold, updated_by
           FROM public.company_settings
          WHERE org_id = $1`,
        [admin.orgId],
      );
      return rows[0] ?? null;
    });
    expect(row).toMatchObject({
      org_id: ORG_SETTINGS_WRITE,
      currency: "EUR",
      fiscal_year_start: 4,
      sales_threshold: "0.00",
      updated_by: USER_SETTINGS_WRITE_ADMIN,
    });

    // Another company still sees its own defaults, not this company's row.
    const other = await tenantFor(USER_SHARED_MEMBER, ORG_SHARED);
    const otherSettings = await runTool("get_company_settings", {}, other);
    expect(otherSettings.structuredContent).toEqual({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
    });
  });

  it("rejects an update with no settings and a malformed currency", async () => {
    const admin = await tenantFor(USER_SETTINGS_WRITE_ADMIN, ORG_SETTINGS_WRITE);

    const emptyText = await expectToolError("update_company_settings", {}, admin);
    expect(emptyText.length).toBeGreaterThan(0);

    const badCurrencyText = await expectToolError(
      "update_company_settings",
      { currency: "EURO" },
      admin,
    );
    expect(badCurrencyText.length).toBeGreaterThan(0);
  });

  it("saves a dedicated-tier company's settings in its own database, not the shared one", async () => {
    const admin = await tenantFor(
      USER_SETTINGS_DEDICATED_ADMIN,
      ORG_SETTINGS_DEDICATED,
    );
    const member = await tenantFor(
      USER_SETTINGS_DEDICATED_MEMBER,
      ORG_SETTINGS_DEDICATED,
    );
    expect(admin.tier).toBe("dedicated");
    expect(admin.databaseBinding).toBe("HYPERDRIVE_ENTERPRISE");

    const updated = await runTool(
      "update_company_settings",
      { currency: "GBP", fiscalYearStart: 10, salesThreshold: 500 },
      admin,
    );
    expect(updated.structuredContent).toEqual({
      currency: "GBP",
      fiscalYearStart: 10,
      salesThreshold: 500,
    });
    expect(
      await testEnv.SETTINGS_KV.get(`org:${ORG_SETTINGS_DEDICATED}:settings`),
    ).toBeNull();

    const memberRead = await runTool("get_company_settings", {}, member);
    expect(memberRead.structuredContent).toEqual({
      currency: "GBP",
      fiscalYearStart: 10,
      salesThreshold: 500,
    });

    // The tenant router opened stockroom_enterprise for this company's tools.
    const enterprise = await forTenant({ env: testEnv, tenant: admin }, async (client) => {
      const database = await client.query<{ name: string }>("SELECT current_database() AS name");
      const settings = await client.query<{ currency: string }>(
        "SELECT currency FROM public.company_settings WHERE org_id = $1",
        [admin.orgId],
      );
      return { database: database.rows[0]?.name, currency: settings.rows[0]?.currency };
    });
    expect(enterprise).toEqual({
      database: "stockroom_enterprise",
      currency: "GBP",
    });

    // The same tenant id has no settings row in the shared database.
    const shared = await forTenant(
      {
        env: testEnv,
        tenant: { ...admin, tier: "shared", databaseBinding: "HYPERDRIVE" },
      },
      async (client) => {
        const database = await client.query<{ name: string }>(
          "SELECT current_database() AS name",
        );
        const settings = await client.query<{ currency: string }>(
          "SELECT currency FROM public.company_settings WHERE org_id = $1",
          [admin.orgId],
        );
        return { database: database.rows[0]?.name, rows: settings.rows.length };
      },
    );
    expect(shared).toEqual({ database: "neondb", rows: 0 });
  });
});

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

describe("invite_member", () => {
  it("creates a pending invitation, returns an accept link and refuses duplicates and existing members", async () => {
    const admin = await tenantFor(USER_INVITE_ADMIN, ORG_INVITE);

    const invited = await runTool(
      "invite_member",
      { email: "Invitee@Example.Test" },
      admin,
    );
    expect(invited.isError).toBeFalsy();
    const data = invited.structuredContent as {
      invitation: {
        id: string;
        email: string;
        role: string;
        organizationId: string;
        status: string;
        createdAt: string;
        expiresAt: string;
        acceptUrl: string;
      };
      emailSent: boolean;
    };
    expect(data.emailSent).toBe(false);
    expect(data.invitation.email).toBe("invitee@example.test");
    expect(data.invitation.role).toBe("member");
    expect(data.invitation.organizationId).toBe(ORG_INVITE);
    expect(data.invitation.status).toBe("pending");
    expect(data.invitation.acceptUrl).toBe(
      `${ORIGIN}/accept-invitation?id=${encodeURIComponent(data.invitation.id)}`,
    );
    const expiresIn = Date.parse(data.invitation.expiresAt) - Date.now();
    expect(expiresIn).toBeGreaterThan(47 * 60 * 60 * 1000);
    expect(expiresIn).toBeLessThan(49 * 60 * 60 * 1000);
    expect(textOf(invited)).toMatch(/no email is sent/i);
    expect(textOf(invited)).toContain(data.invitation.acceptUrl);

    const stored = await db
      .prepare(
        "SELECT email, role, status, inviterId, organizationId FROM invitation WHERE id = ?",
      )
      .bind(data.invitation.id)
      .first<{
        email: string;
        role: string;
        status: string;
        inviterId: string;
        organizationId: string;
      }>();
    expect(stored).toEqual({
      email: "invitee@example.test",
      role: "member",
      status: "pending",
      inviterId: USER_INVITE_ADMIN,
      organizationId: ORG_INVITE,
    });

    // Inviting the same pending email again is refused.
    const duplicate = await expectToolError(
      "invite_member",
      { email: "invitee@example.test" },
      admin,
    );
    expect(duplicate).toMatch(/already has a pending invitation/i);
    const pendingCount = await db
      .prepare(
        "SELECT COUNT(*) AS total FROM invitation WHERE email = ? AND organizationId = ? AND status = 'pending'",
      )
      .bind("invitee@example.test", ORG_INVITE)
      .first<{ total: number }>();
    expect(pendingCount?.total).toBe(1);

    // Inviting someone who is already a member is refused.
    const existingMember = await expectToolError(
      "invite_member",
      { email: EMAIL_INVITE_MEMBER },
      admin,
    );
    expect(existingMember).toMatch(/already a member/i);

    // An admin can invite someone as an admin.
    const invitedAdmin = await runTool(
      "invite_member",
      { email: "admin-invite@example.test", role: "admin" },
      admin,
    );
    expect(
      (invitedAdmin.structuredContent as { invitation: { role: string } }).invitation.role,
    ).toBe("admin");

    // Malformed email and a forbidden extra field are refused.
    const badEmail = await expectToolError(
      "invite_member",
      { email: "not-an-email" },
      admin,
    );
    expect(badEmail.length).toBeGreaterThan(0);

    const extraField = await expectToolError(
      "invite_member",
      { email: "other-org-invite@example.test", organizationId: ORG_DEDICATED },
      admin,
    );
    expect(extraField.length).toBeGreaterThan(0);
    const otherOrgInvite = await db
      .prepare("SELECT id FROM invitation WHERE email = ?")
      .bind("other-org-invite@example.test")
      .first<{ id: string }>();
    expect(otherOrgInvite).toBeNull();
  });

  it("stops creating invitations once a company has 100 pending", async () => {
    const admin = await tenantFor(USER_INVITE_CAP_ADMIN, ORG_INVITE_CAP);
    const expiresAt = NOW + 172_800_000;

    for (let start = 0; start < 100; start += 25) {
      const statements = [];
      for (let index = start; index < start + 25; index += 1) {
        statements.push(
          db
            .prepare(
              `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              `cap-invite-${index}`,
              ORG_INVITE_CAP,
              `cap-${index}@example.test`,
              "member",
              "pending",
              expiresAt,
              NOW,
              USER_INVITE_CAP_ADMIN,
            ),
        );
      }
      await db.batch(statements);
    }

    const refused = await expectToolError(
      "invite_member",
      { email: "cap-invitee@example.test" },
      admin,
    );
    expect(refused).toMatch(/100 pending invitations/i);

    const created = await db
      .prepare("SELECT id FROM invitation WHERE email = ?")
      .bind("cap-invitee@example.test")
      .first<{ id: string }>();
    expect(created).toBeNull();
  });
});

describe("invitation acceptance page", () => {
  it("shows only a sign-in form to a visitor without a session", async () => {
    const admin = await tenantFor(USER_INVITE_ADMIN, ORG_INVITE);
    const invited = await runTool(
      "invite_member",
      { email: "page-invitee@example.test" },
      admin,
    );
    const invitationId = (invited.structuredContent as { invitation: { id: string } })
      .invitation.id;

    const response = await getPage(`/accept-invitation?id=${encodeURIComponent(invitationId)}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Sign in to accept your invitation");
    expect(html).toContain('name="intent" value="signin"');
    expect(html).not.toContain("Company org_company_invite");
    expect(html).not.toContain("page-invitee@example.test");

    // Accepting without a session is refused and shows the sign-in form.
    const accept = await acceptThroughPage(invitationId, "");
    expect(accept.status).toBe(401);
    expect(await accept.text()).toContain("Sign in to accept this invitation");

    // A link with no id is refused.
    const missingId = await getPage("/accept-invitation");
    expect(missingId.status).toBe(400);
  });

  it("lets the invited user sign in on the page, accept, and become a member", async () => {
    const admin = await tenantFor(USER_INVITE_ADMIN, ORG_INVITE);
    const email = "company-invitee@example.test";
    const invited = await runTool("invite_member", { email, role: "member" }, admin);
    const invitationId = (invited.structuredContent as { invitation: { id: string } })
      .invitation.id;
    const { userId, password } = await createAccount(email, "Invitee Person", true);

    // A wrong password re-renders the sign-in form and sets no session.
    const wrong = await signInThroughAcceptPage(invitationId, email, "wrong-password");
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain("did not sign in");
    expect(wrong.headers.getSetCookie()).toHaveLength(0);

    // Signing in through the page's form redirects back to the GET page with
    // the session cookie from Better Auth.
    const signedIn = await signInThroughAcceptPage(invitationId, email, password);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get("location")).toBe(
      `/accept-invitation?id=${encodeURIComponent(invitationId)}`,
    );
    const cookie = cookieFrom(signedIn);
    expect(cookie).toContain("better-auth");
    expect(cookie).not.toContain("=;");

    const page = await getPage(
      `/accept-invitation?id=${encodeURIComponent(invitationId)}`,
      cookie,
    );
    expect(page.status).toBe(200);
    const pageHtml = await page.text();
    expect(pageHtml).toContain("Accept your invitation");
    expect(pageHtml).toContain("Company org_company_invite");
    expect(pageHtml).toContain("member");
    expect(pageHtml).toContain(email);
    expect(pageHtml).toContain('name="intent" value="accept"');

    const accepted = await acceptThroughPage(invitationId, cookie);
    expect(accepted.status).toBe(200);
    const acceptedHtml = await accepted.text();
    expect(acceptedHtml).toContain("You joined Company org_company_invite");
    expect(acceptedHtml).toMatch(/disconnect and reconnect/i);

    const memberRow = await db
      .prepare(
        "SELECT role, organizationId FROM member WHERE organizationId = ? AND userId = ?",
      )
      .bind(ORG_INVITE, userId)
      .first<{ role: string; organizationId: string }>();
    expect(memberRow).toEqual({ role: "member", organizationId: ORG_INVITE });

    const invitationRow = await db
      .prepare("SELECT status FROM invitation WHERE id = ?")
      .bind(invitationId)
      .first<{ status: string }>();
    expect(invitationRow?.status).toBe("accepted");

    // The new member's token resolves to that company with the member role.
    const tenant = await resolveTenant(testEnv, { sub: userId, org_id: ORG_INVITE });
    expect(tenant.ok && tenant.tenant).toMatchObject({
      userId,
      orgId: ORG_INVITE,
      role: "member",
    });

    // The browser session's active company was set to the joined company.
    const sessionRow = await db
      .prepare(
        "SELECT activeOrganizationId FROM session WHERE userId = ? ORDER BY createdAt DESC LIMIT 1",
      )
      .bind(userId)
      .first<{ activeOrganizationId: string | null }>();
    expect(sessionRow?.activeOrganizationId).toBe(ORG_INVITE);

    // A second accept of the same invitation is refused.
    const again = await acceptThroughPage(invitationId, cookie);
    expect(again.status).toBe(410);
    expect(await again.text()).toMatch(/no longer pending/i);
  });

  it("refuses a different signed-in user without revealing the invitation's details", async () => {
    const admin = await tenantFor(USER_INVITE_ADMIN, ORG_INVITE);
    const invitedEmail = "company-other-invitee@example.test";
    const invited = await runTool("invite_member", { email: invitedEmail }, admin);
    const invitationId = (invited.structuredContent as { invitation: { id: string } })
      .invitation.id;

    const otherEmail = "company-other-user@example.test";
    const { userId, password } = await createAccount(otherEmail, "Other User", true);
    const signedIn = await signInThroughAcceptPage(invitationId, otherEmail, password);
    expect(signedIn.status).toBe(303);
    const cookie = cookieFrom(signedIn);

    const page = await getPage(
      `/accept-invitation?id=${encodeURIComponent(invitationId)}`,
      cookie,
    );
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain("Wrong account");
    expect(html).not.toContain("Company org_company_invite");
    expect(html).not.toContain(invitedEmail);

    const accept = await acceptThroughPage(invitationId, cookie);
    expect(accept.status).toBe(403);
    expect(await accept.text()).not.toContain("Company org_company_invite");

    const memberRow = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_INVITE, userId)
      .first<{ id: string }>();
    expect(memberRow).toBeNull();
  });

  it("refuses unverified emails, canceled invitations, expired invitations and unknown ids", async () => {
    const admin = await tenantFor(USER_INVITE_ADMIN, ORG_INVITE);

    // Unverified account.
    const unverifiedEmail = "company-unverified@example.test";
    const unverifiedInvite = await runTool(
      "invite_member",
      { email: unverifiedEmail },
      admin,
    );
    const unverifiedId = (
      unverifiedInvite.structuredContent as { invitation: { id: string } }
    ).invitation.id;
    const unverifiedAccount = await createAccount(unverifiedEmail, "Unverified", false);
    const unverifiedSignIn = await signInThroughAcceptPage(
      unverifiedId,
      unverifiedEmail,
      unverifiedAccount.password,
    );
    expect(unverifiedSignIn.status).toBe(303);
    const unverifiedCookie = cookieFrom(unverifiedSignIn);

    const unverifiedPage = await getPage(
      `/accept-invitation?id=${encodeURIComponent(unverifiedId)}`,
      unverifiedCookie,
    );
    expect(unverifiedPage.status).toBe(403);
    expect(await unverifiedPage.text()).toContain("Email not verified");
    const unverifiedAccept = await acceptThroughPage(unverifiedId, unverifiedCookie);
    expect(unverifiedAccept.status).toBe(403);
    const unverifiedMember = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_INVITE, unverifiedAccount.userId)
      .first<{ id: string }>();
    expect(unverifiedMember).toBeNull();

    // Canceled invitation.
    const canceledEmail = "company-canceled@example.test";
    const canceledInvite = await runTool("invite_member", { email: canceledEmail }, admin);
    const canceledId = (canceledInvite.structuredContent as { invitation: { id: string } })
      .invitation.id;
    const canceledAccount = await createAccount(canceledEmail, "Canceled", true);
    const canceledSignIn = await signInThroughAcceptPage(
      canceledId,
      canceledEmail,
      canceledAccount.password,
    );
    const canceledCookie = cookieFrom(canceledSignIn);
    await db
      .prepare("UPDATE invitation SET status = 'canceled' WHERE id = ?")
      .bind(canceledId)
      .run();
    const canceledPage = await getPage(
      `/accept-invitation?id=${encodeURIComponent(canceledId)}`,
      canceledCookie,
    );
    expect(canceledPage.status).toBe(410);
    expect(await canceledPage.text()).toContain("no longer pending");
    expect((await acceptThroughPage(canceledId, canceledCookie)).status).toBe(410);

    // Expired invitation.
    const expiredEmail = "company-expired@example.test";
    const expiredInvite = await runTool("invite_member", { email: expiredEmail }, admin);
    const expiredId = (expiredInvite.structuredContent as { invitation: { id: string } })
      .invitation.id;
    const expiredAccount = await createAccount(expiredEmail, "Expired", true);
    const expiredSignIn = await signInThroughAcceptPage(
      expiredId,
      expiredEmail,
      expiredAccount.password,
    );
    const expiredCookie = cookieFrom(expiredSignIn);
    await db
      .prepare("UPDATE invitation SET expiresAt = ? WHERE id = ?")
      .bind(NOW - 60_000, expiredId)
      .run();
    const expiredPage = await getPage(
      `/accept-invitation?id=${encodeURIComponent(expiredId)}`,
      expiredCookie,
    );
    expect(expiredPage.status).toBe(410);
    expect(await expiredPage.text()).toContain("expired");
    expect((await acceptThroughPage(expiredId, expiredCookie)).status).toBe(410);

    // Unknown id for a signed-in user.
    const missing = await getPage("/accept-invitation?id=no-such-invitation", expiredCookie);
    expect(missing.status).toBe(404);
    const missingHtml = await missing.text();
    expect(missingHtml).toContain("Invitation not found");
    expect(missingHtml).not.toContain("Company org_company_invite");

    // A role this server does not use is refused rather than creating a member.
    const unknownRoleEmail = "company-unknown-role@example.test";
    const unknownRoleInvite = await runTool(
      "invite_member",
      { email: unknownRoleEmail },
      admin,
    );
    const unknownRoleId = (
      unknownRoleInvite.structuredContent as { invitation: { id: string } }
    ).invitation.id;
    const unknownRoleAccount = await createAccount(unknownRoleEmail, "Unknown Role", true);
    const unknownRoleSignIn = await signInThroughAcceptPage(
      unknownRoleId,
      unknownRoleEmail,
      unknownRoleAccount.password,
    );
    const unknownRoleCookie = cookieFrom(unknownRoleSignIn);
    await db
      .prepare("UPDATE invitation SET role = 'owner' WHERE id = ?")
      .bind(unknownRoleId)
      .run();
    const unknownRolePage = await getPage(
      `/accept-invitation?id=${encodeURIComponent(unknownRoleId)}`,
      unknownRoleCookie,
    );
    expect(unknownRolePage.status).toBe(400);
    expect((await acceptThroughPage(unknownRoleId, unknownRoleCookie)).status).toBe(400);
    const unknownRoleMember = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_INVITE, unknownRoleAccount.userId)
      .first<{ id: string }>();
    expect(unknownRoleMember).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Removals
// ---------------------------------------------------------------------------

describe("remove_member", () => {
  it("removes a member and the removed member loses access on the next request", async () => {
    const admin = await tenantFor(USER_REMOVE_ADMIN, ORG_REMOVE);
    const memberBefore = await resolveTenant(testEnv, {
      sub: USER_REMOVE_MEMBER,
      org_id: ORG_REMOVE,
    });
    expect(memberBefore.ok).toBe(true);
    if (!memberBefore.ok) return;

    // Access works before the removal.
    const before = await runTool("list_my_companies", {}, memberBefore.tenant);
    expect(
      (before.structuredContent as { companies: Array<{ orgId: string }> }).companies.map(
        (company) => company.orgId,
      ),
    ).toContain(ORG_REMOVE);

    const removed = await runTool(
      "remove_member",
      { email: EMAIL_REMOVE_MEMBER.toUpperCase() },
      admin,
    );
    expect(removed.isError).toBeFalsy();
    expect(removed.structuredContent).toEqual({
      removed: {
        email: EMAIL_REMOVE_MEMBER,
        name: "Remove Me",
        role: "member",
      },
      endedOwnAccess: false,
    });
    expect(textOf(removed)).toMatch(/access ends on their next call/i);

    const memberRow = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_REMOVE, USER_REMOVE_MEMBER)
      .first<{ id: string }>();
    expect(memberRow).toBeNull();

    // The removed user's verified token is refused on the very next request.
    const memberAfter = await resolveTenant(testEnv, {
      sub: USER_REMOVE_MEMBER,
      org_id: ORG_REMOVE,
    });
    expect(memberAfter).toMatchObject({ ok: false, status: 403 });
    if (!memberAfter.ok) expect(memberAfter.message).toMatch(/not a member/i);

    // Even the old tenant context list no longer includes the company.
    const after = await runTool("list_my_companies", {}, memberBefore.tenant);
    expect(
      (after.structuredContent as { companies: Array<{ orgId: string }> }).companies.map(
        (company) => company.orgId,
      ),
    ).not.toContain(ORG_REMOVE);

    // Removing someone who is not a member is refused clearly.
    const missing = await expectToolError(
      "remove_member",
      { email: "nobody-here@example.test" },
      admin,
    );
    expect(missing).toMatch(/No member of this company/i);
  });

  it("refuses to remove the company's last admin", async () => {
    const admin = await tenantFor(USER_LAST_ADMIN, ORG_LAST_ADMIN);
    const refused = await expectToolError(
      "remove_member",
      { email: "last-admin@example.test" },
      admin,
    );
    expect(refused).toMatch(/only admin/i);

    const row = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_LAST_ADMIN, USER_LAST_ADMIN)
      .first<{ id: string }>();
    expect(row).not.toBeNull();
  });

  it("lets an admin remove another admin while an admin remains, and the removed admin loses access", async () => {
    const first = await tenantFor(USER_TWO_ADMINS_FIRST, ORG_TWO_ADMINS);
    const removed = await runTool(
      "remove_member",
      { email: EMAIL_TWO_ADMINS_SECOND },
      first,
    );
    expect(removed.structuredContent).toEqual({
      removed: {
        email: EMAIL_TWO_ADMINS_SECOND,
        name: "Second Admin",
        role: "admin",
      },
      endedOwnAccess: false,
    });

    const second = await resolveTenant(testEnv, {
      sub: USER_TWO_ADMINS_SECOND,
      org_id: ORG_TWO_ADMINS,
    });
    expect(second).toMatchObject({ ok: false, status: 403 });

    // The remaining admin is now the last admin, so self-removal is refused.
    const refused = await expectToolError(
      "remove_member",
      { email: "two-admins-first@example.test" },
      first,
    );
    expect(refused).toMatch(/only admin/i);
  });
});
