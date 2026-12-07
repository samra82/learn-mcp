import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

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

type JsonRpcResponse = {
  id?: number;
  result?: ToolResult;
  error?: { code: number; message: string };
};

function callTool(name: string, args: Record<string, unknown>, id: number) {
  return exports.default.fetch(MCP_URL, {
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

async function runTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<ToolResult> {
  const response = await callTool(name, args, id);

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

function expectTextAndStructured(result: ToolResult) {
  expect(textOf(result).trim().length).toBeGreaterThan(0);
  expect(result.structuredContent).toBeTypeOf("object");
  expect(result.structuredContent).not.toBeNull();
}

async function listTools(): Promise<ToolListing[]> {
  const response = await exports.default.fetch(MCP_URL, {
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
  });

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
  it("advertises four tools with titles, schemas and annotations", async () => {
    const tools = await listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    for (const name of ["list_notes", "get_note", "create_note", "delete_note"]) {
      expect(byName[name].title).toBeTruthy();
      expect(byName[name].description?.length ?? 0).toBeGreaterThan(20);
      expect(byName[name].outputSchema).toBeTruthy();
    }

    expect(byName.list_notes.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_note.annotations?.readOnlyHint).toBe(true);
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
});
