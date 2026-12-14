import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { getAuth } from "../src/auth";
import { fetchMcpAs, type McpIdentity } from "../src/index";
import { resolveTenant } from "../src/tenant";

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

// Tool tests run with an identity that has already passed token verification.
// The auth layer itself is covered by the "OAuth protection" block at the end,
// which goes through the Worker and its token check.
const TEST_TENANT = {
  userId: "user_test",
  orgId: "org_test",
  role: "member" as const,
};

const TEST_AUTH: McpIdentity = {
  token: "test-access-token",
  clientId: "vitest",
  scopes: ["mcp:tools"],
  tenant: TEST_TENANT,
};

// Each test run gets an empty D1 database, so build the auth schema first with
// the same migration code `npx auth generate` and `cf d1 migrations apply` use.
beforeAll(async () => {
  const auth = await getAuth(env as Parameters<typeof getAuth>[0]);
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
});

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type ToolListing = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: { required?: string[]; properties?: Record<string, unknown> };
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
};

type JsonRpcResponse<T = ToolResult> = {
  id?: number;
  result?: T;
  error?: { code: number; message: string };
};

type ResourceListing = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type TemplateListing = {
  name: string;
  uriTemplate: string;
};

type ReadResourceResult = {
  contents: Array<{ uri: string; mimeType?: string; text?: string }>;
};

type PromptListing = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
};

type GetPromptResult = {
  description?: string;
  messages: Array<{ role: string; content: { type: string; text?: string } }>;
};

function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  identity: McpIdentity = TEST_AUTH,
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
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    identity,
  );
}

async function readJsonRpc<T = ToolResult>(response: Response): Promise<JsonRpcResponse<T>> {
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"));
    const lastData = dataLines.at(-1);

    if (!lastData) {
      throw new Error("No SSE data event in response");
    }

    return JSON.parse(lastData.slice("data:".length).trim()) as JsonRpcResponse<T>;
  }

  return (await response.json()) as JsonRpcResponse<T>;
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  identity: McpIdentity = TEST_AUTH,
): Promise<ToolResult> {
  const response = await callTool(name, args, id, identity);

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.clone().text()}`);
  }

  const body = await readJsonRpc(response);

  if (body.error) {
    throw new Error(`JSON-RPC ${body.error.code}: ${body.error.message}`);
  }

  if (!body.result) {
    throw new Error("Missing tool result");
  }

  return body.result;
}

// Generic JSON-RPC call for resources and prompts. Tool calls keep using
// callTool, which also sends the Mcp-Name header the router needs. The
// 2026-07-28 router checks that header against the body: tools/call and
// prompts/get name the tool or prompt, resources/read names the URI.
function callRpc(
  method: string,
  params: Record<string, unknown>,
  id: number,
  name?: string,
  identity: McpIdentity = TEST_AUTH,
) {
  return fetchMcpAs(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    identity,
  );
}

async function runRpc<T = ToolResult>(
  method: string,
  params: Record<string, unknown>,
  id: number,
  name?: string,
  identity: McpIdentity = TEST_AUTH,
): Promise<JsonRpcResponse<T>> {
  const response = await callRpc(method, params, id, name, identity);

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.clone().text()}`);
  }

  return readJsonRpc<T>(response);
}

function noteId(result: ToolResult): string {
  const id = result.structuredContent?.id;
  if (typeof id !== "string") {
    throw new Error("Tool result has no id");
  }
  return id;
}

function listedNotes(result: ToolResult): Array<{ id: string; title: string }> {
  const notes = result.structuredContent?.notes;
  if (!Array.isArray(notes)) {
    throw new Error("Tool result has no notes");
  }
  return notes as Array<{ id: string; title: string }>;
}

// Every tool must return a short text summary for models that read `content`,
// plus structuredContent for clients that render data.
function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

function promptText(result?: GetPromptResult): string {
  return (result?.messages ?? [])
    .map((message) =>
      message.content.type === "text" ? (message.content.text ?? "") : "",
    )
    .join("\n");
}

