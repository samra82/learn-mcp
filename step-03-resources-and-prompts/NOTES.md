# Step 03 — Resources and Prompts

**Live MCP endpoint:** https://learn-mcp-step-03.stockroomsamra.workers.dev/mcp

Deployed 2026-12-08, version `a2a22c7e-1160-44c7-a96d-a9e73bc7bf14`. Checked against the deployed
Worker (not just `wrangler dev`): `tools/list` returns the four tools, `resources/templates/list`
returns `note://{id}`, `resources/list` and `resources/read` return a real note from the deployed KV
namespace, and `prompts/list` returns `summarize_notes`.

## What this step adds

- Every note is now a **resource** at `note://<note_id>`. `resources/templates/list` advertises
  `note://{id}`, `resources/list` lists the notes, and `resources/read` returns the note as plain text.
- `create_note` and `delete_note` publish `notifications/resources/list_changed` through
  `handler.notify.resourcesChanged()`.
- A **prompt**, `summarize_notes`, with one optional argument, `tag`.

The four tools from step 2 are unchanged. The same notes are reachable all three ways: as tools the
model chooses, as resources the app or user attaches, and through one prompt the user picks.

## Why MCP prompts are rarely used today

Prompts are **user-controlled**: the server publishes a named message template, and the host app has
to surface it, usually as a slash command or a menu item, for a person to pick. That is the first
problem. Every client has to build that menu itself, and many do not, so a server cannot rely on its
prompts ever being seen. Where they are shown, they are shown differently.

The second problem is what a prompt can do. It returns a fixed set of messages once and then it is
finished. It cannot load files, call tools, run code or wait for anything, and the model never picks
it on its own. Anything that needs several steps is better expressed as a tool, and anything that
should change the model's behaviour for a whole task is better expressed as instructions.

The third problem is duplication. People already keep their own instructions in project instructions,
custom instructions or saved prompts. A server prompt cannot see the conversation that is already in
progress, so it cannot adapt the way a person or the model can. In practice, most servers that shipped
prompts found that almost nobody opened the menu.

Prompts are still part of the spec in 2026-07-28 and are not deprecated, but adoption is low and MCP's
maintainers say they have largely fallen out of use. So this step keeps one small prompt to learn the
primitive, and the modern home for reusable procedures is a skill (step 10).

## How a skill served over MCP differs

A skill is a set of instructions, plus any supporting files or scripts, published by the server as
`skill://` resources. The server lists each skill with a short name and description; when a task
matches, the model reads the full instructions with `resources/read`, and only then. This is
"progressive disclosure": the cheap metadata is always visible, and the expensive body is loaded when
it is needed.

| | Prompt | Skill over MCP (step 10) |
| --- | --- | --- |
| Who picks it | The **user**, explicitly, from a menu | The **model**, when it recognises that the task matches |
| When it loads | At the moment it is picked, once | Metadata up front; the body loads mid-task, when needed |
| What it carries | Messages the host inserts into the conversation | Instructions plus supporting resources, so it can teach a procedure |
| Across clients | Needs the host to build a prompt menu | Rides on `resources/read`, so it works wherever resources are read; the Skills extension itself is still rolling out |
| Updating it | The user has to pick it again | The server updates it; the next read gets the new version |

So a prompt is a shortcut for a person ("run this canned request"), while a skill is knowledge the
model fetches for itself ("here is how to do this correctly"). The second works in more clients,
because it does not depend on a menu being drawn, and it survives the whole task instead of being one
message.

One consequence for this step's prompt: the model cannot read `note://` resources by itself, because
resources are attached by the host. That is why `summarize_notes` tells the model to use `list_notes`
and `get_note`, and mentions attached resources only as something the user may have added.

## Tool, resource or prompt? A feature-by-feature audit

The test is not "what does it do" but "who decides to use it" and "can it have side effects".

| Feature | Primitive | Who controls it | Why it belongs there | Move it? |
| --- | --- | --- | --- | --- |
| `list_notes` | Tool | Model | Parameterised (`limit`, `sort`), read-only, and called mid-task when the model needs ids. The user-facing index already exists as `resources/list`. | No |
| `get_note` | Tool | Model | The model has to read a note body during a task, with no user attachment. It overlaps the `note://` resource on purpose: same data, different controller. | No |
| `create_note` | Tool | Model, usually on the user's request | A write. Resources are read-only and prompts have no side effects, so a write can only be a tool. | No |
| `delete_note` | Tool | Model, usually on the user's request | Destructive write; `destructiveHint: true` warns the host. Never a resource or a prompt. | No |
| `note://{id}`, `resources/list`, `resources/read` | Resource (a template, advertised by `resources/templates/list`) | App or user | Read-only data at a stable address, attached deliberately by the person. The model cannot read it on its own, and that is the point. | No |
| `summarize_notes` | Prompt | User | A repeatable request a person starts and parameterises with `tag`. The server cannot summarise by itself: it has no model to call. | To a skill in step 10 |
| `notifications/resources/list_changed` | Protocol notification, not a primitive | Server | Tells a listening host that the list changed; `resources/list` stays authoritative. | No |
| Server `instructions` | Server metadata, not a primitive | Server, read by the model | Standing guidance about how the tools, resources and prompt fit together. | No |

`tag` deserves a note of its own: it is a **topic hint** for the prompt, not a stored field. If notes
ever get real tags, that is a data-model change (a field on the note, exposed through tool input and
resource metadata), not a reason to change which primitive the summary uses.

### The tempting moves, and why I would not make them

- **Turn `list_notes` and `get_note` into resources.** Wrong: resources are only read when the host
  attaches them, so "what notes do I have?" would stop working until the user attached something first.
  The tools are the model's route to the same data; the resource is the attachable view of one note.
