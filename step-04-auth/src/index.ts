import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, type Auth } from "./auth";
import { renderConsentPage } from "./consent";
import { renderLoginPage } from "./login";
import { resolveTenant, type TenantContext } from "./tenant";

// Notes live in Workers KV, never in a module-level variable. Cloudflare runs
// many copies of this Worker (and restarts them), so in-memory notes would
// disappear and the copy handling the next request would not see them.
//
// Every key carries the company and the owner:
//
//   org:<orgId>:user:<userId>:note:<noteId>
//
// Neither part comes from a tool argument, so no request can address another
// company's keys or another person's notes, even with a guessed note id.
function notePrefix(tenant: TenantContext): string {
  return `org:${tenant.orgId}:user:${tenant.userId}:note:`;
}

function noteKey(tenant: TenantContext, noteId: string): string {
  return `${notePrefix(tenant)}${noteId}`;
}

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

// The request path always resolves an identity before a tool can run, so this
// is a defensive answer rather than an expected one.
function noIdentity() {
  return errorResult(
    "This request has no verified identity, so the server cannot tell who is calling or which company's notes to use. Reconnect and sign in again.",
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

async function listSummaries(tenant: TenantContext): Promise<NoteSummary[]> {
  const summaries: NoteSummary[] = [];
  const prefix = notePrefix(tenant);
  let cursor: string | undefined;

  // KV list returns at most 1000 keys per page, so follow the cursor. The
  // prefix is what makes this "only my notes": other users' keys do not match.
  for (;;) {
    const page = await env.NOTES.list<NoteMetadata>({
      prefix,
      ...(cursor ? { cursor } : {}),
    });

    for (const key of page.keys) {
      summaries.push({
        // The KV key is org:…:user:…:note:<id>; the model only ever sees <id>.
        id: key.name.slice(prefix.length),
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
async function listNotesAsResources(tenant: TenantContext) {
  let summaries: NoteSummary[];
  try {
    summaries = await listSummaries(tenant);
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

/**
 * The identity of the caller, already verified and resolved for this request.
 *
 * `authInfo` is the SDK's per-request channel from the HTTP layer to the server
 * factory. We carry the tenant context on it so every tool built by
 * `createServerWithAuth` sees the same user, company and role.
 */
export type McpIdentity = AuthInfo & { tenant?: TenantContext };

function createServerWithAuth(ctx: { authInfo?: AuthInfo }) {
  const identity = ctx.authInfo as McpIdentity | undefined;
  const tenant = identity?.tenant;

  // Resources have no per-item error slot, so a missing identity throws and the
  // SDK reports an internal error. Tools use noIdentity() instead, which the
  // model can read and act on.
  function requireTenant(): TenantContext {
    if (!tenant) throw new Error("This request has no verified identity.");
    return tenant;
  }

  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom notes are stored in Workers KV, scoped to the signed-in user. Use list_notes to see note ids and titles, get_note to read one note's body, create_note to add a note, and delete_note to remove one. The same notes are also resources at note://<id>, which the user can attach to the conversation, and the summarize_notes prompt gives the user a ready-made summary request. Use whoami to see which user and company this connection belongs to, and list_company_members (admins only) to see the people in that company.",
    },
  );

  // A small read-only tool that shows what the server knows about the caller.
  // It exists so a signed-in user (and we, while testing a deployment) can see
  // which company this connection is scoped to and what role the server
  // resolved, without reading any notes. Neither value comes from the model.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show the signed-in user's id, the company this connection is scoped to, and the user's current role in that company. Use when the user asks who they are signed in as or which company they are working in. Reads no notes and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string().describe("The signed-in user's id."),
        orgId: z.string().describe("The company this connection is scoped to."),
        role: z.enum(["admin", "member"]).describe("The user's current role in that company."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!tenant) return noIdentity();

      return {
        content: [
          {
            type: "text",
            text: `Signed in as ${tenant.userId} in company ${tenant.orgId} with role ${tenant.role}.`,
          },
        ],
        structuredContent: tenant,
      };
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
      if (!tenant) return noIdentity();

      let summaries: NoteSummary[];
      try {
        summaries = await listSummaries(tenant);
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
      if (!tenant) return noIdentity();

      let note: Note | null;
      try {
        // Another user's note id simply does not exist under this user's
        // prefix, so the answer is the same "not found" as a mistyped id. That
        // avoids confirming that a note exists for someone else.
        note = await env.NOTES.get<Note>(noteKey(tenant, id), "json");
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
      if (!tenant) return noIdentity();

      const note: Note = {
        id: newNoteId(),
        title,
        body,
        createdAt: new Date().toISOString(),
      };

      try {
        await env.NOTES.put(noteKey(tenant, note.id), JSON.stringify(note), {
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
      if (!tenant) return noIdentity();

      try {
        // Read first so a wrong id gets a clear error instead of a silent no-op.
        // The key is scoped to this user, so another user's note is "missing".
        const note = await env.NOTES.get<Note>(noteKey(tenant, id), "json");

        if (!note) {
          return missingNote(id);
        }

        await env.NOTES.delete(noteKey(tenant, id));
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

  // Admin-only. The role check runs in the handler on every call: hiding a tool
  // from a member's tool list is not a permission, because a client can call a
  // tool by name. The company comes from the verified token, never an argument,
  // so an admin can only ever see their own company's people.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the signed-in user's company with their role. Admins only: a member's call returns a forbidden error. Use when an admin asks who is in the company or who has which role. Returns userId, name, email and role.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1, "Use a limit of at least 1.")
          .max(100, "Use a limit of at most 100.")
          .default(50)
          .describe("Maximum members to return. Between 1 and 100."),
      }),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.enum(["admin", "member"]),
          }),
        ),
        total: z.number().int().describe("Total members in the company before applying limit."),
        truncated: z.boolean().describe("True when more members exist than were returned."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      if (!tenant) return noIdentity();

      if (tenant.role !== "admin") {
        return errorResult(
          'Forbidden (403): only an admin of this company may list its members. Your role is "member". Ask a company admin to do this, or to make you an admin.',
        );
      }

      try {
        const totalRow = await env.AUTH_DB.prepare(
          "SELECT COUNT(*) AS total FROM member WHERE organizationId = ?",
        )
          .bind(tenant.orgId)
          .first<{ total: number }>();

        const rows = await env.AUTH_DB.prepare(
          `SELECT m.userId AS userId, m.role AS role, u.name AS name, u.email AS email
             FROM member m
             JOIN user u ON u.id = m.userId
            WHERE m.organizationId = ?
            ORDER BY u.name COLLATE NOCASE, m.userId
            LIMIT ?`,
        )
          .bind(tenant.orgId, limit)
          .all<{ userId: string; role: string; name: string; email: string }>();

        const members = (rows.results ?? []).map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          // Same collapse as the tenant module: anything unexpected is a member.
          role: row.role === "admin" ? ("admin" as const) : ("member" as const),
        }));

        const total = totalRow?.total ?? members.length;
        const truncated = total > members.length;

        const listText =
          members.length === 0
            ? "This company has no members."
            : members.map((member) => `- ${member.name} (${member.email}) — ${member.role}`).join("\n");

        return {
          content: [
            {
              type: "text",
              text: truncated
                ? `${listText}\n\nShowing ${members.length} of ${total} members.`
                : listText,
            },
          ],
          structuredContent: { members, total, truncated },
        };
      } catch (error) {
        console.error("members: D1 query failed", error);
        return errorResult(
          "Could not list the company's members right now. Tell the user the lookup failed and try again once.",
        );
      }
    },
  );

  // One template covers every note. Its `list` callback is what resources/list
  // returns; read is what happens when the host attaches note://<id>. Both are
  // scoped to the caller's prefix, so the list shows only their notes.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: () => listNotesAsResources(requireTenant()),
    }),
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
        note = await env.NOTES.get<Note>(noteKey(requireTenant(), noteId), "json");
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

const mcpHandler = createMcpHandler(createServerWithAuth);

// The McpServer above is rebuilt for every HTTP request. Open
// subscriptions/listen streams are served by the handler instead, so a
// list-changed notification must be published on the handler's bus. A
// server-instance sendResourceListChanged() would go to a transport that no
// client is listening on.
function notifyNotesChanged() {
  mcpHandler.notify.resourcesChanged();
}

// ============================================================================
// Authentication
// ============================================================================

/**
 * Protects `/mcp` and hands the verified token claims to the MCP handler.
 *
 * `requireMcpAuth` must be given the auth *instance*: it reads that instance's
 * context for the issuer and the local JWKS. So the wrapper is built inside the
 * request, where `env` exists — a Worker's D1 binding and secrets are
 * request-time values, never module-level ones.
 */
function protectMcp(env: Env, baseURL: string, auth: Auth) {
  return requireMcpAuth(
    auth,
    // Runs only after the token's signature, issuer, audience, expiry and
    // scopes have been verified.
    async (request: Request, claims: JWTPayload) => {
      // A valid token is not enough: the person must still belong to the
      // company the token was issued for. This lookup happens per request, so
      // a removal or demotion applies to the very next call, and a token can
      // never be used to reach another company.
      const resolved = await resolveTenant(env.AUTH_DB, claims);
      if (!resolved.ok) {
        return tenantError(resolved.status, resolved.message);
      }

      const identity: McpIdentity = {
        token: request.headers.get("authorization")?.slice(7) ?? "",
        clientId: (claims.azp as string) ?? "",
        scopes: readScopes(claims),
        expiresAt: claims.exp ? claims.exp * 1000 : undefined,
        resource: new URL(`${baseURL}/mcp`),
        tenant: resolved.tenant,
      };

      return mcpHandler.fetch(request, { authInfo: identity });
    },
    { resource: `${baseURL}/mcp`, requiredScopes: ["mcp:tools"] },
  );
}

/**
 * A JSON-RPC error for a caller whose token is valid but who may not act for
 * that company. It is not a `WWW-Authenticate` challenge: signing in again as
 * the same person would not help.
 */
function tenantError(status: 401 | 403, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function addMcpCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Session-Id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mcpPreflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Accept, Authorization, Content-Type, Last-Event-ID, MCP-Method, MCP-Name, MCP-Protocol-Version, MCP-Session-Id",
      "Access-Control-Max-Age": "86400",
    },
  });
}