function expectTextAndStructured(result: ToolResult) {
  expect(textOf(result).trim().length).toBeGreaterThan(0);
  expect(result.structuredContent).toBeTypeOf("object");
  expect(result.structuredContent).not.toBeNull();
}

async function listTools(): Promise<ToolListing[]> {
  const response = await fetchMcpAs(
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
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    TEST_AUTH,
  );

  const body = (await readJsonRpc(response)) as unknown as {
    result?: { tools?: ToolListing[] };
    error?: { code: number; message: string };
  };

  if (body.error) {
    throw new Error(`JSON-RPC ${body.error.code}: ${body.error.message}`);
  }

  return body.result?.tools ?? [];
}

describe("notes toolset", () => {
  it("advertises six tools with titles, schemas and annotations", async () => {
    const tools = await listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
      "whoami",
    ]);

    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    for (const name of [
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
      "whoami",
      "list_company_members",
    ]) {
      expect(byName[name].title).toBeTruthy();
      expect(byName[name].description?.length ?? 0).toBeGreaterThan(20);
      expect(byName[name].outputSchema).toBeTruthy();
    }

    expect(byName.list_notes.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_note.annotations?.readOnlyHint).toBe(true);
    expect(byName.whoami.annotations?.readOnlyHint).toBe(true);
    expect(byName.list_company_members.annotations?.readOnlyHint).toBe(true);
    expect(byName.create_note.annotations?.readOnlyHint).toBe(false);
    expect(byName.create_note.annotations?.destructiveHint).toBe(false);
    expect(byName.delete_note.annotations?.readOnlyHint).toBe(false);
    expect(byName.delete_note.annotations?.destructiveHint).toBe(true);
    expect(byName.get_note.inputSchema?.required).toContain("id");
  });

  it("creates, lists, reads and deletes a note", async () => {
    const title = `CRUD note ${Date.now()}`;
    const body = "Body text for the CRUD test.";

    const created = await runTool("create_note", { title, body }, 1);
    expectTextAndStructured(created);
    const id = noteId(created);
    expect(id).toMatch(/^note_[0-9a-f]{12}$/);

    const listed = await runTool("list_notes", { limit: 50 }, 2);
    expectTextAndStructured(listed);
    expect(listedNotes(listed).some((note) => note.id === id && note.title === title)).toBe(
      true,
    );

    const fetched = await runTool("get_note", { id }, 3);
    expectTextAndStructured(fetched);
    expect(fetched.structuredContent?.body).toBe(body);

    const deleted = await runTool("delete_note", { id }, 4);
    expectTextAndStructured(deleted);
    expect(deleted.structuredContent?.deleted).toBe(true);

    const missing = await runTool("get_note", { id }, 5);
    expect(missing.isError).toBe(true);
    // Even a recoverable error carries a text explanation for the model.
    expect(textOf(missing)).toContain("list_notes");
  });

  it("returns recoverable errors for unknown ids and invalid input", async () => {
    const unknown = "note_000000000000";

    const missingGet = await runTool("get_note", { id: unknown }, 1);
    expect(missingGet.isError).toBe(true);
    expect(textOf(missingGet)).toContain(unknown);
    expect(textOf(missingGet)).toContain("list_notes");

    const missingDelete = await runTool("delete_note", { id: unknown }, 2);
    expect(missingDelete.isError).toBe(true);
    expect(textOf(missingDelete)).toContain("list_notes");

    // A mistyped id fails schema validation, and the message says what an id looks like.
    const badId = await runTool("get_note", { id: "hello" }, 3);
    expect(badId.isError).toBe(true);
    expect(textOf(badId)).toContain("note_1a2b3c4d5e6f");

    const blankTitle = await runTool(
      "create_note",
      { title: "   ", body: "A body" },
      4,
    );
    expect(blankTitle.isError).toBe(true);
    expect(textOf(blankTitle)).toContain("title");

    const badLimit = await runTool("list_notes", { limit: 0 }, 5);
    expect(badLimit.isError).toBe(true);
    expect(textOf(badLimit)).toContain("at least 1");
  });

  it("keeps 20 concurrent creates isolated", async () => {
    const run = Date.now();
    const titles = Array.from(
      { length: 20 },
      (_, index) => `Concurrent ${index + 1} ${run}`,
    );

    const created = await Promise.all(
      titles.map((title, index) =>
        runTool("create_note", { title, body: `Body ${index + 1}` }, index + 1),
      ),
    );

    const ids = created.map(noteId);
    expect(new Set(ids).size).toBe(20);

    for (const result of created) {
      expect(result.isError).toBeUndefined();
    }

    const listed = await runTool("list_notes", { limit: 50 }, 100);
    const listedIds = new Set(listedNotes(listed).map((note) => note.id));

    for (const id of ids) {
      expect(listedIds.has(id)).toBe(true);
    }

    await Promise.all(ids.map((id, index) => runTool("delete_note", { id }, 200 + index)));
  });

  it("lists notes as note:// resources and reads one back", async () => {
    const title = `Resource note ${Date.now()}`;
    const body = "Body text for the resource test.";
    const uriOf = (id: string) => `note://${id}`;

    const created = await runTool("create_note", { title, body }, 1);
    const id = noteId(created);
    const uri = uriOf(id);

    const templates = await runRpc<{ resourceTemplates?: TemplateListing[] }>(
      "resources/templates/list",
      {},
      2,
    );
    expect(templates.error).toBeUndefined();
    expect(templates.result?.resourceTemplates?.map((t) => t.uriTemplate)).toContain(
      "note://{id}",
    );

    const list = await runRpc<{ resources?: ResourceListing[] }>("resources/list", {}, 3);
    expect(list.error).toBeUndefined();
    const listing = list.result?.resources?.find((resource) => resource.uri === uri);
    expect(listing).toBeTruthy();
    expect(listing?.name).toBe(title);
    expect(listing?.mimeType).toBe("text/plain");

    const read = await runRpc<ReadResourceResult>("resources/read", { uri }, 4, uri);
    expect(read.error).toBeUndefined();
    const text = read.result?.contents[0]?.text ?? "";
    expect(text).toContain(title);
    expect(text).toContain(body);

    await runTool("delete_note", { id }, 5);

    const afterDelete = await runRpc<{ resources?: ResourceListing[] }>(
      "resources/list",
      {},
      6,
    );
    expect(afterDelete.result?.resources?.some((resource) => resource.uri === uri)).toBe(
      false,
    );

    const missing = await runRpc("resources/read", { uri }, 7, uri);
    expect(missing.error?.code).toBe(-32602);
  });

  it("rejects a malformed resource URI without reading notes", async () => {
    const uri = "note://not-a-note";
    const malformed = await runRpc("resources/read", { uri }, 1, uri);
    expect(malformed.error?.code).toBe(-32602);
  });

  it("offers summarize_notes with an optional tag", async () => {
    const listed = await runRpc<{ prompts?: PromptListing[] }>("prompts/list", {}, 1);
    expect(listed.error).toBeUndefined();

    const prompt = listed.result?.prompts?.find(
      (entry) => entry.name === "summarize_notes",
    );
    expect(prompt).toBeTruthy();
    expect(prompt?.description?.length ?? 0).toBeGreaterThan(20);
    expect(prompt?.arguments?.map((argument) => argument.name)).toEqual(["tag"]);
    expect(prompt?.arguments?.[0]?.required).toBe(false);

    const plain = await runRpc<GetPromptResult>(
      "prompts/get",
      { name: "summarize_notes" },
      2,
      "summarize_notes",
    );
    expect(plain.error).toBeUndefined();
    expect(plain.result?.messages).toHaveLength(1);
    expect(plain.result?.messages[0]?.role).toBe("user");

    const plainText = promptText(plain.result);
    expect(plainText).toContain("list_notes");
    expect(plainText).toContain("get_note");
    expect(plainText).toContain("note://");
    expect(plainText).not.toContain("pricing");

    const tagged = await runRpc<GetPromptResult>(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "pricing" } },
      3,
      "summarize_notes",
    );
    expect(tagged.error).toBeUndefined();
    expect(promptText(tagged.result)).toContain("pricing");
  });
});

