import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, never in a module-level variable. Cloudflare runs
// many copies of this Worker (and restarts them), so in-memory notes would
// disappear and the copy handling the next request would not see them.
const NOTE_PREFIX = "note_";

// One pattern for tool input schemas and resource URIs, so both accept exactly
// the same ids. Lowercase only: a URI's authority is case-insensitive in
// `new URL()`, which would turn an uppercase id into a different one.
const NOTE_ID_PATTERN = /^note_[0-9a-f]{12}$/;

const noteIdSchema = z
  .string()
  .regex(
    NOTE_ID_PATTERN,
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

// A note's address is the same id the tools use, under a custom scheme:
// note://note_1a2b3c4d5e6f.
function noteUri(id: string) {
  return `note://${id}`;
}

// `resources/list` reuses the same summaries as list_notes. The host app shows
// these to the user, who decides whether to attach one; the model never fetches
// a resource by itself.
async function listNotesAsResources() {
  let summaries: NoteSummary[];
  try {
    summaries = await listSummaries();
  } catch (error) {
    // resources/list has no per-item error slot, so a KV failure fails the
    // whole list. Log it and let the SDK turn it into an internal error.
    console.error("notes: KV list failed while listing resources", error);
    throw error;
  }

  return {
    resources: summaries.map((note) => ({
      uri: noteUri(note.id),
      name: note.title,
      title: note.title,
      description: `Stockroom note ${note.id}`,
      mimeType: "text/plain",
      annotations: {
        audience: ["user", "assistant"] satisfies Array<"user" | "assistant">,
        lastModified: note.createdAt,
      },
    })),
  };
}

function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-03",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom notes are stored in Workers KV. Use list_notes to see note ids and titles, get_note to read one note's body, create_note to add a note, and delete_note to remove one. The same notes are also resources at note://<id>, which the user can attach to the conversation, and the summarize_notes prompt gives the user a ready-made summary request.",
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

      notifyNotesChanged();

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
        notifyNotesChanged();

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

  // One template covers every note. Its `list` callback is what resources/list
  // returns; read is what happens when the host attaches note://<id>.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", { list: listNotesAsResources }),
    {
      title: "Stockroom note",
      description: "A note, readable as plain text.",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      // A template variable can be a list; a single {id} is a string.
      const noteId = Array.isArray(id) ? id[0] : id;

      if (!noteId || !NOTE_ID_PATTERN.test(noteId)) {
        // The spec says a missing resource is -32602, not an empty contents
        // array. A malformed id is missing too, so it gets the same answer.
        throw new ResourceNotFoundError(uri.href);
      }

      let note: Note | null;
      try {
        note = await env.NOTES.get<Note>(noteId, "json");
      } catch (error) {
        // Let the SDK report an internal error; the log keeps the detail.
        console.error(`notes: KV read failed for resource ${uri.href}`, error);
        throw error;
      }

      if (!note) {
        throw new ResourceNotFoundError(uri.href);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `${note.title}\n\n${note.body}`,
          },
        ],
      };
    },
  );

  // The prompt is the user-controlled primitive: the host lists it and a person
  // picks it, so its description is written for that person, not the model. The
  // messages it returns are written for the model.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarize Stockroom's notes, optionally on one topic, using the notes tools and resources.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .max(40, "Keep the tag to 40 characters or fewer.")
          .optional()
          .describe("Optional topic or keyword to focus on, such as pricing."),
      }),
    },
    ({ tag }) => {
      const topic = tag?.trim();
      const about = topic ? ` about "${topic}"` : "";

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Summarize Stockroom's notes${about}.`,
                "",
                "Use the notes tools, and any note:// resources the user attached to this conversation.",
                "1. Call list_notes to see which notes exist, with their ids and creation dates.",
                `2. Call get_note for each note that is relevant${about ? ` to "${topic}"` : ""}.`,
                "3. Write a short summary grouped by theme, and list the ids of the notes you used.",
                `4. If there are no notes${about}, say so and suggest create_note.`,
                "",
                "Do not invent notes, ids or details that are not in what you read.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

// The McpServer above is rebuilt for every HTTP request. Open
// subscriptions/listen streams are served by the handler instead, so a
// list-changed notification must be published on the handler's bus. A
// server-instance sendResourceListChanged() would go to a transport that no
// client is listening on.
function notifyNotesChanged() {
  handler.notify.resourcesChanged();
}

export default {
  fetch(request, workerEnv, ctx) {
    return handler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