// OAuth access tokens carry `scope`; some providers also emit `scopes`.
function readScopes(claims: JWTPayload): string[] {
  const raw = claims.scope ?? claims.scopes;
  return typeof raw === "string" ? raw.split(" ").filter(Boolean) : [];
}

async function handleLogin(
  request: Request,
  auth: Auth,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }

  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") === "signup" ? "signup" : "signin";

  // The whole query string is the signed OAuth request (client_id,
  // redirect_uri, scope, code_challenge, sig, ...), not a single parameter.
  // `mode` is ours, so remove it before handing the rest back as a hidden
  // field: the signature covers these parameters and an extra one would break
  // verification.
  const oauthParams = new URLSearchParams(url.searchParams);
  oauthParams.delete("mode");

  return new Response(renderLoginPage({ oauthQuery: oauthParams.toString(), mode }), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

async function handleConsent(
  request: Request,
  auth: Auth,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    // Same as the login page: the URL's query string is the signed
    // authorization request. Better Auth verifies it when the decision is
    // submitted, so the values here are only for display.
    const clientId = url.searchParams.get("client_id") ?? "";
    const scopes = (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean);

    return new Response(
      renderConsentPage({
        oauthQuery: url.searchParams.toString(),
        clientName: displayNameFor(clientId),
        clientId,
        scopes,
      }),
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  // The HTML form posts urlencoded data, but Better Auth's consent endpoint
  // takes JSON. Translate rather than asking the page to run JavaScript.
  const form = await request.formData();
  const body = JSON.stringify({
    accept: form.get("consent") === "allow",
    oauth_query: String(form.get("oauth_query") ?? ""),
  });

  const headers = new Headers(request.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("Content-Length");

  const response = await auth.handler(
    new Request(new URL("/api/auth/oauth2/consent", request.url), {
      method: "POST",
      headers,
      body,
    }),
  );

  if (!response.ok) {
    // A bad or expired signature lands here. Pass Better Auth's explanation
    // through instead of showing a false success.
    return response;
  }

  // The consent endpoint answers with { redirect: true, url } rather than a
  // real redirect, so turn it into one for the browser.
  const result = (await response.json()) as { url?: string };
  if (!result.url) {
    return new Response("Consent was recorded but no next step was returned.", { status: 500 });
  }

  return new Response(null, { status: 302, headers: { Location: result.url } });
}

// A readable label for the client: its hostname when the client id is a CIMD
// URL, otherwise the registered id.
function displayNameFor(clientId: string): string {
  if (!clientId) return "An application";
  try {
    return new URL(clientId).hostname;
  } catch {
    return clientId;
  }
}

// ============================================================================
// Main fetch handler
// ============================================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    const auth = await getAuth(env);
    const baseURL = (env.BETTER_AUTH_URL ?? url.origin).replace(/\/$/, "");

    // 1. Better Auth API routes (/api/auth/*), which also serve the OAuth
    // token, authorize and JWKS endpoints.
    if (path.startsWith("/api/auth/")) {
      return auth.handler(request);
    }

    // 2. Sign-in and consent pages the mcp() plugin redirects to.
    if (path === "/login") return handleLogin(request, auth);
    if (path === "/consent") return handleConsent(request, auth);

    // 3. Discovery metadata. Clients fetch these before they have a token, so
    // they must stay public: RFC 8414 (authorization server), RFC 9728
    // (protected resource) and OIDC configuration.
    if (path.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // 4. The MCP endpoint itself. No token means a 401 carrying the RFC 9728
    // `WWW-Authenticate` challenge, which is how Claude and ChatGPT discover
    // where to sign in.
    if (path === "/mcp") {
      if (request.method === "OPTIONS") return mcpPreflightResponse();
      return addMcpCorsHeaders(await protectMcp(env, baseURL, auth)(request));
    }

    // 5. Health check.
    if (path === "/" || path === "/health") {
      return new Response(JSON.stringify({ status: "ok", service: "learn-mcp-step-04" }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * Test seam: run the MCP handler with an identity that has already been
 * verified.
 *
 * The Worker path (`protectMcp`) verifies the access token first. Tests that
 * focus on tool behaviour skip that step and pass the identity in directly;
 * tests that cover the auth layer call the Worker itself and get a 401.
 */
export function fetchMcpAs(request: Request, identity: McpIdentity): Promise<Response> {
  return mcpHandler.fetch(request, { authInfo: identity });
}