describe("per-user note isolation", () => {
  // Two people in the same company are the hard case: the company prefix is
  // identical, so only the user part of the key keeps them apart.
  const alice: McpIdentity = {
    ...TEST_AUTH,
    tenant: { userId: "user_alice", orgId: "org_shared", role: "member" },
  };
  const bob: McpIdentity = {
    ...TEST_AUTH,
    tenant: { userId: "user_bob", orgId: "org_shared", role: "member" },
  };

  it("keeps one user's note out of another user's tools and resources", async () => {
    const created = await runTool(
      "create_note",
      { title: "Alice private note", body: "Only Alice should read this." },
      1,
      alice,
    );
    expectTextAndStructured(created);
    const id = noteId(created);

    // Alice can read her own note.
    const alicesRead = await runTool("get_note", { id }, 2, alice);
    expect(alicesRead.isError).toBeFalsy();
    expect(alicesRead.structuredContent?.body).toBe("Only Alice should read this.");

    // Bob, in the same company, cannot: to him the id simply does not exist.
    const bobsRead = await runTool("get_note", { id }, 3, bob);
    expect(bobsRead.isError).toBe(true);
    expect(textOf(bobsRead)).toContain(id);
    expect(textOf(bobsRead)).toContain("list_notes");

    // Nor does it appear in his list, and a guessed id cannot be deleted.
    const bobsList = await runTool("list_notes", { limit: 50 }, 4, bob);
    expect(listedNotes(bobsList).some((note) => note.id === id)).toBe(false);

    const bobsDelete = await runTool("delete_note", { id }, 5, bob);
    expect(bobsDelete.isError).toBe(true);

    // The note survived Bob's attempt and is still Alice's.
    const alicesSecondRead = await runTool("get_note", { id }, 6, alice);
    expect(alicesSecondRead.isError).toBeFalsy();
    expect(alicesSecondRead.structuredContent?.body).toBe("Only Alice should read this.");

    // A note resource is scoped the same way.
    const bobsResource = await callRpc(
      "resources/read",
      { uri: `note://${id}` },
      7,
      `note://${id}`,
      bob,
    );
    expect(bobsResource.status).toBe(200);
    const resourceBody = await readJsonRpc(bobsResource);
    expect(resourceBody.error).toBeTruthy();

    await runTool("delete_note", { id }, 8, alice);
  });
});

