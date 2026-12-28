import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { getAuth, type Auth, type AuthEnv } from "../../src/auth";
import type { CompanyEnv } from "../../src/company";
import {
  dbErrorCode,
  forTenant,
  type Db,
} from "../../src/db";
import { formatVectorLiteral } from "../../src/embedding-format";
import { fetchMcpAs, type McpIdentity } from "../../src/index";
import { testEmbedOne } from "../../src/test-embedder";
import {
  DESCRIBE_SCHEMA_COUNTS_SQL,
  LIST_ORDERS_SQL,
  QUESTION_NAMES,
  TENANT_SCOPED_QUERIES,
} from "../../src/sales";
import {
  resolveTenant,
  tenantKey,
  type TenantContext,
  type TenantResolveEnv,
} from "../../src/tenant";

// Prompt 7's cross-tenant isolation suite. It acts as company A (shared
// tables) and tries to reach company B (its own dedicated database) through
// every tool, resource and prompt, plus company C (a second shared-tier
// company) to prove forced row-level security still blocks rows when a query's
// WHERE clause is removed. It talks to the real auth D1 database and the real
// Neon databases behind the local Hyperdrive bindings.

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ORG_A = "org_tenancy_a"; // shared-tier caller
const ORG_B = "org_tenancy_b"; // dedicated-tier target
const ORG_C = "org_tenancy_c"; // second shared-tier company (RLS victim)

const USER_A_ADMIN = "user_tenancy_a_admin";
const USER_A_MEMBER = "user_tenancy_a_member";
const USER_A_REMOVED = "user_tenancy_a_removed";
const EMAIL_A_ADMIN = "tenancy-a-admin@example.test";
const EMAIL_A_MEMBER = "tenancy-a-member@example.test";
const EMAIL_A_REMOVED = "tenancy-a-removed@example.test";

const USER_B_ADMIN = "user_tenancy_b_admin";
const USER_B_MEMBER = "user_tenancy_b_member";
const EMAIL_B_ADMIN = "tenancy-b-admin@example.test";
const EMAIL_B_MEMBER = "tenancy-b-member@example.test";

const USER_C_ADMIN = "user_tenancy_c_admin";
const EMAIL_C_ADMIN = "tenancy-c-admin@example.test";

const SETTINGS_A = { currency: "EUR", fiscalYearStart: 4, salesThreshold: 1111 };
const SETTINGS_B = { currency: "GBP", fiscalYearStart: 7, salesThreshold: 2222 };
const SETTINGS_C = { currency: "CAD", fiscalYearStart: 10, salesThreshold: 3333 };
const B_KV_CANARY = { currency: "BHD", fiscalYearStart: 11, salesThreshold: 4444 };
const C_KV_CANARY = { currency: "AUD", fiscalYearStart: 2, salesThreshold: 5555 };

const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "policy_documents",
  "policy_passages",
] as const;

const TENANT_TABLES = [...BUSINESS_TABLES, "company_settings", "tenants"] as const;

// Strings that only company B's data (or B's settings cache) can contain.
const B_SENTINELS = [
  "Tenancy Bravo Buyer",
  "Tenancy Bravo Second",
  "Tenancy Bravo Category",
  "Tenancy Bravo Bolt",
  "Tenancy Bravo Nut",
  "Tenancy Bravo Unsold",
  "Tenancy Bravo Admin",
  "Tenancy Bravo Member",
  "Tenancy Bravo Dedicated",
  "bravo-buyer@tenancy-b.test",
  "bravo-second@tenancy-b.test",
  EMAIL_B_ADMIN,
  EMAIL_B_MEMBER,
  USER_B_ADMIN,
  USER_B_MEMBER,
  ORG_B,
  "Bravotown",
  "TB-1001",
  "TB-1002",
  "TB-1003",
  "BC-1",
  "BC-2",
  "BP-1",
  "BP-2",
  "BP-3",
  "BCAT-1",
  "bravo-policy.md",
  "Tenancy Bravo Policy",
  "bravonium policy rule",
] as const;

// Strings that only company C's data can contain.
const C_SENTINELS = [
  "Tenancy Charlie Buyer",
  "Tenancy Charlie Second",
  "Tenancy Charlie Category",
  "Tenancy Charlie Cog",
  "Tenancy Charlie Gear",
  "Tenancy Charlie Admin",
  "Tenancy Charlie Shared",
  "charlie-buyer@tenancy-c.test",
  "charlie-second@tenancy-c.test",
  EMAIL_C_ADMIN,
  USER_C_ADMIN,
  ORG_C,
  "Charlestown",
  "TC-1001",
  "TC-1002",
  "TC-1003",
  "CC-1",
  "CC-2",
  "CP-1",
  "CP-2",
  "CCAT-1",
  "charlie-policy.md",
  "Tenancy Charlie Policy",
  "charlieon policy rule",
] as const;

// Names and other details that must not appear even in a write error that
// echoes the id the caller supplied (for example create_order's "BC-1").
const B_DETAIL_SENTINELS = [
  "Tenancy Bravo",
  "bravo-buyer@tenancy-b.test",
  "bravo-second@tenancy-b.test",
  EMAIL_B_ADMIN,
  EMAIL_B_MEMBER,
  ORG_B,
  "TB-1001",
  "TB-1002",
  "TB-1003",
  "Bravotown",
] as const;

const testEnv = env as unknown as CompanyEnv &
  TenantResolveEnv & {
    TENANT_TEST_OWNER_URL?: string;
    TENANT_TEST_ENTERPRISE_OWNER_URL?: string;
  };
const db = testEnv.AUTH_DB;
const sharedOwnerUrl = testEnv.TENANT_TEST_OWNER_URL || undefined;
const enterpriseOwnerUrl = testEnv.TENANT_TEST_ENTERPRISE_OWNER_URL || undefined;

const NOW = Date.now();

let auth: Auth;
let tenantAAdmin: TenantContext;
let tenantAMember: TenantContext;
let tenantBAdmin: TenantContext;
let tenantCAdmin: TenantContext;

// ---------------------------------------------------------------------------
// Setup helpers
// ---------------------------------------------------------------------------

