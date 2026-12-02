import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcResponse = {
  id?: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { name?: string; greeting?: string };
  };
  error?: { code: number; message: string };
};

function callGreet(name: string, id: number) {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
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
  });
}

async function readJsonRpc(response: Response): Promise<JsonRpcResponse> {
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

    return JSON.parse(lastData.slice("data:".length).trim()) as JsonRpcResponse;
  }

  return (await response.json()) as JsonRpcResponse;
}

describe("stateless MCP handler", () => {
  it("returns each caller its own name across 20 concurrent greet calls", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Student ${index + 1}`);

    const results = await Promise.all(
      names.map(async (name, index) => {
        const response = await callGreet(name, index + 1);
        if (!response.ok) {
          throw new Error(
            `HTTP ${response.status}: ${await response.clone().text()}`,
          );
        }
        return {
          name,
          id: index + 1,
          status: response.status,
          body: await readJsonRpc(response),
        };
      }),
    );

    for (const { name, id, status, body } of results) {
      expect(status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.id).toBe(id);
      expect(body.result?.structuredContent?.name).toBe(name);
      expect(body.result?.structuredContent?.greeting).toContain(name);
      expect(body.result?.content?.[0]?.text).toContain(name);
    }
  });
});