describe("list_company_members", () => {
  const orgId = "org_members_test";
  const admin: McpIdentity = {
    ...TEST_AUTH,
    tenant: { userId: "user_admin", orgId, role: "admin" },
  };
  const member: McpIdentity = {
    ...TEST_AUTH,
    tenant: { userId: "user_member", orgId, role: "member" },
  };

  beforeAll(async () => {
    const now = new Date().toISOString();
    const people = [
      { id: "user_admin", name: "Ada Admin", email: "ada@example.com", role: "admin" },
      { id: "user_member", name: "Mo Member", email: "mo@example.com", role: "member" },
    ];

    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        "INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      ).bind(orgId, "Members Test Co", "members-test-co", now),
      ...people.flatMap((person) => [
        env.AUTH_DB.prepare(
          "INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
        ).bind(person.id, person.name, person.email, 0, now, now),
        env.AUTH_DB.prepare(
          "INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
        ).bind(`member_${person.id}`, orgId, person.id, person.role, now),
      ]),
    ]);
  });

  it("returns a clear forbidden error for a member", async () => {
    const result = await runTool("list_company_members", {}, 1, member);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("403");
    expect(textOf(result)).toContain("admin");
    // The refusal must not leak the company's people.
    expect(result.structuredContent).toBeUndefined();
  });

  it("lists the company's members for an admin", async () => {
    const result = await runTool("list_company_members", {}, 2, admin);

    expect(result.isError).toBeFalsy();
    expectTextAndStructured(result);
    const members = result.structuredContent?.members as Array<{
      userId: string;
      role: string;
    }>;
    expect(members.map((m) => m.userId).sort()).toEqual(["user_admin", "user_member"]);
    expect(members.find((m) => m.userId === "user_admin")?.role).toBe("admin");
    expect(result.structuredContent?.total).toBe(2);
    expect(result.structuredContent?.truncated).toBe(false);
  });
});

