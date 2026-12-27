import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { getAuth, type AuthEnv } from "../src/auth";
import { forTenant } from "../src/db";
import { fetchMcpAs, type McpIdentity } from "../src/index";
import { DEFAULT_TENANT_ROUTE, parseTenantRoute } from "../src/tenant-router";
import {
  resolveTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type TenantContext,
  type TenantResolveEnv,
} from "../src/tenant";

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const authEnv = env as unknown as AuthEnv;
const db = authEnv.AUTH_DB;
const testEnv = env as unknown as TenantResolveEnv & {
  TENANT_TEST_OWNER_URL?: string;
};
const sharedOwnerUrl = testEnv.TENANT_TEST_OWNER_URL || undefined;

// Each run gets an empty D1 database, so build the auth schema first with the
// same migration code `cf d1 migrations apply` uses.
beforeAll(async () => {
  const auth = await getAuth(authEnv);
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
});

const NOW = Date.now();

async function seedCompany(options: {
  orgId: string;
  userId: string;
  role: "admin" | "member";
}) {
  const { orgId, userId, role } = options;
  await db.batch([
    db
      .prepare(
        `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .bind(userId, `Test ${userId}`, `${userId}@example.test`, NOW, NOW),
    db
      .prepare(
        `INSERT INTO organization (id, name, slug, createdAt)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(orgId, `Company ${orgId}`, `slug-${orgId}`, NOW),
    db
      .prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(`member-${orgId}-${userId}`, orgId, userId, role, NOW),
  ]);
}

// `public.tenants` lives in the shared Neon database and the connector role
// may only SELECT its own row (it cannot change its route), so test setup for
// dedicated routes writes as the owner with DATABASE_URL from .dev.vars.
const routedOrgs: string[] = [];

async function withSharedOwner<T>(run: (client: Client) => Promise<T>): Promise<T> {
  if (!sharedOwnerUrl) {
    throw new Error(
      "DATABASE_URL is not set. Run `npm test` (it loads .dev.vars) so the suite can set up tenant routes.",
    );
  }
  const client = new Client({
    connectionString: sharedOwnerUrl,
    connectionTimeoutMillis: 15_000,
    query_timeout: 15_000,
  });
  // pg reports the socket closing during client.end() as an error event in
  // Workers; the test closes the client itself, so ignore that event.
  client.on("error", () => {});
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function setTenantRoute(
  orgId: string,
  tier: "shared" | "dedicated",
  databaseBinding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE",
) {
  routedOrgs.push(orgId);
  await withSharedOwner(async (client) => {
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE
         SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
      [orgId, tier, databaseBinding],
    );
  });
}

afterAll(async () => {
  if (routedOrgs.length === 0) return;
  await withSharedOwner(async (client) => {
    await client.query("DELETE FROM public.tenants WHERE org_id = ANY($1::text[])", [
      routedOrgs,
    ]);
  });
});

function identityFor(tenant: TenantContext): McpIdentity {
  return {
    token: "test-access-token",
    clientId: "vitest",
    scopes: ["mcp:tools"],
    tenant,
  };
}

type ToolResult = {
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

function listTools(identity: McpIdentity) {
  return fetchMcpAs(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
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

describe("tenant module helpers", () => {
  const companyA: TenantContext = {
    userId: "user_a",
    orgId: "org_a",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const companyB: TenantContext = {
    userId: "user_b",
    orgId: "org_b",
    role: "member",
    tier: "dedicated",
    databaseBinding: "HYPERDRIVE_ENTERPRISE",
  };

  it("builds KV keys that always start with the verified company", () => {
    expect(tenantKey(companyA, "settings")).toBe("org:org_a:settings");
    expect(tenantKey(companyA, "draft", "order-1")).toBe("org:org_a:draft:order-1");
    expect(tenantKey(companyA, "settings")).not.toBe(tenantKey(companyB, "settings"));
  });

  it("refuses key parts and companies that would make a key ambiguous", () => {
    expect(() => tenantKey(companyA)).toThrow(/at least one key part/);
    expect(() => tenantKey(companyA, "")).toThrow(/non-empty/);
    expect(() => tenantKey(companyA, "draft", "a:b")).toThrow(/cannot contain ":"/);
    expect(() => tenantKey({ ...companyA, orgId: "org:evil" }, "settings")).toThrow(
      /cannot contain ":"/,
    );
  });

  it("names per-user and company-wide Durable Objects from verified ids", () => {
    expect(tenantObjectName(companyA)).toBe("org:org_a:user:user_a");
    expect(tenantObjectName(companyA, "company")).toBe("org:org_a");
    expect(tenantObjectName(companyA)).not.toBe(tenantObjectName(companyB));
    expect(tenantObjectName({ ...companyA, userId: "user_c" })).toBe(
      "org:org_a:user:user_c",
    );
    expect(() =>
      tenantObjectName(companyA, "tool-input" as unknown as "user"),
    ).toThrow(/Unknown tenant object scope/);
  });

  it("builds a tenant envelope for later background work", () => {
    expect(tenantEnvelope(companyA, "req-123")).toEqual({
      orgId: "org_a",
      userId: "user_a",
      requestId: "req-123",
    });

    const generated = tenantEnvelope(companyA);
    expect(generated.orgId).toBe("org_a");
    expect(generated.userId).toBe("user_a");
    expect(generated.requestId.length).toBeGreaterThan(0);
    expect(tenantEnvelope(companyA).requestId).not.toBe(generated.requestId);
    expect(() => tenantEnvelope(companyA, "")).toThrow(/requestId must be a non-empty string/);
  });
});

describe("tenant resolution on every request", () => {
  it("refuses a removed member's token on the next request", async () => {
    await seedCompany({ orgId: "org_removed", userId: "user_removed", role: "member" });
    const claims = { sub: "user_removed", org_id: "org_removed" };

    const before = await resolveTenant(testEnv, claims);
    expect(before.ok).toBe(true);

    await db
      .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
      .bind("org_removed", "user_removed")
      .run();

    const after = await resolveTenant(testEnv, claims);
    expect(after).toMatchObject({ ok: false, status: 403 });
    if (!after.ok) expect(after.message).toMatch(/not a member/i);
  });

  it("demotes an admin on the next call and the admin tool refuses a member", async () => {
    await seedCompany({ orgId: "org_demote", userId: "user_demote", role: "admin" });
    const claims = { sub: "user_demote", org_id: "org_demote" };

    const asAdmin = await resolveTenant(testEnv, claims);
    expect(asAdmin.ok).toBe(true);
    if (!asAdmin.ok) return;
    expect(asAdmin.tenant.role).toBe("admin");

    const adminResponse = await callToolRaw(
      "list_company_members",
      { limit: 50 },
      identityFor(asAdmin.tenant),
    );
    const adminBody = await readJsonRpc<ToolResult>(adminResponse);
    expect(adminBody.error).toBeUndefined();
    expect(adminBody.result?.isError).toBeFalsy();
    expect(
      (adminBody.result?.structuredContent?.members as Array<{ userId: string }>).map(
        (member) => member.userId,
      ),
    ).toContain("user_demote");

    await db
      .prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?")
      .bind("member", "org_demote", "user_demote")
      .run();

    const asMember = await resolveTenant(testEnv, claims);
    expect(asMember.ok).toBe(true);
    if (!asMember.ok) return;
    expect(asMember.tenant.role).toBe("member");

    const memberResponse = await callToolRaw(
      "list_company_members",
      { limit: 50 },
      identityFor(asMember.tenant),
    );
    const memberBody = await readJsonRpc<ToolResult>(memberResponse);
    expect(memberBody.error).toBeUndefined();
    expect(memberBody.result?.isError).toBe(true);
    const text = (memberBody.result?.content ?? [])
      .map((block) => block.text ?? "")
      .join("\n");
    expect(text).toMatch(/Forbidden \(403\)/);
  });

  it("resolves tier and binding from the tenants table and defaults to shared", async () => {
    await seedCompany({ orgId: "org_dedicated", userId: "user_dedicated", role: "member" });
    await setTenantRoute("org_dedicated", "dedicated", "HYPERDRIVE_ENTERPRISE");
    await seedCompany({ orgId: "org_shared", userId: "user_shared", role: "member" });
    await seedCompany({
      orgId: "org_shared_explicit",
      userId: "user_shared_explicit",
      role: "member",
    });
    await setTenantRoute("org_shared_explicit", "shared", "HYPERDRIVE");

    const dedicated = await resolveTenant(testEnv, {
      sub: "user_dedicated",
      org_id: "org_dedicated",
    });
    expect(dedicated.ok && dedicated.tenant.tier).toBe("dedicated");
    expect(dedicated.ok && dedicated.tenant.databaseBinding).toBe("HYPERDRIVE_ENTERPRISE");

    const shared = await resolveTenant(testEnv, { sub: "user_shared", org_id: "org_shared" });
    expect(shared.ok && shared.tenant.tier).toBe("shared");
    expect(shared.ok && shared.tenant.databaseBinding).toBe("HYPERDRIVE");

    const explicit = await resolveTenant(testEnv, {
      sub: "user_shared_explicit",
      org_id: "org_shared_explicit",
    });
    expect(explicit.ok && explicit.tenant.tier).toBe("shared");
    expect(explicit.ok && explicit.tenant.databaseBinding).toBe("HYPERDRIVE");
  });

  it("refuses a token with no company or no user", async () => {
    const noOrg = await resolveTenant(testEnv, { sub: "user_x" });
    expect(noOrg).toMatchObject({ ok: false, status: 403 });

    const noUser = await resolveTenant(testEnv, { org_id: "org_a" });
    expect(noUser).toMatchObject({ ok: false, status: 401 });
  });
});

describe("tenant router", () => {
  const base = {
    userId: "user_router",
    orgId: "org_router",
    role: "member" as const,
  };

  it("opens the shared database for a shared tenant and its own database for a dedicated tenant", async () => {
    const databaseName = (tenant: TenantContext) =>
      forTenant({ env: testEnv, tenant }, async (client) => {
        const { rows } = await client.query<{ name: string }>(
          "SELECT current_database() AS name",
        );
        return rows[0]?.name;
      });

    const shared = await databaseName({
      ...base,
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
    const dedicated = await databaseName({
      ...base,
      tier: "dedicated",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });

    expect(shared).toBe("neondb");
    expect(dedicated).toBe("stockroom_enterprise");
    expect(dedicated).not.toBe(shared);
  });

  it("defaults a missing tenants row to shared and refuses a route whose tier and binding disagree", () => {
    const routeError = (row: { tier: string; database_binding: string }) => {
      try {
        return parseTenantRoute(row);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };

    expect(parseTenantRoute(null)).toEqual(DEFAULT_TENANT_ROUTE);
    expect(
      parseTenantRoute({ tier: "dedicated", database_binding: "HYPERDRIVE_ENTERPRISE" }),
    ).toEqual({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
    expect(
      routeError({ tier: "shared", database_binding: "HYPERDRIVE_ENTERPRISE" }),
    ).toMatch(/disagree/);
    expect(routeError({ tier: "dedicated", database_binding: "HYPERDRIVE" })).toMatch(
      /disagree/,
    );
    expect(routeError({ tier: "other", database_binding: "HYPERDRIVE" })).toMatch(
      /unrecognised/,
    );
    expect(routeError({ tier: "shared", database_binding: "HYPERDRIVE_OTHER" })).toMatch(
      /unrecognised/,
    );
  });
});

describe("tools never take a company or user id", () => {
  const caller: TenantContext = {
    userId: "user_caller",
    orgId: "org_caller",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  it("exposes no org or user id property in any tool input schema", async () => {
    const response = await listTools(identityFor(caller));
    const body = await readJsonRpc<{ tools: ToolListing[] }>(response);
    const tools = body.result?.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(8);

    const forbidden = [
      "org_id",
      "orgId",
      "organizationId",
      "user_id",
      "userId",
      "tenant_id",
      "tenantId",
      "company_id",
      "companyId",
    ];

    for (const tool of tools) {
      const names = [...collectPropertyNames(tool.inputSchema)];
      for (const name of names) {
        expect(forbidden).not.toContain(name);
      }
    }
  });

  it("refuses a tool argument that names another company", async () => {
    const response = await callToolRaw(
      "whoami",
      {
        org_id: "org_victim",
        orgId: "org_victim",
        user_id: "user_victim",
        userId: "user_victim",
      },
      identityFor(caller),
    );
    const body = await readJsonRpc<ToolResult>(response);
    const result = body.result;

    // The strict input schema refuses the extra keys with an error.
    expect(Boolean(body.error) || result?.isError === true).toBe(true);
    expect(JSON.stringify(body)).not.toContain("org_victim");
    expect(JSON.stringify(body)).not.toContain("user_victim");
  });
});