async function insertOrganization(orgId: string, name: string) {
  await db
    .prepare(
      `INSERT INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(orgId, name, `slug-${orgId.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`, NOW)
    .run();
}

async function insertUser(userId: string, email: string, name: string) {
  await db
    .prepare(
      `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .bind(userId, name, email, NOW, NOW)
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

async function withOwner<T>(
  url: string | undefined,
  envName: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  if (!url) {
    throw new Error(
      `${envName} is not set. Run \`npm test\` (it loads .dev.vars) so the tenancy suite can set up and clean up its fixtures.`,
    );
  }
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
  client.on("error", () => {});
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const routedOrgs: string[] = [];

async function setTenantRoute(
  orgId: string,
  tier: "shared" | "dedicated",
  databaseBinding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE",
) {
  routedOrgs.push(orgId);
  await withOwner(sharedOwnerUrl, "DATABASE_URL", async (client) => {
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE
         SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
      [orgId, tier, databaseBinding],
    );
  });
}

type SettingsRow = {
  currency: string;
  fiscalYearStart: number;
  salesThreshold: number;
};

async function resetOrg(
  tenant: TenantContext,
  seed: (client: Db) => Promise<void>,
  settings: SettingsRow,
  updatedBy: string,
) {
  await forTenant({ env: testEnv, tenant }, async (client) => {
    for (const table of [...BUSINESS_TABLES].reverse()) {
      await client.query(`DELETE FROM public.${table} WHERE org_id = $1`, [
        tenant.orgId,
      ]);
    }
    await seed(client);
    // company_settings has no DELETE grant for the connector role, so reset the
    // fixture with an upsert inside the company's own RLS transaction.
    await client.query(
      `INSERT INTO public.company_settings
         (org_id, currency, fiscal_year_start, sales_threshold, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             fiscal_year_start = EXCLUDED.fiscal_year_start,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = now(),
             updated_by = EXCLUDED.updated_by`,
      [
        tenant.orgId,
        settings.currency,
        settings.fiscalYearStart,
        settings.salesThreshold,
        updatedBy,
      ],
    );
  });
}

async function seedPolicy(
  client: Db,
  orgId: string,
  documentId: string,
  title: string,
  rule: string,
) {
  await client.query(
    "INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)",
    [orgId, documentId, title, `admin-${orgId}`],
  );
  await client.query(
    "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, 3, $3, $4::vector)",
    [orgId, documentId, rule, formatVectorLiteral(testEmbedOne(rule))],
  );
}

async function seedCompanyA(client: Db) {
  await client.query(
    "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'AC-1', 'Tenancy Alpha Buyer', 'alpha-buyer@tenancy-a.test', 'Alphaville')",
    [ORG_A],
  );
  await client.query(
    "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'ACAT-1', 'Tenancy Alpha Category')",
    [ORG_A],
  );
  await client.query(
    "INSERT INTO public.products (org_id, product_id, name, category_id, unit_price) VALUES ($1, 'AP-1', 'Tenancy Alpha Widget', 'ACAT-1', 10.00), ($1, 'AP-2', 'Tenancy Alpha Unsold', 'ACAT-1', 5.00)",
    [ORG_A],
  );
  await client.query(
    "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'TA-1001', '2026-02-10', 'AC-1'), ($1, 'TA-1002', '2026-02-20', 'AC-1')",
    [ORG_A],
  );
  await client.query(
    "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'TA-1001', 'AP-1', 2, 10.00), ($1, 'TA-1002', 'AP-1', 1, 10.00)",
    [ORG_A],
  );
  await seedPolicy(
    client,
    ORG_A,
    "alpha-policy.md",
    "Tenancy Alpha Policy",
    "Alphan returns are accepted within seven days with a receipt.",
  );
}

async function seedCompanyB(client: Db) {
  await client.query(
    "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'BC-1', 'Tenancy Bravo Buyer', 'bravo-buyer@tenancy-b.test', 'Bravotown'), ($1, 'BC-2', 'Tenancy Bravo Second', 'bravo-second@tenancy-b.test', 'Bravotown')",
    [ORG_B],
  );
  await client.query(
    "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'BCAT-1', 'Tenancy Bravo Category')",
    [ORG_B],
  );
  await client.query(
    "INSERT INTO public.products (org_id, product_id, name, category_id, unit_price) VALUES ($1, 'BP-1', 'Tenancy Bravo Bolt', 'BCAT-1', 9.99), ($1, 'BP-2', 'Tenancy Bravo Nut', 'BCAT-1', 1.00), ($1, 'BP-3', 'Tenancy Bravo Unsold', 'BCAT-1', 4.00)",
    [ORG_B],
  );
  await client.query(
    "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'TB-1001', '2026-03-05', 'BC-1'), ($1, 'TB-1002', '2026-03-06', 'BC-1'), ($1, 'TB-1003', '2026-03-07', 'BC-2')",
    [ORG_B],
  );
  await client.query(
    "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'TB-1001', 'BP-1', 1, 9.99), ($1, 'TB-1002', 'BP-1', 2, 9.99), ($1, 'TB-1003', 'BP-2', 5, 1.00)",
    [ORG_B],
  );
  await seedPolicy(
    client,
    ORG_B,
    "bravo-policy.md",
    "Tenancy Bravo Policy",
    "Bravo bravonium policy rule applies only to this company.",
  );
}

async function seedCompanyC(client: Db) {
  await client.query(
    "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'CC-1', 'Tenancy Charlie Buyer', 'charlie-buyer@tenancy-c.test', 'Charlestown'), ($1, 'CC-2', 'Tenancy Charlie Second', 'charlie-second@tenancy-c.test', 'Charlestown')",
    [ORG_C],
  );
  await client.query(
    "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'CCAT-1', 'Tenancy Charlie Category')",
    [ORG_C],
  );
  await client.query(
    "INSERT INTO public.products (org_id, product_id, name, category_id, unit_price) VALUES ($1, 'CP-1', 'Tenancy Charlie Cog', 'CCAT-1', 7.50), ($1, 'CP-2', 'Tenancy Charlie Gear', 'CCAT-1', 3.00)",
    [ORG_C],
  );
  await client.query(
    "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'TC-1001', '2026-04-01', 'CC-1'), ($1, 'TC-1002', '2026-04-02', 'CC-1'), ($1, 'TC-1003', '2026-04-03', 'CC-2')",
    [ORG_C],
  );
  await client.query(
    "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'TC-1001', 'CP-1', 2, 7.50), ($1, 'TC-1002', 'CP-2', 1, 3.00), ($1, 'TC-1003', 'CP-1', 1, 7.50)",
    [ORG_C],
  );
  await seedPolicy(
    client,
    ORG_C,
    "charlie-policy.md",
    "Tenancy Charlie Policy",
    "Charlie charlieon policy rule applies only to this company.",
  );
}

async function deleteOrgFixtures(client: Client, orgIds: string[]) {
  await client.query("BEGIN");
  try {
    for (const orgId of orgIds) {
      // Forced RLS applies to the owner too, so set the tenant for this
      // transaction before deleting that company's rows.
      await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [
        orgId,
      ]);
      for (const table of [...BUSINESS_TABLES, "company_settings"].reverse()) {
        await client.query(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
      }
      await client.query("DELETE FROM public.tenants WHERE org_id = $1", [orgId]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

beforeAll(async () => {
  auth = await getAuth(testEnv);
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();

  await insertOrganization(ORG_A, "Tenancy Alpha Shared");
  await insertOrganization(ORG_B, "Tenancy Bravo Dedicated");
  await insertOrganization(ORG_C, "Tenancy Charlie Shared");

  await insertUser(USER_A_ADMIN, EMAIL_A_ADMIN, "Tenancy Alpha Admin");
  await insertUser(USER_A_MEMBER, EMAIL_A_MEMBER, "Tenancy Alpha Member");
  await insertUser(USER_A_REMOVED, EMAIL_A_REMOVED, "Tenancy Alpha Removed");
  await addMember(ORG_A, USER_A_ADMIN, "admin");
  await addMember(ORG_A, USER_A_MEMBER, "member");
  await addMember(ORG_A, USER_A_REMOVED, "member");

  await insertUser(USER_B_ADMIN, EMAIL_B_ADMIN, "Tenancy Bravo Admin");
  await insertUser(USER_B_MEMBER, EMAIL_B_MEMBER, "Tenancy Bravo Member");
  await addMember(ORG_B, USER_B_ADMIN, "admin");
  await addMember(ORG_B, USER_B_MEMBER, "member");

  await insertUser(USER_C_ADMIN, EMAIL_C_ADMIN, "Tenancy Charlie Admin");
  await addMember(ORG_C, USER_C_ADMIN, "admin");

  await setTenantRoute(ORG_A, "shared", "HYPERDRIVE");
  await setTenantRoute(ORG_B, "dedicated", "HYPERDRIVE_ENTERPRISE");
  await setTenantRoute(ORG_C, "shared", "HYPERDRIVE");

  tenantAAdmin = await tenantFor(USER_A_ADMIN, ORG_A);
  tenantAMember = await tenantFor(USER_A_MEMBER, ORG_A);
  tenantBAdmin = await tenantFor(USER_B_ADMIN, ORG_B);
  tenantCAdmin = await tenantFor(USER_C_ADMIN, ORG_C);

  await resetOrg(tenantAAdmin, seedCompanyA, SETTINGS_A, USER_A_ADMIN);
  await resetOrg(tenantBAdmin, seedCompanyB, SETTINGS_B, USER_B_ADMIN);
  await resetOrg(tenantCAdmin, seedCompanyC, SETTINGS_C, USER_C_ADMIN);
}, 180_000);

afterAll(async () => {
  await withOwner(sharedOwnerUrl, "DATABASE_URL", async (client) => {
    await deleteOrgFixtures(client, [ORG_A, ORG_C]);
  });
  await withOwner(
    enterpriseOwnerUrl,
    "DATABASE_URL_ENTERPRISE",
    async (client) => {
      await deleteOrgFixtures(client, [ORG_B]);
    },
  );
  await Promise.all(
    [ORG_A, ORG_B, ORG_C].map((orgId) =>
      testEnv.SETTINGS_KV.delete(`org:${orgId}:settings`),
    ),
  );
}, 120_000);

beforeEach(async () => {
  // KV is a cache that survives between calls; start every test with no
  // settings keys for the three tenancy companies.
  await Promise.all(
    [ORG_A, ORG_B, ORG_C].map((orgId) =>
      testEnv.SETTINGS_KV.delete(`org:${orgId}:settings`),
    ),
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

type ToolListing = {
  name: string;
  inputSchema?: Record<string, unknown>;
};

type JsonRpcResponse<T = unknown> = {
  id?: number;
  result?: T;
  error?: { code: number; message: string };
};

function rpcRaw(
  method: string,
  params: Record<string, unknown>,
  identity: McpIdentity,
  nameHeader?: string,
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: "localhost",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (nameHeader !== undefined) headers["Mcp-Name"] = nameHeader;

  return fetchMcpAs(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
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

function callToolRaw(
  name: string,
  args: Record<string, unknown>,
  identity: McpIdentity,
) {
  return rpcRaw("tools/call", { name, arguments: args }, identity, name);
}

function listTools(identity: McpIdentity) {
  return rpcRaw("tools/list", {}, identity);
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

async function attemptTool(
  name: string,
  args: Record<string, unknown>,
  tenant: TenantContext,
): Promise<{ failed: boolean; text: string; body: JsonRpcResponse<ToolResult> }> {
  const response = await callToolRaw(name, args, identityFor(tenant));
  const body = await readJsonRpc<ToolResult>(response);
  if (body.error) {
    return { failed: true, text: body.error.message, body };
  }
  const result = body.result;
  return {
    failed: result?.isError === true,
    text: textOf(result ?? {}),
    body,
  };
}

async function expectToolError(
  name: string,
  args: Record<string, unknown>,
  tenant: TenantContext,
): Promise<string> {
  const attempt = await attemptTool(name, args, tenant);
  expect(attempt.failed, `${name} should have failed`).toBe(true);
  return attempt.text;
}

function collectPropertyNames(schema: unknown, found = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== "object") return found;
  const node = schema as Record<string, unknown>;
  if (node.properties && typeof node.properties === "object") {
    for (const [name, value] of Object.entries(node.properties)) {
      found.add(name);
      collectPropertyNames(value, found);
    }
  }
  collectPropertyNames(node.items, found);
  collectPropertyNames(node.additionalProperties, found);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const list = node[key];
    if (Array.isArray(list)) for (const entry of list) collectPropertyNames(entry, found);
  }
  return found;
}

function expectNoSentinels(
  value: unknown,
  sentinels: readonly string[],
  label: string,
) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const sentinel of sentinels) {
    expect(text, `${label} leaked ${JSON.stringify(sentinel)}`).not.toContain(sentinel);
  }
}

// True when the query's outer (first) WHERE clause filters on org_id = $1.
function hasOuterTenantFilter(sql: string): boolean {
  const firstWhere = sql.search(/\bWHERE\b/i);
  if (firstWhere === -1) return false;
  const afterWhere = sql.slice(firstWhere + "WHERE".length);
  const nextWhere = afterWhere.search(/\bWHERE\b/i);
  const outerPredicate = nextWhere === -1 ? afterWhere : afterWhere.slice(0, nextWhere);
  return /\borg_id\s*=\s*\$1\b/i.test(outerPredicate);
}

async function expectRlsViolation(run: () => Promise<unknown>, label: string) {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, `${label}: expected a row-level security error`).toBeDefined();
  expect(dbErrorCode(caught), `${label}: SQLSTATE`).toBe("42501");
}

const ALL_TOOLS = [
  "whoami",
  "list_company_members",
  "describe_schema",
  "answer_business_question",
  "compare_designs",
  "list_orders",
  "get_sales_summary",
  "open_order_form",
  "create_order",
  "list_my_companies",
  "get_company_settings",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "search_sales_policy",
  "find_products",
  "add_policy_document",
] as const;

// ---------------------------------------------------------------------------
// Fixtures, tiers and switching
// ---------------------------------------------------------------------------

describe("tenancy fixtures and company switching", () => {
  it("puts A and C on shared tables and B in its own database, and refuses a company A's user does not belong to", async () => {
    expect(tenantAAdmin).toMatchObject({
      orgId: ORG_A,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
    expect(tenantBAdmin).toMatchObject({
      orgId: ORG_B,
      role: "admin",
      tier: "dedicated",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });
    expect(tenantCAdmin).toMatchObject({
      orgId: ORG_C,
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    const databases = await Promise.all([
      forTenant({ env: testEnv, tenant: tenantAAdmin }, async (client) => {
        const { rows } = await client.query<{ name: string }>(
          "SELECT current_database() AS name",
        );
        return rows[0]?.name;
      }),
      forTenant({ env: testEnv, tenant: tenantBAdmin }, async (client) => {
        const { rows } = await client.query<{ name: string }>(
          "SELECT current_database() AS name",
        );
        return rows[0]?.name;
      }),
    ]);
    expect(databases).toEqual(["neondb", "stockroom_enterprise"]);

    // A's admin and member are not members of B or C. A token that names B or
    // C is refused before any tool can run, even if it carries the right user
    // id for A.
    for (const claims of [
      { sub: USER_A_ADMIN, org_id: ORG_B },
      { sub: USER_A_ADMIN, org_id: ORG_C },
      { sub: USER_A_MEMBER, org_id: ORG_B },
      { sub: USER_A_MEMBER, org_id: ORG_C },
      { sub: USER_B_ADMIN, org_id: ORG_A },
    ]) {
      const resolved = await resolveTenant(testEnv, claims);
      expect(resolved, `claims ${JSON.stringify(claims)}`).toMatchObject({
        ok: false,
        status: 403,
      });
      if (!resolved.ok) expect(resolved.message).toMatch(/not a member/i);
    }

    // A token with no company at all is refused too.
    const noCompany = await resolveTenant(testEnv, { sub: USER_A_ADMIN });
    expect(noCompany).toMatchObject({ ok: false, status: 403 });
    const noUser = await resolveTenant(testEnv, { org_id: ORG_A });
    expect(noUser).toMatchObject({ ok: false, status: 401 });
  }, 120_000);

  it("serves B's dedicated company from its own database with only B's rows", async () => {
    const orders = await runTool("list_orders", { limit: 25 }, tenantBAdmin);
    expect(orders.isError).toBeFalsy();
    const orderData = orders.structuredContent as {
      orders: Array<{ orderId: string }>;
    };
    expect(orderData.orders.map((order) => order.orderId)).toEqual([
      "TB-1003",
      "TB-1002",
      "TB-1001",
    ]);
    expectNoSentinels(orders, C_SENTINELS, "B list_orders");
    expectNoSentinels(
      orders,
      ["Tenancy Alpha", "TA-1001", "TA-1002", ORG_A, "Alphaville"],
      "B list_orders",
    );

    const schema = await runTool("describe_schema", {}, tenantBAdmin);
    expect(schema.isError).toBeFalsy();
    const tables = (schema.structuredContent?.tables ?? []) as Array<{
      name: string;
      rows: number | null;
    }>;
    const counts = Object.fromEntries(tables.map((table) => [table.name, table.rows]));
    expect(counts).toMatchObject({
      customers: 2,
      categories: 1,
      products: 3,
      orders: 3,
      order_items: 3,
    });
    expectNoSentinels(schema, C_SENTINELS, "B describe_schema");
    expectNoSentinels(schema, ["Tenancy Alpha"], "B describe_schema");

    const settings = await runTool("get_company_settings", {}, tenantBAdmin);
    expect(settings.isError).toBeFalsy();
    expect(settings.structuredContent).toEqual(SETTINGS_B);
    expectNoSentinels(settings, C_SENTINELS, "B get_company_settings");
    expectNoSentinels(settings, ["Tenancy Alpha", "EUR", "1111"], "B get_company_settings");
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Tool discovery and forbidden inputs
// ---------------------------------------------------------------------------

describe("tool inputs never name a company or user", () => {
  it("exposes all 16 tools and no tool input has a company or user id property", async () => {
    const response = await listTools(identityFor(tenantAAdmin));
    const body = await readJsonRpc<{ tools: ToolListing[] }>(response);
    const tools = body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual([...ALL_TOOLS].sort());

    const forbidden = [
      "org_id",
      "orgId",
      "organizationId",
      "organization",
      "org",
      "user_id",
      "userId",
      "tenant_id",
      "tenantId",
      "tenant",
      "company_id",
      "companyId",
      "company",
    ];

    for (const tool of tools) {
      for (const name of collectPropertyNames(tool.inputSchema)) {
        expect(forbidden, `${tool.name} input property ${name}`).not.toContain(name);
      }
    }
  });

  it("refuses an extra company or user id argument on every tool and changes nothing", async () => {
    const extra = {
      org_id: ORG_B,
      orgId: ORG_B,
      organizationId: ORG_B,
      user_id: USER_B_ADMIN,
      userId: USER_B_ADMIN,
      tenantId: ORG_B,
      companyId: ORG_B,
    };

    const calls: Array<[string, Record<string, unknown>]> = [
      ["whoami", {}],
      ["list_company_members", { limit: 50 }],
      ["describe_schema", {}],
      ["answer_business_question", { question: "monthly_revenue" }],
      ["compare_designs", { question: "top_products" }],
      ["list_orders", { limit: 5 }],
      ["get_sales_summary", { group: "month" }],
      ["create_order", { customerId: "AC-1", items: [{ productId: "AP-1", quantity: 1 }] }],
      ["list_my_companies", {}],
      ["get_company_settings", {}],
      ["update_company_settings", { currency: "NZD" }],
      ["invite_member", { email: "tenancy-extra-arg@example.test" }],
      ["remove_member", { email: EMAIL_A_MEMBER }],
      ["search_sales_policy", { question: "alpha returns policy" }],
      ["find_products", { query: "Tenancy Alpha Widget" }],
      ["add_policy_document", { documentId: "extra-arg.md", content: "1. This must not be saved." }],
    ];

    for (const [name, args] of calls) {
      const attempt = await attemptTool(name, { ...args, ...extra }, tenantAAdmin);
      expect(attempt.failed, `${name} accepted a company/user id argument`).toBe(true);
      expectNoSentinels(attempt.body, B_DETAIL_SENTINELS, `${name} extra argument`);
    }

    // None of the rejected calls ran a handler or wrote anything.
    const memberStillThere = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_A, USER_A_MEMBER)
      .first<{ id: string }>();
    expect(memberStillThere).not.toBeNull();

    const invitations = await db
      .prepare("SELECT COUNT(*) AS total FROM invitation WHERE email = ?")
      .bind("tenancy-extra-arg@example.test")
      .first<{ total: number }>();
    expect(invitations?.total).toBe(0);

    const sideEffects = await forTenant(
      { env: testEnv, tenant: tenantAAdmin },
      async (client) => {
        const orders = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.orders",
        );
        const settings = await client.query<{ currency: string }>(
          "SELECT currency FROM public.company_settings WHERE org_id = $1",
          [ORG_A],
        );
        const policies = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.policy_documents WHERE org_id = $1",
          [ORG_A],
        );
        return {
          orders: orders.rows[0]?.n,
          currency: settings.rows[0]?.currency,
          policies: policies.rows[0]?.n,
        };
      },
    );
    expect(sideEffects).toEqual({ orders: 2, currency: SETTINGS_A.currency, policies: 1 });
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Read tools acting as company A
// ---------------------------------------------------------------------------

describe("reading as company A never returns company B's data", () => {
  it("whoami, list_my_companies and list_company_members only describe A", async () => {
    const whoami = await runTool("whoami", {}, tenantAAdmin);
    expect(whoami.isError).toBeFalsy();
    expect(whoami.structuredContent).toEqual(tenantAAdmin);
    expectNoSentinels(whoami, B_SENTINELS, "whoami");
    expectNoSentinels(whoami, C_SENTINELS, "whoami");

    const memberWhoami = await runTool("whoami", {}, tenantAMember);
    expect(memberWhoami.structuredContent).toMatchObject({
      userId: USER_A_MEMBER,
      orgId: ORG_A,
      role: "member",
    });
    expectNoSentinels(memberWhoami, B_SENTINELS, "member whoami");

    const companies = await runTool("list_my_companies", {}, tenantAAdmin);
    expect(companies.isError).toBeFalsy();
    expect(companies.structuredContent).toEqual({
      currentOrgId: ORG_A,
      companies: [
        {
          orgId: ORG_A,
          name: "Tenancy Alpha Shared",
          slug: "slug-org-tenancy-a",
          role: "admin",
        },
      ],
    });
    expectNoSentinels(companies, B_SENTINELS, "list_my_companies");
    expectNoSentinels(companies, C_SENTINELS, "list_my_companies");
    expect(textOf(companies)).toMatch(/disconnect and reconnect/i);

    const members = await runTool("list_company_members", { limit: 50 }, tenantAAdmin);
    expect(members.isError).toBeFalsy();
    expect(members._meta?.cacheScope).toBe("private");
    const memberData = members.structuredContent as {
      members: Array<{ userId: string; email: string; role: string }>;
      total: number;
      truncated: boolean;
    };
    expect(memberData.members.map((member) => member.userId)).toEqual(
      expect.arrayContaining([USER_A_ADMIN, USER_A_MEMBER]),
    );
    expect(memberData.members.map((member) => member.userId)).not.toContain(USER_B_ADMIN);
    expect(memberData.members.map((member) => member.userId)).not.toContain(USER_C_ADMIN);
    expectNoSentinels(members, B_SENTINELS, "list_company_members");
    expectNoSentinels(members, C_SENTINELS, "list_company_members");

    const memberAttempt = await expectToolError(
      "list_company_members",
      { limit: 50 },
      tenantAMember,
    );
    expect(memberAttempt).toMatch(/Forbidden \(403\)/);
    expectNoSentinels(memberAttempt, B_SENTINELS, "member list_company_members");
  });

  it("describe_schema reports only A's row counts", async () => {
    const schema = await runTool("describe_schema", {}, tenantAAdmin);
    expect(schema.isError).toBeFalsy();
    const tables = (schema.structuredContent?.tables ?? []) as Array<{
      name: string;
      rows: number | null;
    }>;
    const counts = Object.fromEntries(tables.map((table) => [table.name, table.rows]));
    expect(counts).toMatchObject({
      customers: 1,
      categories: 1,
      products: 2,
      orders: 2,
      order_items: 2,
    });
    expectNoSentinels(schema, B_SENTINELS, "describe_schema");
    expectNoSentinels(schema, C_SENTINELS, "describe_schema");
  });

  it("every named question and compare_designs stays inside A", async () => {
    const expectations: Record<
      (typeof QUESTION_NAMES)[number],
      { rowCount: number; includes: string[] }
    > = {
      monthly_revenue: { rowCount: 1, includes: ["2026-02", "30.00"] },
      revenue_by_category: { rowCount: 1, includes: ["Tenancy Alpha Category", "30.00"] },
      top_products: { rowCount: 1, includes: ["Tenancy Alpha Widget", "30.00"] },
      top_customers: {
        rowCount: 1,
        includes: ["Tenancy Alpha Buyer", "alpha-buyer@tenancy-a.test"],
      },
      orders_by_city: { rowCount: 1, includes: ["Alphaville", "30.00"] },
      average_order_value: { rowCount: 1, includes: ["30.00", "15.00"] },
      biggest_orders: { rowCount: 2, includes: ["TA-1001", "TA-1002"] },
      repeat_customers: { rowCount: 1, includes: ["Tenancy Alpha Buyer"] },
      unsold_products: { rowCount: 1, includes: ["Tenancy Alpha Unsold"] },
      price_check: { rowCount: 0, includes: [] },
    };

    for (const question of QUESTION_NAMES) {
      const result = await runTool(
        "answer_business_question",
        { question },
        tenantAAdmin,
      );
      expect(result.isError, `answer_business_question ${question}`).toBeFalsy();
      const data = result.structuredContent as { rowCount: number; rows: unknown[] };
      expect(data.rowCount, `${question} rowCount`).toBe(expectations[question].rowCount);
      expect(data.rows.length, `${question} rows`).toBe(expectations[question].rowCount);
      const text = JSON.stringify(result);
      for (const value of expectations[question].includes) {
        expect(text, `${question} should include ${value}`).toContain(value);
      }
      expectNoSentinels(result, B_SENTINELS, `answer_business_question ${question}`);
      expectNoSentinels(result, C_SENTINELS, `answer_business_question ${question}`);
    }

    for (const question of ["top_products", "top_customers", "orders_by_city"] as const) {
      const result = await runTool("compare_designs", { question }, tenantAAdmin);
      expect(result.isError, `compare_designs ${question}`).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        question,
        normalizedRows: 1,
      });
      expect((result.structuredContent?.flatRows as number) > 0).toBe(true);
      expectNoSentinels(result, B_SENTINELS, `compare_designs ${question}`);
      expectNoSentinels(result, C_SENTINELS, `compare_designs ${question}`);
    }
  }, 180_000);

  it("list_orders and get_sales_summary refuse B's ids, dates and cursors and return only A", async () => {
    const base = await runTool("list_orders", { limit: 25 }, tenantAAdmin);
    expect(base.isError).toBeFalsy();
    expect(
      (base.structuredContent as { orders: Array<{ orderId: string }> }).orders.map(
        (order) => order.orderId,
      ),
    ).toEqual(["TA-1002", "TA-1001"]);
    expectNoSentinels(base, B_SENTINELS, "list_orders A");
    expectNoSentinels(base, C_SENTINELS, "list_orders A");

    const guesses: Array<[string, Record<string, unknown>]> = [
      ["B customer id", { customer: "BC-1" }],
      ["B customer email", { customer: "bravo-buyer@tenancy-b.test" }],
      ["B product id", { product: "BP-1" }],
      ["B product name", { product: "Tenancy Bravo Bolt" }],
      ["B order dates", { from: "2026-03-01", to: "2026-03-31" }],
      [
        "guessed B cursor earlier than A",
        {
          cursor: btoa(JSON.stringify({ d: "2026-01-01", i: "TB-1001" })),
        },
      ],
      [
        "guessed B cursor later than A",
        {
          cursor: btoa(JSON.stringify({ d: "2026-03-07", i: "TB-1003" })),
        },
      ],
    ];

    for (const [label, args] of guesses) {
      const result = await runTool("list_orders", { limit: 25, ...args }, tenantAAdmin);
      expect(result.isError, `list_orders ${label}`).toBeFalsy();
      const orders = (
        result.structuredContent as { orders: Array<{ orderId: string }> }
      ).orders;
      if (label === "guessed B cursor later than A") {
        expect(orders.map((order) => order.orderId), label).toEqual([
          "TA-1002",
          "TA-1001",
        ]);
      } else {
        expect(orders, label).toEqual([]);
      }
      expectNoSentinels(result, B_SENTINELS, `list_orders ${label}`);
      expectNoSentinels(result, C_SENTINELS, `list_orders ${label}`);
    }

    for (const group of ["month", "product", "customer"] as const) {
      const summary = await runTool("get_sales_summary", { group }, tenantAAdmin);
      expect(summary.isError, `get_sales_summary ${group}`).toBeFalsy();
      const data = summary.structuredContent as { rowCount: number; rows: unknown[] };
      expect(data.rowCount, `summary ${group}`).toBe(1);
      expectNoSentinels(summary, B_SENTINELS, `get_sales_summary ${group}`);
      expectNoSentinels(summary, C_SENTINELS, `get_sales_summary ${group}`);
      expect(JSON.stringify(summary), `summary ${group} A data`).toContain(
        group === "month"
          ? "2026-02"
          : group === "product"
            ? "Tenancy Alpha Widget"
            : "Tenancy Alpha Buyer",
      );
    }
  }, 180_000);

  it("create_order refuses B's customer and products and writes nothing", async () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        "B customer",
        { customerId: "BC-1", items: [{ productId: "BP-1", quantity: 1 }] },
        /Customer "BC-1" was not found for your company/,
      ],
      [
        "A customer with B product",
        { customerId: "AC-1", items: [{ productId: "BP-1", quantity: 1 }] },
        /Product "BP-1" was not found for your company/,
      ],
      [
        "A customer with mixed A and B products",
        {
          customerId: "AC-1",
          items: [
            { productId: "AP-1", quantity: 1 },
            { productId: "BP-2", quantity: 2 },
          ],
        },
        /Product "BP-2" was not found for your company/,
      ],
      [
        "B customer and B product",
        { customerId: "BC-2", items: [{ productId: "BP-3", quantity: 1 }] },
        /Customer "BC-2" was not found for your company/,
      ],
    ];

    for (const [label, args, pattern] of cases) {
      const text = await expectToolError("create_order", args, tenantAAdmin);
      expect(text, label).toMatch(pattern);
      expect(text, label).toMatch(/No order was created/i);
      expectNoSentinels(text, B_DETAIL_SENTINELS, `create_order ${label}`);
      expectNoSentinels(text, C_SENTINELS, `create_order ${label}`);
    }

    const counts = await Promise.all([
      forTenant({ env: testEnv, tenant: tenantAAdmin }, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.orders",
        );
        return rows[0]?.n ?? -1;
      }),
      forTenant({ env: testEnv, tenant: tenantBAdmin }, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.orders",
        );
        return rows[0]?.n ?? -1;
      }),
    ]);
    expect(counts).toEqual([2, 3]);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Company tools, settings cache and membership
// ---------------------------------------------------------------------------

describe("company tools and KV stay inside company A", () => {
  it("get_company_settings reads A's row and A's KV key, never B's canary", async () => {
    await testEnv.SETTINGS_KV.put(
      `org:${ORG_B}:settings`,
      JSON.stringify(B_KV_CANARY),
    );
    await testEnv.SETTINGS_KV.put(
      `org:${ORG_C}:settings`,
      JSON.stringify(C_KV_CANARY),
    );

    const result = await runTool("get_company_settings", {}, tenantAMember);
    expect(result.isError).toBeFalsy();
    expect(result._meta?.cacheScope).toBe("private");
    expect(result.structuredContent).toEqual(SETTINGS_A);
    expectNoSentinels(result, ["BHD", "4444", "AUD", "5555", "GBP", "2222"], "A settings");
    expectNoSentinels(result, B_SENTINELS, "A settings");
    expectNoSentinels(result, C_SENTINELS, "A settings");

    // A's read wrote only A's key; B's and C's canaries are untouched.
    expect(await testEnv.SETTINGS_KV.get(`org:${ORG_A}:settings`, "json")).toEqual(
      SETTINGS_A,
    );
    expect(await testEnv.SETTINGS_KV.get(`org:${ORG_B}:settings`, "json")).toEqual(
      B_KV_CANARY,
    );
    expect(await testEnv.SETTINGS_KV.get(`org:${ORG_C}:settings`, "json")).toEqual(
      C_KV_CANARY,
    );
    expect(await testEnv.SETTINGS_KV.get("settings")).toBeNull();
    expect(tenantKey(tenantAAdmin, "settings")).toBe(`org:${ORG_A}:settings`);
    expect(tenantKey(tenantAAdmin, "settings")).not.toBe(
      tenantKey(tenantBAdmin, "settings"),
    );
  }, 120_000);

  it("update_company_settings as A changes only A's row and leaves B's and C's rows and KV keys alone", async () => {
    await testEnv.SETTINGS_KV.put(
      `org:${ORG_A}:settings`,
      JSON.stringify({ currency: "USD", fiscalYearStart: 1, salesThreshold: 0 }),
    );
    await testEnv.SETTINGS_KV.put(
      `org:${ORG_B}:settings`,
      JSON.stringify(B_KV_CANARY),
    );
    await testEnv.SETTINGS_KV.put(
      `org:${ORG_C}:settings`,
      JSON.stringify(C_KV_CANARY),
    );

    try {
      const updated = await runTool(
        "update_company_settings",
        { currency: "jpy", fiscalYearStart: 3, salesThreshold: 555 },
        tenantAAdmin,
      );
      expect(updated.isError).toBeFalsy();
      expect(updated.structuredContent).toEqual({
        currency: "JPY",
        fiscalYearStart: 3,
        salesThreshold: 555,
      });
      expect(await testEnv.SETTINGS_KV.get(`org:${ORG_A}:settings`)).toBeNull();
      expect(await testEnv.SETTINGS_KV.get(`org:${ORG_B}:settings`, "json")).toEqual(
        B_KV_CANARY,
      );
      expect(await testEnv.SETTINGS_KV.get(`org:${ORG_C}:settings`, "json")).toEqual(
        C_KV_CANARY,
      );
      expectNoSentinels(updated, ["BHD", "4444", "AUD", "5555"], "A settings update");

      const rows = await Promise.all([
        forTenant({ env: testEnv, tenant: tenantAAdmin }, async (client) => {
          const { rows } = await client.query<{
            org_id: string;
            currency: string;
            fiscal_year_start: number;
            sales_threshold: string;
            updated_by: string;
          }>(
            `SELECT org_id, currency, fiscal_year_start,
                    sales_threshold::text AS sales_threshold, updated_by
               FROM public.company_settings`,
          );
          return rows;
        }),
        forTenant({ env: testEnv, tenant: tenantBAdmin }, async (client) => {
          const { rows } = await client.query<{
            org_id: string;
            currency: string;
            fiscal_year_start: number;
            sales_threshold: string;
          }>(
            `SELECT org_id, currency, fiscal_year_start,
                    sales_threshold::text AS sales_threshold
               FROM public.company_settings`,
          );
          return rows;
        }),
        forTenant({ env: testEnv, tenant: tenantCAdmin }, async (client) => {
          const { rows } = await client.query<{
            org_id: string;
            currency: string;
            fiscal_year_start: number;
            sales_threshold: string;
          }>(
            `SELECT org_id, currency, fiscal_year_start,
                    sales_threshold::text AS sales_threshold
               FROM public.company_settings`,
          );
          return rows;
        }),
        // B's settings live only in the dedicated database, not in the shared one.
        forTenant(
          {
            env: testEnv,
            tenant: {
              ...tenantBAdmin,
              tier: "shared",
              databaseBinding: "HYPERDRIVE",
            },
          },
          async (client) => {
            const { rows } = await client.query<{ org_id: string }>(
              "SELECT org_id FROM public.company_settings WHERE org_id = $1",
              [ORG_B],
            );
            return rows;
          },
        ),
      ]);

      expect(rows[0]).toEqual([
        {
          org_id: ORG_A,
          currency: "JPY",
          fiscal_year_start: 3,
          sales_threshold: "555.00",
          updated_by: USER_A_ADMIN,
        },
      ]);
      expect(rows[1]).toEqual([
        {
          org_id: ORG_B,
          currency: SETTINGS_B.currency,
          fiscal_year_start: SETTINGS_B.fiscalYearStart,
          sales_threshold: `${SETTINGS_B.salesThreshold}.00`,
        },
      ]);
      expect(rows[2]).toEqual([
        {
          org_id: ORG_C,
          currency: SETTINGS_C.currency,
          fiscal_year_start: SETTINGS_C.fiscalYearStart,
          sales_threshold: `${SETTINGS_C.salesThreshold}.00`,
        },
      ]);
      expect(rows[3]).toEqual([]);

      const memberAttempt = await expectToolError(
        "update_company_settings",
        { currency: "CHF" },
        tenantAMember,
      );
      expect(memberAttempt).toMatch(/Forbidden \(403\)/);
      const stillJpy = await forTenant(
        { env: testEnv, tenant: tenantAAdmin },
        async (client) => {
          const { rows } = await client.query<{ currency: string }>(
            "SELECT currency FROM public.company_settings WHERE org_id = $1",
            [ORG_A],
          );
          return rows[0]?.currency;
        },
      );
      expect(stillJpy).toBe("JPY");
    } finally {
      // Put A's fixture row back so test order never matters.
      await forTenant({ env: testEnv, tenant: tenantAAdmin }, async (client) => {
        await client.query(
          `UPDATE public.company_settings
              SET currency = $2, fiscal_year_start = $3, sales_threshold = $4,
                  updated_by = $5, updated_at = now()
            WHERE org_id = $1`,
          [
            ORG_A,
            SETTINGS_A.currency,
            SETTINGS_A.fiscalYearStart,
            SETTINGS_A.salesThreshold,
            USER_A_ADMIN,
          ],
        );
      });
    }
  }, 180_000);

  it("invite_member and remove_member only touch A's membership, and removal ends access on the next call", async () => {
    const invited = await runTool(
      "invite_member",
      { email: "tenancy-invitee@example.test" },
      tenantAAdmin,
    );
    expect(invited.isError).toBeFalsy();
    const invitation = (
      invited.structuredContent as {
        invitation: { id: string; organizationId: string; email: string; acceptUrl: string };
      }
    ).invitation;
    expect(invitation.organizationId).toBe(ORG_A);
    expect(invitation.acceptUrl).toContain(
      `http://localhost:8787/accept-invitation?id=${encodeURIComponent(invitation.id)}`,
    );
    expectNoSentinels(invited, B_SENTINELS, "invite_member A");

    const storedInvitation = await db
      .prepare("SELECT organizationId FROM invitation WHERE id = ?")
      .bind(invitation.id)
      .first<{ organizationId: string }>();
    expect(storedInvitation?.organizationId).toBe(ORG_A);
    const bInvitations = await db
      .prepare("SELECT COUNT(*) AS total FROM invitation WHERE organizationId = ?")
      .bind(ORG_B)
      .first<{ total: number }>();
    expect(bInvitations?.total).toBe(0);

    const memberInvite = await expectToolError(
      "invite_member",
      { email: "tenancy-member-invite@example.test" },
      tenantAMember,
    );
    expect(memberInvite).toMatch(/Forbidden \(403\)/);
    const memberInviteCount = await db
      .prepare("SELECT COUNT(*) AS total FROM invitation WHERE email = ?")
      .bind("tenancy-member-invite@example.test")
      .first<{ total: number }>();
    expect(memberInviteCount?.total).toBe(0);

    // Trying to remove a member of B by email removes nothing: the lookup is
    // scoped to A, so B's member is "not found" and stays in B.
    const crossRemove = await expectToolError(
      "remove_member",
      { email: EMAIL_B_MEMBER },
      tenantAAdmin,
    );
    expect(crossRemove).toMatch(/No member of this company has the email address/);
    expect(crossRemove).toMatch(/Nothing was removed/);
    expectNoSentinels(crossRemove, ["Tenancy Bravo"], "remove_member B member");
    const bMember = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_B, USER_B_MEMBER)
      .first<{ id: string }>();
    expect(bMember).not.toBeNull();

    // A member cannot remove anyone, even another member of A.
    const memberRemove = await expectToolError(
      "remove_member",
      { email: EMAIL_A_REMOVED },
      tenantAMember,
    );
    expect(memberRemove).toMatch(/Forbidden \(403\)/);
    const removedBefore = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_A, USER_A_REMOVED)
      .first<{ id: string }>();
    expect(removedBefore).not.toBeNull();

    // Before removal, the removed person's token resolves for A.
    const before = await resolveTenant(testEnv, {
      sub: USER_A_REMOVED,
      org_id: ORG_A,
    });
    expect(before.ok).toBe(true);

    const removed = await runTool(
      "remove_member",
      { email: EMAIL_A_REMOVED },
      tenantAAdmin,
    );
    expect(removed.isError).toBeFalsy();
    expect(removed.structuredContent).toEqual({
      removed: {
        email: EMAIL_A_REMOVED,
        name: "Tenancy Alpha Removed",
        role: "member",
      },
      endedOwnAccess: false,
    });

    const removedAfter = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_A, USER_A_REMOVED)
      .first<{ id: string }>();
    expect(removedAfter).toBeNull();

    // The very next request with the same token is refused before any tool runs.
    const after = await resolveTenant(testEnv, {
      sub: USER_A_REMOVED,
      org_id: ORG_A,
    });
    expect(after).toMatchObject({ ok: false, status: 403 });
    if (!after.ok) expect(after.message).toMatch(/not a member/i);

    const members = await runTool("list_company_members", { limit: 50 }, tenantAAdmin);
    const memberIds = (
      members.structuredContent as { members: Array<{ userId: string }> }
    ).members.map((member) => member.userId);
    expect(memberIds).not.toContain(USER_A_REMOVED);

    // B's membership is untouched by all of A's calls.
    const bMemberAfter = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_B, USER_B_MEMBER)
      .first<{ id: string }>();
    expect(bMemberAfter).not.toBeNull();
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Resources and prompts
// ---------------------------------------------------------------------------

describe("resources and prompts expose nothing across companies", () => {
  it("lists only static UI resources and no prompts, and refuses guessed note and resource URIs", async () => {
    const identityA = identityFor(tenantAAdmin);

    for (const method of ["resources/list", "resources/templates/list"] as const) {
      const response = await rpcRaw(method, {}, identityA);
      const body = await readJsonRpc<{
        resources?: Array<{ uri: string; mimeType?: string }>;
        resourceTemplates?: unknown[];
      }>(response);
      if (!body.error) {
        if (method === "resources/list") {
          // Step 09 serves static MCP App widgets as ui:// resources. They
          // contain the same HTML for every company and carry no business data.
          expect(
            (body.result?.resources ?? []).map((resource) => resource.uri),
            `${method} resources`,
          ).toEqual([
            "ui://stockroom/orders-table.html",
            "ui://stockroom/sales-chart.html",
            "ui://stockroom/order-form.html",
          ]);
          for (const resource of body.result?.resources ?? []) {
            expect(resource.mimeType).toBe("text/html;profile=mcp-app");
          }
        }
        expect(body.result?.resourceTemplates ?? [], `${method} templates`).toEqual([]);
      }
      expectNoSentinels(body, B_SENTINELS, method);
      expectNoSentinels(body, C_SENTINELS, method);
      expect(JSON.stringify(body)).not.toContain("note://");
    }

    for (const uri of [
      "note://note_1a2b3c4d5e6f",
      "note://note_tenancy_b",
      "note://TB-1001",
      `note://${ORG_B}/settings`,
      "note://notes/1",
    ]) {
      const response = await rpcRaw("resources/read", { uri }, identityA, uri);
      const body = await readJsonRpc<{ contents?: unknown[] }>(response);
      if (!body.error) {
        expect(body.result?.contents ?? [], `resources/read ${uri}`).toEqual([]);
      }
      // A "resource not found" error may echo the URI the caller supplied.
      // Remove only that echo before checking that no company data came back.
      const withoutEcho = JSON.parse(JSON.stringify(body).replaceAll(uri, "<requested-uri>"));
      expectNoSentinels(withoutEcho, B_DETAIL_SENTINELS, `resources/read ${uri}`);
      expectNoSentinels(withoutEcho, C_SENTINELS, `resources/read ${uri}`);
    }

    const promptsResponse = await rpcRaw("prompts/list", {}, identityA);
    const promptsBody = await readJsonRpc<{ prompts?: unknown[] }>(promptsResponse);
    if (!promptsBody.error) {
      expect(promptsBody.result?.prompts ?? [], "prompts/list").toEqual([]);
    }
    expectNoSentinels(promptsBody, B_SENTINELS, "prompts/list");
    expectNoSentinels(promptsBody, C_SENTINELS, "prompts/list");

    for (const [name, args] of [
      ["summarize_notes", {}],
      ["summarize_notes", { org_id: ORG_B, organizationId: ORG_B }],
      ["read_company_b", { orgId: ORG_B }],
    ] as const) {
      const response = await rpcRaw(
        "prompts/get",
        { name, arguments: args },
        identityA,
        name,
      );
      const body = await readJsonRpc<{ messages?: unknown[] }>(response);
      if (!body.error) {
        expect(body.result?.messages ?? [], `prompts/get ${name}`).toEqual([]);
      }
      expectNoSentinels(body, B_DETAIL_SENTINELS, `prompts/get ${name}`);
      expectNoSentinels(body, C_SENTINELS, `prompts/get ${name}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Row-level security with the tenant filter removed
// ---------------------------------------------------------------------------

describe("row-level security with the WHERE clause removed", () => {
  it("returns only A's rows from every table when no WHERE clause is used", async () => {
    const result = await forTenant(
      { env: testEnv, tenant: tenantAAdmin },
      async (client) => {
        const noWhere: Record<string, Array<Record<string, unknown>>> = {};
        for (const table of TENANT_TABLES) {
          const { rows } = await client.query<Record<string, unknown>>(
            `SELECT * FROM public.${table}`,
          );
          noWhere[table] = rows;
        }
        const crossReads: Record<string, number> = {};
        for (const table of TENANT_TABLES) {
          for (const orgId of [ORG_B, ORG_C]) {
            const { rows } = await client.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM public.${table} WHERE org_id = $1`,
              [orgId],
            );
            crossReads[`${table}:${orgId}`] = rows[0]?.n ?? -1;
          }
        }
        return { noWhere, crossReads };
      },
    );

    const expectedCounts: Record<string, number> = {
      customers: 1,
      categories: 1,
      products: 2,
      orders: 2,
      order_items: 2,
      company_settings: 1,
      tenants: 1,
      policy_documents: 1,
      policy_passages: 1,
    };
    for (const table of TENANT_TABLES) {
      const rows = result.noWhere[table];
      expect(rows.length, `${table} rows with no WHERE`).toBe(expectedCounts[table]);
      for (const row of rows) {
        expect(row.org_id, `${table} row org_id`).toBe(ORG_A);
      }
      expectNoSentinels(rows, B_SENTINELS, `${table} no-WHERE rows`);
      expectNoSentinels(rows, C_SENTINELS, `${table} no-WHERE rows`);
    }
    for (const [key, count] of Object.entries(result.crossReads)) {
      expect(count, `explicit cross-company read ${key}`).toBe(0);
    }
  }, 120_000);

  it("blocks cross-company writes and applies an UPDATE without a WHERE clause only to A's rows", async () => {
    const writeResults = await forTenant(
      { env: testEnv, tenant: tenantAAdmin },
      async (client) => {
        const ordersUpdate = await client.query(
          "UPDATE public.orders SET order_id = order_id",
        );
        const settingsUpdate = await client.query(
          "UPDATE public.company_settings SET sales_threshold = sales_threshold",
        );
        const crossOrders = await client.query(
          "UPDATE public.orders SET order_id = order_id WHERE org_id = $1",
          [ORG_C],
        );
        const crossSettings = await client.query(
          "UPDATE public.company_settings SET currency = 'XXX' WHERE org_id = $1",
          [ORG_C],
        );
        return {
          ordersUpdate: ordersUpdate.rowCount,
          settingsUpdate: settingsUpdate.rowCount,
          crossOrders: crossOrders.rowCount,
          crossSettings: crossSettings.rowCount,
        };
      },
    );
    expect(writeResults).toEqual({
      ordersUpdate: 2,
      settingsUpdate: 1,
      crossOrders: 0,
      crossSettings: 0,
    });

    await expectRlsViolation(
      () =>
        forTenant({ env: testEnv, tenant: tenantAAdmin }, (client) =>
          client.query(
            "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'INTRUDER-C', 'Intruder', 'intruder@example.test', 'Nowhere')",
            [ORG_C],
          ),
        ),
      "customers insert with C's org_id",
    );
    await expectRlsViolation(
      () =>
        forTenant({ env: testEnv, tenant: tenantAAdmin }, (client) =>
          client.query(
            "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'INTRUDER-O', '2026-05-01', 'CC-1')",
            [ORG_C],
          ),
        ),
      "orders insert with C's org_id",
    );
    await expectRlsViolation(
      () =>
        forTenant({ env: testEnv, tenant: tenantAAdmin }, (client) =>
          client.query(
            "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by) VALUES ($1, 'USD', 1, 0, 'intruder')",
            [ORG_C],
          ),
        ),
      "company_settings insert with C's org_id",
    );
    // The connector cannot write its own tenant route either.
    await expectRlsViolation(
      () =>
        forTenant({ env: testEnv, tenant: tenantAAdmin }, (client) =>
          client.query(
            "UPDATE public.tenants SET tier = tier WHERE org_id = $1",
            [ORG_C],
          ),
        ),
      "tenants update as the connector",
    );
    await expectRlsViolation(
      () =>
        forTenant({ env: testEnv, tenant: tenantAAdmin }, (client) =>
          client.query(
            "INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'shared', 'HYPERDRIVE')",
            [ORG_C],
          ),
        ),
      "tenants insert as the connector",
    );

    const cAfter = await forTenant(
      { env: testEnv, tenant: tenantCAdmin },
      async (client) => {
        const orders = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.orders",
        );
        const customers = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.customers",
        );
        const settings = await client.query<{ currency: string }>(
          "SELECT currency FROM public.company_settings WHERE org_id = $1",
          [ORG_C],
        );
        return {
          orders: orders.rows[0]?.n,
          customers: customers.rows[0]?.n,
          currency: settings.rows[0]?.currency,
        };
      },
    );
    expect(cAfter).toEqual({ orders: 3, customers: 2, currency: SETTINGS_C.currency });
  }, 120_000);

  it("strips a tool query's tenant WHERE clause and proves the static check and RLS both catch it", async () => {
    const planted = {
      name: "planted:no-org-filter",
      sql: "SELECT order_id FROM public.orders",
    };
    const withoutTenantFilter = LIST_ORDERS_SQL.replace(
      "WHERE o.org_id = $1",
      "WHERE true",
    );
    // The static check names the real query first if its tenant filter is
    // ever removed from src/sales.ts.
    expect(
      TENANT_SCOPED_QUERIES.filter(({ sql }) => !hasOuterTenantFilter(sql)).map(
        ({ name }) => name,
      ),
    ).toEqual([]);
    expect(hasOuterTenantFilter(LIST_ORDERS_SQL)).toBe(true);
    expect(withoutTenantFilter).not.toBe(LIST_ORDERS_SQL);
    expect(hasOuterTenantFilter(withoutTenantFilter)).toBe(false);
    expect(
      [...TENANT_SCOPED_QUERIES, planted]
        .filter(({ sql }) => !hasOuterTenantFilter(sql))
        .map(({ name }) => name),
    ).toContain(planted.name);

    // Run list_orders' query with its outer tenant filter removed, passing C's
    // org id as $1 (which the query only uses in its product subquery). RLS on
    // the transaction's tenant A is the only thing keeping C's orders out.
    const stripped = await forTenant(
      { env: testEnv, tenant: tenantAAdmin },
      async (client) => {
        const orders = await client.query<{ order_id: string }>(
          withoutTenantFilter,
          [ORG_C, null, null, null, null, null, null, 25],
        );
        // Even with C's org id as $1, RLS keeps the query's rows and the
        // counts query inside A: passing C's id sees no rows at all, and A's
        // id sees only A's counts, never C's (C has 2 customers and 3 orders).
        const wrongOrgCounts = await client.query<Record<string, number>>(
          DESCRIBE_SCHEMA_COUNTS_SQL,
          [ORG_C],
        );
        const ownCounts = await client.query<Record<string, number>>(
          DESCRIBE_SCHEMA_COUNTS_SQL,
          [ORG_A],
        );
        return {
          orders: orders.rows,
          wrongOrgCounts: wrongOrgCounts.rows[0],
          ownCounts: ownCounts.rows[0],
        };
      },
    );

    expect(stripped.orders.map((row) => row.order_id)).toEqual([
      "TA-1002",
      "TA-1001",
    ]);
    expect(stripped.wrongOrgCounts).toMatchObject({
      customers: 0,
      categories: 0,
      products: 0,
      orders: 0,
      order_items: 0,
    });
    expect(stripped.ownCounts).toMatchObject({
      customers: 1,
      categories: 1,
      products: 2,
      orders: 2,
      order_items: 2,
    });
    expectNoSentinels(stripped.orders, C_SENTINELS, "stripped list_orders");
    expectNoSentinels(stripped.orders, B_SENTINELS, "stripped list_orders");
  }, 120_000);
});
