import { env as workerEnv } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { formatVectorLiteral } from "../src/embedding-format";
import { fetchMcpAs, type McpIdentity } from "../src/index";
import { SIMILARITY_THRESHOLD } from "../src/retrieval-config";
import type { RetrievalEnv } from "../src/retrieval";
import { testEmbedOne } from "../src/test-embedder";

// Retrieval tools against the real Neon dev database, with the deterministic
// test embedder selected by vitest.config.ts (EMBEDDING_PROVIDER=test). Each
// run uses its own temporary org ids and removes its rows afterwards, so the
// demo company and other test suites are untouched.

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ORG_A = "org_retrieval_alpha";
const ORG_B = "org_retrieval_bravo";

const testEnv = workerEnv as unknown as RetrievalEnv;

type Role = "admin" | "member";
type Tenant = NonNullable<McpIdentity["tenant"]>;

function identityFor(orgId: string, role: Role, userId: string): McpIdentity {
  return {
    token: "test-access-token",
    clientId: "vitest",
    scopes: ["mcp:tools"],
    tenant: {
      userId,
      orgId,
      role,
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    },
  };
}

const ADMIN_A = identityFor(ORG_A, "admin", "user_retrieval_alpha_admin");
const MEMBER_A = identityFor(ORG_A, "member", "user_retrieval_alpha_member");
const ADMIN_B = identityFor(ORG_B, "admin", "user_retrieval_bravo_admin");

function tenantOf(identity: McpIdentity): Tenant {
  if (!identity.tenant) throw new Error("Test identity has no tenant.");
  return identity.tenant;
}

async function asOrg<T>(
  identity: McpIdentity,
  run: (db: Parameters<Parameters<typeof forTenant>[1]>[0]) => Promise<T>,
): Promise<T> {
  return forTenant({ env: testEnv, tenant: tenantOf(identity) }, run);
}

type ToolResult = {
  _meta?: Record<string, unknown>;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type ToolListing = {
  name: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  annotations?: Record<string, unknown>;
};

type JsonRpcResponse<T = unknown> = {
  id?: number;
  result?: T;
  error?: { code: number; message: string };
};

function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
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

async function readJsonRpc<T>(response: Response): Promise<JsonRpcResponse<T>> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"));
    const lastData = dataLines.at(-1);
    if (!lastData) throw new Error("No SSE data event in response");
    return JSON.parse(lastData.slice("data:".length).trim()) as JsonRpcResponse<T>;
  }
  return (await response.json()) as JsonRpcResponse<T>;
}

