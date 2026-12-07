# Step 02 — Tool Design

**Live MCP Endpoint:** [https://learn-mcp-step-02.stockroomsamra.workers.dev/mcp](https://learn-mcp-step-02.stockroomsamra.workers.dev/mcp)

## Implementation

Built a remote MCP notes server using TypeScript, Cloudflare Workers, MCP SDK v2, and Streamable HTTP.

The server exposes four tools:

| Tool | Purpose | Behavior |
|---|---|---|
| `list_notes` | List note summaries | Read-only |
| `get_note` | Retrieve a full note by ID | Read-only |
| `create_note` | Create a note | Write |
| `delete_note` | Delete a note by ID | Destructive |

Each tool has a clear description, validated input schema, output schema, and appropriate annotations. Responses include both human-readable text and structured content.

## Storage & Architecture

- Notes are stored in Cloudflare Workers KV, not Worker memory.
- Each note is stored as JSON under `note_<id>`.
- KV metadata stores the title and creation date, allowing summaries without reading every note body.
- The server uses a stateless `createMcpHandler`, with a fresh MCP server instance per request.
- KV is eventually consistent, which is acceptable for this notes application. Postgres is planned for business data in Step 05.

## Error Handling

Errors return actionable MCP tool results instead of throwing exceptions.

Examples include:
- Unknown IDs suggest calling `list_notes`.
- Invalid inputs identify the field and its constraints.
- KV failures explain that nothing was written and suggest retrying once.

## Testing & Verification

`npm test` covers four areas:

1. Tool discovery and schema/annotation validation.
2. Complete create → list → get → delete workflow.
3. Twenty concurrent note creations.
4. Invalid inputs and unknown note IDs.

The live deployment was also smoke-tested. Tool discovery and CRUD operations worked successfully, including recoverable errors after deletion.

## Tool Selection Experiments

Tested five natural-language prompts in both Claude and ChatGPT to evaluate whether models selected the appropriate tools without explicitly naming them.

| Operation | Expected tool |
|---|---|
| Save a note | `create_note` |
| List existing notes | `list_notes` |
| Read a complete note | `get_note` |
| Delete an outdated note | `delete_note` |
| Save another note | `create_note` |

**Evidence:** `claude.png`, `chatgpt.png`, and `claude_chatgpt_test_convo.md` are available in the project folder.

## Bad Design Comparison

`src/bad-design-example.ts` contains a deliberately bad `note` tool: a vague name, no description, a loose schema where every field is optional, and one tool that both reads and creates. It is not registered on the server; it exists only for comparison with `create_note`. The full argument, including which words in a tool's name and description drive selection, is in `bad-design-comparison.md`.

## Key Learnings

- Tool names, descriptions, and schemas act as instructions for model tool selection.
- Clear descriptions and constrained schemas improve tool selection.
- Annotations communicate whether operations are read-only, write, or destructive, but do not enforce permissions.
- Actionable errors help models recover and choose the next appropriate tool.
- Persistent storage is essential for reliable serverless applications.


## Reflection

Tool names, descriptions and schemas are prompts for the model: they are the only contract it sees in `tools/list`. A clear name with a verb, a “use when” sentence and required fields with limits gets the right tool called more often than a vague name with an anything-goes schema.

Annotations shape the user's experience rather than enforcing anything: read-only tools can run without a confirmation, while write and destructive tools prompt for approval, and every client is free to treat the hints with suspicion.

Recoverable errors matter more than perfect code. Telling the model which id failed, what an id looks like and which tool lists the ids turns a dead end into one more call.

I will explore how tools are used within orchestration workflows and how orchestration works in multi-step agent systems.  
