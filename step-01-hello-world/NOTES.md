# Step 01 — Hello World

**Live MCP endpoint:** [https://learn-mcp-step-01.stockroomsamra.workers.dev/mcp](https://learn-mcp-step-01.stockroomsamra.workers.dev/mcp)

## Implementation

Built and deployed a remote MCP server using TypeScript, Cloudflare Workers, and Streamable HTTP.

The server exposes two tools:

- **`greet`** — accepts a required `name` and returns a greeting.
- **`get_time`** — accepts an optional IANA timezone and returns the current time. Defaults to UTC.

The server uses Cloudflare's stateless `createMcpHandler` with MCP SDK v2. A fresh MCP server is created for each request.

## Run locally

From the project directory:

```powershell
cd step-01-hello-world
npm install
npm run typecheck
npm run dev
```

Local MCP endpoint:

```text
http://localhost:8787/mcp
```

## Test with MCP Inspector

Start the Inspector in a separate terminal:

```powershell
npx @modelcontextprotocol/inspector
```

Connect using **Streamable HTTP** and the local endpoint above. List the available tools and test `greet` and `get_time`, including `get_time` without a timezone.

## Deploy

Authenticate with Cloudflare and deploy:

```powershell
npx wrangler login
npx wrangler deploy
```

Live endpoint:

```text
https://learn-mcp-step-01.stockroomsamra.workers.dev/mcp
```

## Reflection

I learned how to build and deploy a remote MCP server and connect AI applications to its tools through Streamable HTTP.

Understanding statelessness and request isolation was challenging, but tracing the request flow helped me understand why each request gets a fresh server instance.

Next, I want to explore how to design clear and reliable MCP tools, including their descriptions and input schemas.
