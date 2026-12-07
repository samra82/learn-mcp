import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, never in a module-level variable. Cloudflare runs
// many copies of this Worker (and restarts them), so in-memory notes would
// disappear and the copy handling the next request would not see them.
const NOTE_PREFIX = "note_";

const noteIdSchema = z
  .string()
  .regex(
    /^note_[0-9a-f]{12}$/,
    "Use a note id from list_notes or create_note, such as note_1a2b3c4d5e6f.",
  )
  .describe("The note id returned by list_notes or create_note.");

const noteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string().describe("ISO 8601 timestamp."),
});

const noteSchema = noteSummarySchema.extend({
  body: z.string(),
});

type Note = z.infer<typeof noteSchema>;
type NoteSummary = z.infer<typeof noteSummarySchema>;

// KV metadata lets list_notes show titles without fetching every note body.
type NoteMetadata = {
  title: string;
  createdAt: string;
};

function newNoteId() {
  // 12 hex characters keeps ids short while staying hard to guess.
  return `note_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

function summaryOf(note: Note): NoteSummary {
  return { id: note.id, title: note.title, createdAt: note.createdAt };
}

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true as const,
  };
}

// A missing note is a normal mistake, not a crash: say which id failed, why it
// might be gone, and exactly which tool gives the ids that do exist.
function missingNote(id: string) {
  return errorResult(
    `No note has id ${id}. It may have been deleted, or the id may be mistyped. Call list_notes to get the current ids (they look like note_1a2b3c4d5e6f), then use one of them.`,
  );
}

// KV can fail on its own (a network blip, a quota limit). Say what failed and
// what to do next instead of passing Cloudflare's exception through to the model.
function storeUnavailable(message: string, error: unknown) {
  console.error("notes: KV operation failed", error);
  return errorResult(
    `${message} The notes store may be temporarily unavailable. Tell the user what failed and try again once; if it still fails, ask them to retry later.`,
  );
}

async function listSummaries(): Promise<NoteSummary[]> {
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;

  // KV list returns at most 1000 keys per page, so follow the cursor.
  for (;;) {
    const page = await env.NOTES.list<NoteMetadata>({
      prefix: NOTE_PREFIX,
      ...(cursor ? { cursor } : {}),
    });

    for (const key of page.keys) {
      summaries.push({
        id: key.name,
        title: key.metadata?.title ?? "(untitled)",
        createdAt: key.metadata?.createdAt ?? "",
      });
    }

    if (page.list_complete) break;
    cursor = page.cursor;
  }

  return summaries;
}

function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-02",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom notes are stored in Workers KV. Use list_notes to see note ids and titles, get_note to read one note's body, create_note to add a note, and delete_note to remove one.",
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List note summaries, newest first by default. Use when the user asks what notes exist, wants an overview, or needs an id for get_note or delete_note. Returns id, title and createdAt only; it does NOT return note bodies, which come from get_note.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1, "Use a limit of at least 1.")
          .max(50, "Use a limit of at most 50.")
          .default(20)
          .describe("Maximum notes to return. Between 1 and 50."),
        sort: z
          .enum(["newest", "oldest"], {
            error: "Use 'newest' or 'oldest'.",
          })
          .default("newest")
          .describe("Order by creation time. Defaults to newest first."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        total: z.number().int().describe("Total notes stored before applying limit."),
        truncated: z.boolean().describe("True when more notes exist than were returned."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, sort }) => {
      let summaries: NoteSummary[];
      try {
        summaries = await listSummaries();
      } catch (error) {
        return storeUnavailable("Could not list notes.", error);
      }

      summaries.sort((a, b) => {
        const byCreatedAt = a.createdAt.localeCompare(b.createdAt);
        if (byCreatedAt !== 0) {
          return sort === "newest" ? -byCreatedAt : byCreatedAt;
        }
        return sort === "newest" ? b.id.localeCompare(a.id) : a.id.localeCompare(b.id);
      });

      const total = summaries.length;
      const notes = summaries.slice(0, limit);
      const truncated = total > notes.length;

      const listText =
        notes.length === 0
          ? "No notes yet. Use create_note to add one."
          : notes.map((note) => `- ${note.id} — ${note.title}`).join("\n");

      return {
        content: [
          {
            type: "text",
            text: truncated
              ? `${listText}\n\nShowing ${notes.length} of ${total} notes.`
              : listText,
          },
        ],
        structuredContent: { notes, total, truncated },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Fetch one note by id, including its full body. Use when the user asks to read a specific note. If the id is unknown, list_notes returns the available ids; an unknown id returns a recoverable error.",
      inputSchema: z.object({
        id: noteIdSchema,
      }),
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await env.NOTES.get<Note>(id, "json");
      } catch (error) {
        return storeUnavailable(`Could not read note ${id}.`, error);
      }

      if (!note) {
        return missingNote(id);
      }

      return {
        content: [
          {
            type: "text",
            text: `${note.title}\n\n${note.body}\n\n(id: ${note.id}, created: ${note.createdAt})`,
          },
        ],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Create a new note from a title and body. Use when the user asks to save, add, write or capture a note. Returns the new note's id and createdAt; get_note reads it back and delete_note removes it.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1, "Give the note a title of 1 to 120 characters.")
          .max(120, "Keep the title to 120 characters or fewer.")
          .describe("Short title shown in list_notes. Between 1 and 120 characters."),
        body: z
          .string()
          .trim()
          .min(1, "Give the note a body of 1 to 10,000 characters.")
          .max(10_000, "Keep the body to 10,000 characters or fewer.")
          .describe("The note text. Between 1 and 10,000 characters."),
      }),
      outputSchema: noteSummarySchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body }) => {
      const note: Note = {
        id: newNoteId(),
        title,
        body,
        createdAt: new Date().toISOString(),
      };

      try {
        await env.NOTES.put(note.id, JSON.stringify(note), {
          // Metadata keeps list_notes cheap: it can show titles without reading bodies.
          metadata: { title: note.title, createdAt: note.createdAt } satisfies NoteMetadata,
        });
      } catch (error) {
        return storeUnavailable("Could not save the note; nothing was written.", error);
      }

      return {
        content: [{ type: "text", text: `Created ${note.id} — ${note.title}` }],
        structuredContent: summaryOf(note),
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete one note by id. Use only when the user explicitly asks to delete or remove a note; this cannot be undone. If the id is unknown, list_notes returns the available ids, and an unknown id returns a recoverable error.",
      inputSchema: z.object({
        id: noteIdSchema,
      }),
      outputSchema: z.object({
        id: z.string(),
        deleted: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        // Read first so a wrong id gets a clear error instead of a silent no-op.
        const note = await env.NOTES.get<Note>(id, "json");

        if (!note) {
          return missingNote(id);
        }

        await env.NOTES.delete(id);

        return {
          content: [{ type: "text", text: `Deleted ${id} — ${note.title}` }],
          structuredContent: { id, deleted: true },
        };
      } catch (error) {
        return storeUnavailable(
          `Could not delete note ${id}; it may still exist.`,
          error,
        );
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, workerEnv, ctx) {
    return handler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