function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  identity: McpIdentity,
): Promise<ToolResult> {
  const response = await callTool(name, args, id, identity);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.clone().text()}`);
  }
  const body = await readJsonRpc<JsonRpcResponse<ToolResult>>(response);
  if (body.error) {
    throw new Error(`JSON-RPC ${body.error.code}: ${body.error.message}`);
  }
  if (!body.result) throw new Error("Missing tool result");
  return body.result;
}

async function attemptTool(
  name: string,
  args: Record<string, unknown>,
  identity: McpIdentity,
): Promise<{ failed: boolean; result: ToolResult; text: string }> {
  const response = await callTool(name, args, 900, identity);
  if (!response.ok) {
    return { failed: true, result: {}, text: `HTTP ${response.status}` };
  }
  const body = await readJsonRpc<JsonRpcResponse<ToolResult>>(response);
  if (body.error) {
    return { failed: true, result: {}, text: body.error.message };
  }
  const result = body.result ?? {};
  return {
    failed: result.isError === true,
    result,
    text: textOf(result),
  };
}

async function clearOrg(identity: McpIdentity) {
  const orgId = tenantOf(identity).orgId;
  await asOrg(identity, async (db) => {
    // Deleting policy_documents cascades to policy_passages (ON DELETE CASCADE).
    await db.query("DELETE FROM public.policy_documents WHERE org_id = $1", [orgId]);
    await db.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
    await db.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
  });
}

async function insertPolicyDocument(
  identity: McpIdentity,
  documentId: string,
  title: string,
  passages: Array<{ line: number; content: string }>,
) {
  const orgId = tenantOf(identity).orgId;
  await asOrg(identity, async (db) => {
    await db.query(
      `INSERT INTO public.policy_documents
         (org_id, document_id, title, updated_by)
       VALUES ($1, $2, $3, $4)`,
      [orgId, documentId, title, tenantOf(identity).userId],
    );
    for (const passage of passages) {
      await db.query(
        `INSERT INTO public.policy_passages
           (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)`,
        [
          orgId,
          documentId,
          passage.line,
          passage.content,
          formatVectorLiteral(testEmbedOne(passage.content)),
        ],
      );
    }
  });
}

async function insertProduct(
  identity: McpIdentity,
  categoryId: string,
  productId: string,
  name: string,
  description: string,
) {
  const orgId = tenantOf(identity).orgId;
  await asOrg(identity, async (db) => {
    await db.query(
      `INSERT INTO public.categories (org_id, category_id, name)
       VALUES ($1, $2, $3)`,
      [orgId, categoryId, `${name} category`],
    );
    await db.query(
      `INSERT INTO public.products
         (org_id, product_id, name, category_id, unit_price, description, description_embedding)
       VALUES ($1, $2, $3, $4, 9.99, $5, $6::vector)`,
      [
        orgId,
        productId,
        name,
        categoryId,
        description,
        formatVectorLiteral(testEmbedOne(description)),
      ],
    );
  });
}

beforeAll(async () => {
  await clearOrg(ADMIN_A);
  await clearOrg(ADMIN_B);

  await insertPolicyDocument(ADMIN_A, "alpha-returns.md", "Alpha Returns", [
    {
      line: 3,
      content:
        "Alpha returns of coffee are accepted within seven days with a receipt.",
    },
  ]);
  await insertPolicyDocument(ADMIN_B, "bravo-policy.md", "Bravo Returns", [
    {
      line: 3,
      content:
        "Bravo returns require a voucher within ninety days and bravonium approval.",
    },
  ]);

  await insertProduct(
    ADMIN_A,
    "RCAT-A",
    "RA-1",
    "Alpha Espresso Beans",
    "Alpha espresso coffee beans roasted dark for espresso machines.",
  );
  await insertProduct(
    ADMIN_B,
    "RCAT-B",
    "RB-1",
    "Bravo Cold Brew",
    "Bravo bravonium cold brew coffee concentrate served chilled over ice.",
  );
}, 120_000);

afterAll(async () => {
  await clearOrg(ADMIN_A);
  await clearOrg(ADMIN_B);
}, 120_000);

describe("retrieval tools/list", () => {
  it("advertises read-only search tools and a destructive admin-only add tool", async () => {
    const response = await listTools(ADMIN_A);
    expect(response.ok).toBe(true);
    const body = await readJsonRpc<{ tools: ToolListing[] }>(response);
    const tools = body.result?.tools ?? [];

    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.description).toBeTruthy();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
      expect(tool?.annotations?.idempotentHint).toBe(true);
      expect(tool?.annotations?.openWorldHint).toBe(false);
      expect(tool?.inputSchema?.properties).not.toHaveProperty("sql");
      expect(tool?.inputSchema?.properties).not.toHaveProperty("orgId");
    }

    const add = tools.find((tool) => tool.name === "add_policy_document");
    expect(add).toBeDefined();
    expect(add?.description).toMatch(/admins only/i);
    expect(add?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(add?.inputSchema?.properties).not.toHaveProperty("sql");
    expect(add?.inputSchema?.properties).not.toHaveProperty("orgId");
  });
});

describe("search_sales_policy", () => {
  it("returns cited passages with similarity above the threshold and marks results private", async () => {
    const result = await runTool(
      "search_sales_policy",
      { question: "alpha returns coffee receipt" },
      1,
      ADMIN_A,
    );
    expect(result.isError).toBeFalsy();
    expect(result._meta?.cacheScope).toBe("private");

    const data = result.structuredContent as {
      question: string;
      abstained: boolean;
      threshold: number;
      matches: Array<{
        documentId: string;
        title: string;
        line: number;
        content: string;
        similarity: number;
      }>;
    };
    expect(data.question).toBe("alpha returns coffee receipt");
    expect(data.abstained).toBe(false);
    expect(data.threshold).toBe(SIMILARITY_THRESHOLD);
    expect(data.matches.length).toBeGreaterThan(0);
    expect(data.matches[0]).toMatchObject({
      documentId: "alpha-returns.md",
      title: "Alpha Returns",
      line: 3,
      content:
        "Alpha returns of coffee are accepted within seven days with a receipt.",
    });
    expect(data.matches[0]!.similarity).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
    expect(data.matches[0]!.similarity).toBeLessThanOrEqual(1);
    expect(textOf(result)).toContain("alpha-returns.md line 3");
  });

  it("abstains with no passages when nothing is close enough", async () => {
    const result = await runTool(
      "search_sales_policy",
      { question: "payroll xylophone quantum" },
      2,
      ADMIN_A,
    );
    expect(result.isError).toBeFalsy();
    expect(result._meta?.cacheScope).toBe("private");

    const data = result.structuredContent as {
      abstained: boolean;
      matches: unknown[];
    };
    expect(data.abstained).toBe(true);
    expect(data.matches).toEqual([]);
    expect(textOf(result)).toMatch(/do not cover/i);
  });

  it("never returns another company's passage", async () => {
    const fromA = await runTool(
      "search_sales_policy",
      { question: "bravonium returns voucher ninety days" },
      3,
      ADMIN_A,
    );
    expect(fromA.isError).toBeFalsy();
    const dataA = fromA.structuredContent as {
      abstained: boolean;
      matches: Array<{ documentId: string; title: string; content: string }>;
    };
    expect(dataA.abstained).toBe(true);
    expect(dataA.matches).toEqual([]);
    const fromAText = JSON.stringify(fromA);
    expect(fromAText).not.toContain("bravo-policy.md");
    expect(fromAText).not.toContain("Bravo Returns");
    expect(fromAText).not.toContain("ninety days and bravonium approval");

    const fromB = await runTool(
      "search_sales_policy",
      { question: "bravonium returns voucher" },
      4,
      ADMIN_B,
    );
    expect(fromB.isError).toBeFalsy();
    expect(fromB._meta?.cacheScope).toBe("private");
    const dataB = fromB.structuredContent as {
      abstained: boolean;
      matches: Array<{ documentId: string; title: string; content: string }>;
    };
    expect(dataB.abstained).toBe(false);
    expect(dataB.matches[0]).toMatchObject({
      documentId: "bravo-policy.md",
      title: "Bravo Returns",
    });
    expect(dataB.matches[0]!.content).toContain("bravonium");
    const fromBText = JSON.stringify(fromB);
    expect(fromBText).not.toContain("alpha-returns.md");
    expect(fromBText).not.toContain("Alpha Returns");
  });
});

describe("find_products", () => {
  it("matches product codes by words and descriptions by meaning, scoped to the company", async () => {
    const codeMatch = await runTool(
      "find_products",
      { query: "RA-1" },
      10,
      ADMIN_A,
    );
    expect(codeMatch.isError).toBeFalsy();
    expect(codeMatch._meta?.cacheScope).toBe("private");
    const codeData = codeMatch.structuredContent as {
      query: string;
      matches: Array<{
        productId: string;
        name: string;
        description: string;
        similarity: number;
      }>;
    };
    expect(codeData.query).toBe("RA-1");
    expect(codeData.matches[0]).toMatchObject({
      productId: "RA-1",
      name: "Alpha Espresso Beans",
    });
    expect(Number.isFinite(codeData.matches[0]!.similarity)).toBe(true);
    expect(JSON.stringify(codeMatch)).not.toContain("RB-1");
    expect(JSON.stringify(codeMatch)).not.toContain("bravonium");

    const meaningMatch = await runTool(
      "find_products",
      { query: "espresso beans roasted dark coffee" },
      11,
      ADMIN_A,
    );
    expect(meaningMatch.isError).toBeFalsy();
    const meaningData = meaningMatch.structuredContent as {
      matches: Array<{ productId: string; similarity: number }>;
    };
    const top = meaningData.matches[0]!;
    expect(top.productId).toBe("RA-1");
    expect(top.similarity).toBeGreaterThan(0.5);
    expect(textOf(meaningMatch)).toContain("[RA-1]");

    const fromB = await runTool("find_products", { query: "RB-1" }, 12, ADMIN_B);
    expect(fromB.isError).toBeFalsy();
    const dataB = fromB.structuredContent as {
      matches: Array<{ productId: string }>;
    };
    expect(dataB.matches[0]?.productId).toBe("RB-1");
    const fromBText = JSON.stringify(fromB);
    expect(fromBText).not.toContain("RA-1");
    expect(fromBText).not.toContain("Alpha Espresso Beans");
  });
});

describe("add_policy_document", () => {
  it("refuses members and oversized or empty documents without changing data", async () => {
    const memberAttempt = await attemptTool(
      "add_policy_document",
      {
        documentId: "member-doc.md",
        content: "1. Members cannot add this rule.",
      },
      MEMBER_A,
    );
    expect(memberAttempt.failed).toBe(true);
    expect(memberAttempt.text).toMatch(/Forbidden \(403\)/);
    expect(memberAttempt.text).toContain('Your role is "member"');

    const hugeAttempt = await attemptTool(
      "add_policy_document",
      {
        documentId: "huge-doc.md",
        content: "x".repeat(8_001),
      },
      ADMIN_A,
    );
    expect(hugeAttempt.failed).toBe(true);
    expect(hugeAttempt.text).toMatch(/too large/i);
    expect(hugeAttempt.text).toContain("8000");

    const emptyAttempt = await attemptTool(
      "add_policy_document",
      {
        documentId: "empty-doc.md",
        content: "# Only a heading\n\n---\n",
      },
      ADMIN_A,
    );
    expect(emptyAttempt.failed).toBe(true);
    expect(emptyAttempt.text).toMatch(/no rules to save/i);

    const rows = await asOrg(ADMIN_A, async (db) => {
      const result = await db.query<{ document_id: string }>(
        "SELECT document_id FROM public.policy_documents WHERE org_id = $1",
        [ORG_A],
      );
      return result.rows.map((row) => row.document_id);
    });
    expect(rows).not.toContain("member-doc.md");
    expect(rows).not.toContain("huge-doc.md");
    expect(rows).not.toContain("empty-doc.md");
  });

  it("embeds one passage per rule, stores real line numbers and replaces a previous version", async () => {
    const added = await runTool(
      "add_policy_document",
      {
        documentId: "admin-added.md",
        content:
          "# Shipping Policy\n\n1. Orders ship within two business days with shipping.\n\n2. Zephyrium-free packaging is used.",
      },
      20,
      ADMIN_A,
    );
    expect(added.isError).toBeFalsy();
    const addedData = added.structuredContent as {
      documentId: string;
      title: string;
      passageCount: number;
      lines: number[];
      replacedExisting: boolean;
      updatedAt: string;
    };
    expect(addedData).toMatchObject({
      documentId: "admin-added.md",
      title: "Shipping Policy",
      passageCount: 2,
      lines: [3, 5],
      replacedExisting: false,
    });
    expect(Number.isNaN(Date.parse(addedData.updatedAt))).toBe(false);

    const stored = await asOrg(ADMIN_A, async (db) => {
      const result = await db.query<{
        line: number;
        content: string;
        dims: number;
      }>(
        `SELECT line, content, vector_dims(embedding)::int AS dims
           FROM public.policy_passages
          WHERE org_id = $1 AND document_id = $2
          ORDER BY line`,
        [ORG_A, "admin-added.md"],
      );
      return result.rows;
    });
    expect(stored).toEqual([
      {
        line: 3,
        content: "1. Orders ship within two business days with shipping.",
        dims: 1024,
      },
      {
        line: 5,
        content: "2. Zephyrium-free packaging is used.",
        dims: 1024,
      },
    ]);

    const search = await runTool(
      "search_sales_policy",
      { question: "shipping business days" },
      21,
      ADMIN_A,
    );
    expect(search.isError).toBeFalsy();
    const searchData = search.structuredContent as {
      matches: Array<{ documentId: string; line: number }>;
    };
    expect(searchData.matches[0]).toMatchObject({
      documentId: "admin-added.md",
      line: 3,
    });

    const replaced = await runTool(
      "add_policy_document",
      {
        documentId: "admin-added.md",
        title: "Updated Shipping Policy",
        content: "# Shipping Policy\n\n1. Orders ship within five business days.",
      },
      22,
      ADMIN_A,
    );
    expect(replaced.isError).toBeFalsy();
    expect(replaced.structuredContent).toMatchObject({
      documentId: "admin-added.md",
      title: "Updated Shipping Policy",
      passageCount: 1,
      lines: [3],
      replacedExisting: true,
    });

    const storedAfter = await asOrg(ADMIN_A, async (db) => {
      const result = await db.query<{ line: number; content: string }>(
        `SELECT line, content
           FROM public.policy_passages
          WHERE org_id = $1 AND document_id = $2
          ORDER BY line`,
        [ORG_A, "admin-added.md"],
      );
      return result.rows;
    });
    expect(storedAfter).toEqual([
      {
        line: 3,
        content: "1. Orders ship within five business days.",
      },
    ]);

    const memberReplace = await attemptTool(
      "add_policy_document",
      {
        documentId: "admin-added.md",
        content: "1. A member tried to replace this rule.",
      },
      MEMBER_A,
    );
    expect(memberReplace.failed).toBe(true);
    expect(memberReplace.text).toMatch(/Forbidden \(403\)/);
    const afterMember = await asOrg(ADMIN_A, async (db) => {
      const result = await db.query<{ content: string }>(
        `SELECT content
           FROM public.policy_passages
          WHERE org_id = $1 AND document_id = $2`,
        [ORG_A, "admin-added.md"],
      );
      return result.rows;
    });
    expect(afterMember).toEqual([
      { content: "1. Orders ship within five business days." },
    ]);
  }, 60_000);
});