- **Turn `create_note` and `delete_note` into prompts.** Prompts only return messages; they cannot
  write. A "capture a note" prompt would just tell the model to call `create_note`, one indirection for
  no gain, and a destructive action would lose its `destructiveHint`.
- **Turn `summarize_notes` into a tool.** The server has no model, so it cannot produce the summary;
  it would only return instructions. A tool also puts the decision in the model's hands, when starting
  the summary is exactly the step the user wants to take. A prompt fits that case now; a skill fits the
  "load the procedure when the task calls for it" case in step 10.
- **Add a `notes://index` resource.** `resources/list` already is the index; a second copy would drift
  from it and from `list_notes`.

### Two smaller observations (code, not primitives)

- `get_note` and the resource read both load one note from KV. They answer failures differently on
  purpose (a recoverable tool result with advice vs `-32602`), but a shared `loadNote()` helper would
  keep them from drifting when validation or storage changes.
- `get_note` returns `structuredContent`; the resource returns text. That is correct: tool results feed
  the model (and later widgets), while resource contents feed the host's attachment UI.

**Verdict:** nothing should move in step 3. The one planned move is `summarize_notes` → a skill in
step 10, for the reasons above, and in a real client build I would ship the skill and leave the prompt
out rather than shipping both. Tools remain the portable route to the same data.

For the next feature, the rule I will use: side effects or parameters the model chooses → **tool**;
read-only data a person attaches → **resource**; a reusable procedure → **skill** in step 10, with a
prompt only when a menu pick by the user is the point.

## Where resources actually show up in clients (checked 2026-12-08)

This is the part I had wrong at first, so it is worth writing down. A resource is **app-controlled**: the
server publishes it, and the *host* decides whether and how a person can put it into a conversation. The
server has done its job once `resources/list` and `resources/read` answer correctly; what a given app
does with that is the app's decision.

What I checked:

- **claude.ai and Claude Desktop.** [Anthropic's custom connectors article](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
  describes connectors as giving Claude **tools**, enabled per conversation from the **+** button in the
  composer, then **Connectors**. It documents no resource picker or attach menu. So there is no
  "attach note_... as a resource" button to find, and its absence is not a bug in this server.
- **ChatGPT.** Custom MCP servers expose tools. No resource attachment.
- **MCP Inspector.** Has a Resources tab: *List templates*, *List resources*, and *Read* a URI. This is
  the client that shows the primitive plainly, and this step's submission checklist explicitly accepts it
  ("in **Claude** and **ChatGPT** (or the MCP Inspector)").

So the evidence for step 3 is: the note read back in the Inspector, plus a real task in Claude and ChatGPT
that uses `list_notes` / `get_note` over the same data. The lesson is the answer to practice question 7:
hosts differ in how they surface resources and prompts, which is exactly why the same notes stay
reachable through tools.

## Why the list-changed notification only reaches some clients

`subscriptions/listen` is a long-lived stream served by the handler, and `handler.notify.resourcesChanged()`
publishes on that handler's in-memory bus. The `McpServer` is rebuilt for every request, so calling
`sendResourceListChanged()` on it would notify a transport no client is holding. And because Workers
run several isolates, a stream on one isolate does not hear about a write served by another. That is
fine here: the notification is only a hint, `resources/list` always re-reads KV and is authoritative,
and a client that misses one re-lists when it reconnects or when the list's cache expires. Cross-isolate
fan-out is a later problem (Durable Objects, step 11).

## Screenshots, and the note they show

The pictures show a note called **"Acme Distributors - Q4 pricing call"** (`note_58e66bf9a8ed`): a
call with a buying lead, the discount we offered, a January blocker and the next step. My first note was
called "Stockroom demo note" and its body said it was a test note; a picture of a note that only
describes itself proves less than a picture of real Stockroom work, so I replaced it on 2026-12-08.

| File | Shows | What it proves |
| --- | --- | --- |
| `claude.png` | Connector "Stockroom step 3 integration"; tools `list_notes` → `get_note`; the note's next step in the answer | Works in claude.ai / Claude Desktop |
| `chatgpt.png` | The same question answered through the connector | Works in ChatGPT |
| `mcp-inspector-resources.png` | Resources tab: template `note://{id}`, the note, its text, `RESOURCES/READ … OK` | The resource primitive and a real read |
| `mcp-inspector-prompts.png` | Prompts tab: `summarize_notes`, the message for `tag=pricing`, `PROMPTS/GET … OK` | The prompt, with its argument doing something |

The first three pictures were taken against the empty note and deleted; all four were then captured
against `note_58e66bf9a8ed`, so the table above is what the folder now contains.

The Inspector stands in for the note's attach menu, because neither client shows one (see above). The
`resources/list` lag after creating a note is the one place where KV's eventual consistency shows:
a brand-new key can take about a minute to appear in a list, even though reading it by id works at once.

## Reflection

> **Learned:** in MCP each primitive has one decider: the model chooses tools, the app chooses which
> resources to attach, and the user picks prompts. That is why my question was answered by `list_notes`
> and `get_note` — Claude cannot read `note://` by itself, it can only call tools.

**difficult:** I asked for "Stockroom demo note" when the stored note had a different title, and the note I
> had made had no body, only the title repeated. I reworded the question before I saw that the model was
> right and the data was empty, and fixed it by writing a real note. The second problem was hunting for
> an attach button in Claude: the app decides what it shows, so nothing was wrong on my side.

 **Next on my own:** read Cloudflare's "How KV works" consistency section and the `list()` docs, then
> time how long a new note takes to appear in `resources/list` compared with reading it by id, to see
> that KV is eventually-consistent and the instant read was luck, not a promise.


