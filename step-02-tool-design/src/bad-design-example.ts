import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * A deliberately bad tool, kept only for comparison with the real notes tools.
 *
 * This function is never called from src/index.ts, so the running server does
 * not expose `note`. Read it beside `create_note` in src/index.ts, and see
 * bad-design-comparison.md for why the good version is chosen more reliably.
 *
 * The flaws are on purpose, not a style to copy:
 *   - the name `note` says nothing about what the tool does
 *   - there is no description and no title
 *   - the schema is loose: every field is optional, one is `any`
 *   - it silently does one of two different jobs (read or create)
 *   - it returns a bare string with no structured content
 *   - it has no annotations, so hosts cannot tell it writes data
 *   - its ids do not match the `note_<12 hex>` format the other tools accept
 */
export function registerBadNotesTool(server: McpServer) {
  server.registerTool(
    "note",
    {
      inputSchema: z.object({
        // Nothing is required, so `{}` is a valid call and the handler guesses.
        text: z.string().optional(),
        id: z.string().optional(),
        data: z.any().optional(),
      }),
    },
    async ({ text, id, data }) => {
      // Two tools in one: with an id it reads, without one it creates. The
      // model has no way to know that from the outside.
      if (id) {
        const existing = await env.NOTES.get(id);
        return { content: [{ type: "text", text: existing ?? "" }] };
      }

      const body = text ?? JSON.stringify(data ?? {});
      // An id that the good tools' `^note_[0-9a-f]{12}$` schema will reject.
      const badId = `note_${crypto.randomUUID().slice(0, 8)}`;
      await env.NOTES.put(badId, body);

      // A bare id string: no title, no createdAt, nothing a UI can render.
      return { content: [{ type: "text", text: badId }] };
    },
  );
}
