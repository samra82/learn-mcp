import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-01",
      version: "0.1.0",
    },
    {
      instructions:
        "Use greet to greet a person by name, and get_time to read the current time, optionally in an IANA timezone such as Europe/London.",
    },
  );

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for a person. Use this when the user asks to be greeted or wants a hello message for a name.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("The person's name"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;

      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { name, greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time. Pass an IANA timezone (for example America/New_York); defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA timezone name, such as Asia/Karachi. Defaults to UTC."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";
      const now = new Date();

      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone,
        }).format(now);

        return {
          content: [{ type: "text", text: `${formatted} (${timeZone})` }],
          structuredContent: {
            timezone: timeZone,
            iso: now.toISOString(),
            formatted,
          },
        };
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Unknown timezone "${timeZone}". Use an IANA name such as Europe/London or UTC.`,
            },
          ],
          structuredContent: { error: "invalid_timezone", timezone: timeZone },
          isError: true,
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;