describe("identity in tool handlers", () => {
  it("reports the user, company and role resolved for the request", async () => {
    const result = await runTool("whoami", {}, 1);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(TEST_TENANT);
    expect(textOf(result)).toContain(TEST_TENANT.userId);
    expect(textOf(result)).toContain(TEST_TENANT.orgId);
    expect(textOf(result)).toContain("member");
  });
});

describe("tenant context", () => {
  const userId = "user_tenant_ctx";
  const orgId = "org_tenant_ctx";

  async function seedMembership(role: string) {
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        "INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(userId, "Tenant Test", "tenant@example.com", 0, new Date().toISOString(), new Date().toISOString()),
      env.AUTH_DB.prepare(
        "INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      ).bind(orgId, "Tenant Test Co", "tenant-test-co", new Date().toISOString()),
      env.AUTH_DB.prepare(
        "INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      ).bind("member_tenant_ctx", orgId, userId, role, new Date().toISOString()),
    ]);
  }

  it("reads the role from the membership table, not the token", async () => {
    // The token can claim anything; the database decides.
    const claims = { sub: userId, org_id: orgId, role: "admin" };

    await seedMembership("member");
    const asMember = await resolveTenant(env.AUTH_DB, claims);
    expect(asMember).toEqual({
      ok: true,
      tenant: { userId, orgId, role: "member" },
    });

    // A promotion applies on the next request, with the same token.
    await env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE id = ?")
      .bind("admin", "member_tenant_ctx")
      .run();
    const asAdmin = await resolveTenant(env.AUTH_DB, claims);
    expect(asAdmin).toEqual({
      ok: true,
      tenant: { userId, orgId, role: "admin" },
    });
  });

  it("refuses a token for a company the user has been removed from", async () => {
    await seedMembership("member");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE id = ?").bind("member_tenant_ctx").run();

    const result = await resolveTenant(env.AUTH_DB, { sub: userId, org_id: orgId });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.message).toContain("not a member");
    }
  });

  it("refuses a token that is not bound to a company", async () => {
    const result = await resolveTenant(env.AUTH_DB, { sub: userId });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.message).toContain("not bound to a company");
    }
  });
});

describe("OAuth protection", () => {
  it("rejects an MCP request with no access token", async () => {
    const response = await exports.default.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("resource_metadata");

    // The challenge must point at metadata the client can actually fetch.
    const url = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
    expect(url).toBeTruthy();

    const metadataUrl = new URL(url!);
    const metadata = await exports.default.fetch(metadataUrl.toString(), {
      headers: { Host: metadataUrl.host },
    });
    expect(metadata.status).toBe(200);
  });

  it("answers MCP browser preflight requests without requiring a token", async () => {
    const response = await exports.default.fetch(MCP_URL, {
      method: "OPTIONS",
      headers: {
        Host: "localhost",
        Origin: "https://claude.ai",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,mcp-protocol-version",
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
    expect(response.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  it("rejects a request with a bogus access token", async () => {
    const response = await exports.default.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer not-a-real-token",
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(response.status).toBe(401);
  });

  it("serves RFC 9728 protected resource metadata without a token", async () => {
    const response = await exports.default.fetch(
      "http://localhost/.well-known/oauth-protected-resource",
      { headers: { Host: "localhost" } },
    );

    expect(response.status).toBe(200);
    const metadata = await response.json<{ resource: string; authorization_servers: string[] }>();
    expect(metadata.resource).toBe("http://localhost:8787/mcp");
    expect(metadata.authorization_servers.length).toBeGreaterThan(0);
  });
});
