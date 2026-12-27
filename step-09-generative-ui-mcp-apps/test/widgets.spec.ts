import { describe, expect, it } from "vitest";
import { fetchMcpAs, type McpIdentity } from "../src/index";

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const WIDGETS = [
  {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    markers: ["Orders", "No orders match these filters.", "More orders match."],
  },
  {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    markers: ["Monthly revenue", "View data table", "No sales data to chart yet."],
  },
  {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    markers: ["Order form", "Create order", "New order"],
  },
] as const;

function identity(): McpIdentity {
  return {
    token: "test-access-token",
    clientId: "vitest",
    scopes: ["mcp:tools"],
    tenant: {
      userId: "user_test",
      orgId: "demo-stockroom",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    },
  };
}

async function readJsonRpc<T>(response: Response): Promise<T> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"));
    const lastData = dataLines.at(-1);
    if (!lastData) throw new Error("No SSE data event in response");
    return JSON.parse(lastData.slice("data:".length).trim()) as T;
  }
  return (await response.json()) as T;
}

function call(
  method: string,
  params: Record<string, unknown> = {},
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
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    identity(),
  );
}

type ToolListing = {
  name: string;
  description?: string;
  _meta?: {
    ui?: { resourceUri?: string };
  };
};

describe("MCP Apps widget resources", () => {
  it("lists the three Sales widgets as ui:// resources", async () => {
    const response = await call("resources/list");
    expect(response.ok).toBe(true);

    const body = await readJsonRpc<{
      result?: {
        resources: Array<{ uri: string; name: string; mimeType?: string }>;
      };
    }>(response);
    const byUri = new Map(
      (body.result?.resources ?? []).map((resource) => [resource.uri, resource]),
    );

    for (const widget of WIDGETS) {
      expect(byUri.get(widget.uri), widget.uri).toMatchObject({
        name: widget.name,
        mimeType: "text/html;profile=mcp-app",
      });
    }
  });

  it("serves each widget as a self-contained MCP App HTML bundle", async () => {
    for (const widget of WIDGETS) {
      const response = await call("resources/read", { uri: widget.uri }, widget.uri);
      expect(response.ok, widget.uri).toBe(true);

      const body = await readJsonRpc<{
        result?: {
          contents: Array<{ uri: string; mimeType: string; text: string }>;
        };
      }>(response);
      const content = body.result?.contents[0];

      expect(content?.uri, widget.uri).toBe(widget.uri);
      expect(content?.mimeType, widget.uri).toBe("text/html;profile=mcp-app");
      expect(content?.text, widget.uri).toContain('<div id="root"></div>');
      expect(content?.text, widget.uri).not.toMatch(/<script[^>]+\bsrc=/i);
      expect(content?.text, widget.uri).not.toMatch(/<link[^>]+\bhref=/i);
      expect(content?.text.length, widget.uri).toBeLessThan(1_000_000);
      for (const marker of widget.markers) {
        expect(content?.text, `${widget.uri} should contain ${JSON.stringify(marker)}`).toContain(marker);
      }
    }
  });

  it("links list_orders, get_sales_summary and create_order to their widgets", async () => {
    const response = await call("tools/list");
    expect(response.ok).toBe(true);

    const body = await readJsonRpc<{
      result?: { tools: ToolListing[] };
    }>(response);
    const tools = new Map(
      (body.result?.tools ?? []).map((tool) => [tool.name, tool]),
    );

    const links = [
      ["list_orders", "ui://stockroom/orders-table.html"],
      ["get_sales_summary", "ui://stockroom/sales-chart.html"],
      ["open_order_form", "ui://stockroom/order-form.html"],
      ["create_order", "ui://stockroom/order-form.html"],
    ] as const;

    for (const [name, uri] of links) {
      const tool = tools.get(name);
      expect(tool, name).toBeDefined();
      expect(tool?._meta?.ui?.resourceUri, name).toBe(uri);
      expect(tool?.description?.toLowerCase(), name).toContain("widget");
    }
  });
});
