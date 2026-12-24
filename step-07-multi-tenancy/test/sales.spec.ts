import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { getAuth } from "../src/auth";
import { fetchMcpAs, type McpIdentity } from "../src/index";

// These tests talk to the real Neon database in `.dev.vars`, not a mock. They
// only read: every tool in this step is read-only, and the demo company
// (`demo-stockroom`) is the sample data the migrations insert.
const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";
const DEMO_ORG = "demo-stockroom";
const EMPTY_ORG = "org_test_empty";

function identityFor(orgId: string): McpIdentity {
  return {
    token: "test-access-token",
    clientId: "vitest",
    scopes: ["mcp:tools"],
    tenant: {
      userId: "user_test",
      orgId,
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    },
  };
}

// Each run gets an empty D1 database, so build the auth schema first with the
// same migration code `cf d1 migrations apply` uses.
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
  description?: string;
  inputSchema?: {
    required?: string[];
    properties?: Record<string, { enum?: string[] }>;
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

async function readJsonRpc<T>(response: Response): Promise<JsonRpcResponse<T>> {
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
  orgId: string = DEMO_ORG,
): Promise<ToolResult> {
  const response = await callTool(name, args, id, identityFor(orgId));

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.clone().text()}`);
  }

  const body = await readJsonRpc<JsonRpcResponse<ToolResult>>(response);

  if (body.error) {
    throw new Error(`JSON-RPC ${body.error.code}: ${body.error.message}`);
  }

  if (!body.result) {
    throw new Error("Missing tool result");
  }

  return body.result;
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

// Every tool must return a short text summary for models that read `content`,
// plus structuredContent for clients that render data.
function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

type Table = {
  schema: "public" | "staging";
  name: string;
  rows: number | null;
  columns: Array<{ name: string; type: string; nullable: boolean; keys: string[] }>;
  primaryKey: string[];
  unique: string[][];
  foreignKeys: Array<{ columns: string[]; references: string }>;
};

function tablesOf(result: ToolResult): Table[] {
  const tables = result.structuredContent?.tables;
  if (!Array.isArray(tables)) throw new Error("Tool result has no tables");
  return tables as Table[];
}

function rowsOf(result: ToolResult): Array<Record<string, unknown>> {
  const rows = result.structuredContent?.rows;
  if (!Array.isArray(rows)) throw new Error("Tool result has no rows");
  return rows as Array<Record<string, unknown>>;
}

describe("tools/list", () => {
  it("advertises the sales tools with correct annotations and takes no SQL", async () => {
    const response = await listTools(identityFor(DEMO_ORG));
    expect(response.ok).toBe(true);

    const body = await readJsonRpc<{ tools: ToolListing[] }>(response);
    const tools = body.result?.tools ?? [];
    const names = tools.map((tool) => tool.name);

    expect(names).toContain("describe_schema");
    expect(names).toContain("answer_business_question");
    expect(names).toContain("compare_designs");
    expect(names).toContain("list_orders");
    expect(names).toContain("get_sales_summary");
    expect(names).toContain("create_order");
    expect(names).not.toContain("list_notes");
    expect(names).not.toContain("create_note");

    for (const name of [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
    ]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
      expect(tool?.description).toBeTruthy();
    }

    const createOrder = tools.find((tool) => tool.name === "create_order");
    expect(createOrder?.annotations?.readOnlyHint).toBe(false);
    expect(createOrder?.annotations?.destructiveHint).toBe(false);
    expect(createOrder?.annotations?.idempotentHint).toBe(false);
    expect(createOrder?.description).toBeTruthy();
    expect(createOrder?.inputSchema?.properties).not.toHaveProperty("orgId");
  });

  it("offers only the fixed question names, never a free-form query", async () => {
    const response = await listTools(identityFor(DEMO_ORG));
    const body = await readJsonRpc<{ tools: ToolListing[] }>(response);
    const tools = body.result?.tools ?? [];

    const answer = tools.find((tool) => tool.name === "answer_business_question");
    const questionSchema = answer?.inputSchema?.properties?.question;
    expect(questionSchema?.enum).toEqual(
      expect.arrayContaining([
        "monthly_revenue",
        "revenue_by_category",
        "top_products",
        "top_customers",
        "orders_by_city",
        "average_order_value",
        "biggest_orders",
        "repeat_customers",
        "unsold_products",
        "price_check",
      ]),
    );
    expect(questionSchema?.enum).toHaveLength(10);
    expect(answer?.inputSchema?.properties).not.toHaveProperty("sql");
    expect(answer?.inputSchema?.properties).not.toHaveProperty("orgId");

    const compare = tools.find((tool) => tool.name === "compare_designs");
    const comparable = compare?.inputSchema?.properties?.question?.enum ?? [];
    expect(comparable).toContain("orders_by_city");
    expect(comparable).not.toContain("unsold_products");
    expect(compare?.inputSchema?.properties).not.toHaveProperty("sql");
  });
});

describe("describe_schema", () => {
  it("describes the five business tables with keys and the caller's row counts", async () => {
    const result = await runTool("describe_schema", {}, 2);
    expect(result.isError).toBeFalsy();

    const tables = tablesOf(result);
    const byName = new Map(tables.map((table) => [`${table.schema}.${table.name}`, table]));

    expect(byName.get("public.customers")?.rows).toBe(8);
    expect(byName.get("public.categories")?.rows).toBe(4);
    expect(byName.get("public.products")?.rows).toBe(11);
    expect(byName.get("public.orders")?.rows).toBe(25);
    expect(byName.get("public.order_items")?.rows).toBe(77);

    // The staging sheet is shared sample data, not company rows, so it has no
    // per-company count.
    expect(byName.get("staging.flat_sales")?.rows).toBeNull();

    const orders = byName.get("public.orders");
    expect(orders?.primaryKey).toEqual(["org_id", "order_id"]);
    expect(orders?.foreignKeys).toContainEqual({
      columns: ["org_id", "customer_id"],
      references: "customers (org_id, customer_id)",
    });

    const items = byName.get("public.order_items");
    const itemKeys = items?.columns.find((column) => column.name === "product_id")?.keys ?? [];
    expect(itemKeys).toContain("FK");

    // Metadata only: no customer names, emails or prices leak into the text.
    const text = textOf(result);
    expect(text).toContain("public.order_items");
    expect(text).not.toContain("Riverside Grocers");
    expect(text).not.toContain("@");
  });

  it("reports zero rows for a company with no data", async () => {
    const result = await runTool("describe_schema", {}, 3, EMPTY_ORG);
    const tables = tablesOf(result);
    const orders = tables.find((table) => table.name === "orders");
    expect(orders?.rows).toBe(0);
  });
});

describe("answer_business_question", () => {
  it("returns the demo company's monthly revenue", async () => {
    const result = await runTool("answer_business_question", { question: "monthly_revenue" }, 4);
    expect(result.isError).toBeFalsy();

    const rows = rowsOf(result);
    expect(rows).toHaveLength(12);
    expect(rows[0]?.month).toBe("2026-01");
    expect(rows.at(-1)?.month).toBe("2026-12");
    expect(rows.at(-1)?.revenue).toBe("287.40");

    const revenue = rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    const orders = rows.reduce((sum, row) => sum + Number(row.orders), 0);
    expect(Math.round(revenue * 100) / 100).toBe(5851.7);
    expect(orders).toBe(25);

    expect(textOf(result)).toContain("Monthly revenue");
  });

  it("summarises the company in one row for average order value", async () => {
    const result = await runTool(
      "answer_business_question",
      { question: "average_order_value" },
      5,
    );
    const [row] = rowsOf(result);
    expect(row?.orders).toBe(25);
    expect(row?.revenue).toBe("5851.70");
    expect(row?.average_order_value).toBe("234.07");
  });

  it("explains that no product has ever sold off its catalog price", async () => {
    const result = await runTool("answer_business_question", { question: "price_check" }, 6);
    expect(rowsOf(result)).toHaveLength(0);
    expect(textOf(result)).toContain("catalog price");
  });

  it("returns nothing for another company's data", async () => {
    const result = await runTool(
      "answer_business_question",
      { question: "top_products" },
      7,
      EMPTY_ORG,
    );
    expect(rowsOf(result)).toHaveLength(0);
    expect(textOf(result)).toContain("no rows yet");
  });
});

describe("compare_designs", () => {
  it("shows the cities the flat sheet gets wrong", async () => {
    const result = await runTool("compare_designs", { question: "orders_by_city" }, 8);
    expect(result.isError).toBeFalsy();

    expect(result.structuredContent?.flatRows).toBe(5);
    expect(result.structuredContent?.normalizedRows).toBe(5);

    const differences = result.structuredContent?.differences as Array<{
      key: string;
      column: string;
      flat: unknown;
      normalized: unknown;
    }>;

    // Cedar & Sage Cafe's November order still says Karachi in the flat sheet,
    // so the old design puts three Lahore orders in Karachi.
    expect(differences).toContainEqual({
      key: "Karachi",
      column: "orders",
      flat: 7,
      normalized: 4,
    });
    expect(differences).toContainEqual({
      key: "Lahore",
      column: "orders",
      flat: 10,
      normalized: 13,
    });

    const anomalies = result.structuredContent?.anomalies as Array<{
      name: string;
      count: number;
    }>;
    const multiValue = anomalies.find((anomaly) => anomaly.name === "first normal form");
    const twoCities = anomalies.find((anomaly) => anomaly.name === "update anomaly");
    const deleteCustomers = anomalies.find(
      (anomaly) => anomaly.name === "delete anomaly (customers)",
    );

    expect(multiValue?.count).toBe(4);
    expect(twoCities?.count).toBe(1);
    expect(deleteCustomers?.count).toBe(1);

    expect(textOf(result)).toContain("Karachi");
  });

  it("agrees row for row on a question the flat sheet can answer", async () => {
    const result = await runTool("compare_designs", { question: "monthly_revenue" }, 9);
    expect(result.structuredContent?.differences).toEqual([]);
    expect(textOf(result)).toContain("agree");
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
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("resource_metadata");
  });
});
