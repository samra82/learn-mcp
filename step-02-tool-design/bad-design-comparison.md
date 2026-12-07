# Bad design vs good design: `note` and `create_note`

`src/bad-design-example.ts` defines a deliberately bad tool called `note`. It is **not registered** in `src/index.ts`, so the running server only exposes the four real notes tools. The file is a reading exercise: open it beside `create_note`, then read this page.

## The two definitions

| | Bad: `note` | Good: `create_note` |
| --- | --- | --- |
| Name | `note` | `create_note` |
| Title | none | `Create note` |
| Description | none | Says to use it when the user asks to save, add, write or capture a note, and what it returns |
| Schema | `text?`, `id?`, `data?` — all optional, one `any` | `title` and `body` required, 1–120 and 1–10,000 characters |
| Behaviour | Reads when `id` is set, otherwise creates | Creates only |
| Output | A bare string | `content` text plus `structuredContent` matching `outputSchema` |
| Annotations | none | `readOnlyHint: false`, `destructiveHint: false` |
| Errors | Raw KV errors | `isError` text naming the fix |

## What the model actually sees

The model does not read your source. It receives the `tools/list` result: each tool's name, optional title and description, its JSON Schema, and its annotations. Everything else is invisible to it. That is why tool names, descriptions and schemas are treated as prompts: they are the only contract the model has.

Judge the bad tool by that contract and every field is a gap:

1. **The name carries no verb.** `note` could list, read, create or delete. Sitting beside `list_notes`, `get_note` and `delete_note`, it looks like it might be the general-purpose one, so it competes with all three instead of complementing them. `create_note` names its action.
2. **The description is missing.** With no sentence saying *when* to use it, the model has to infer intent from a noun. A description such as “Use when the user asks to save, add, write or capture a note” does the matching for it.
3. **The schema asks for nothing.** Optional fields tell the model that no information is needed, so calling `note` with `{}` is valid. Required `title` and `body` do two jobs: they stop an empty call and they tell the model it must collect a title and body from the user before calling at all.
4. **`data: z.any()` accepts anything.** The schema cannot reject a wrong shape, so the handler has to guess, and a bad call fails later or stores junk. Tight types move the failure to the schema, where the error says what to fix.
5. **One tool, two behaviours.** The same call reads or writes depending on whether `id` is present, and nothing in the contract says so. The model cannot predict the effect, and a client cannot warn the user about a write it cannot see.
6. **No output schema and no annotations.** There is nothing for a UI to render and nothing for a host to base a confirmation prompt on. `create_note` returns `{ id, title, createdAt }` and is marked as a write, so the host knows to ask before running it.

## A worked example

User: *“Note that the delivery address is 42 Elm Street.”*

- `create_note` matches the description (“save, add, write or capture”), and its required `title` and `body` tell the model exactly what to send: a short title and the address as the body.
- `note` matches only by the word “note”. The model may call it with `{ text: … }`, call it with `{ id: … }` thinking it reads, or skip it and use `create_note` anyway. Nothing in the contract settles it.

Reverse the question — *“What did I write about Elm Street?”* — and `note` becomes actively misleading, because it also reads. The model has no way to know that `list_notes` is the intended overview tool and `note` is not.

## Why the good version is called correctly more often

Correct tool choice is mostly a matching problem: map the user's words to a tool whose name and description describe that intent, then fill in a schema that says what is needed. The good tool makes each step explicit — a verb in the name, a “use when” sentence, required fields with limits, one behaviour, and a structured result. The bad tool leaves each step to guesswork, and guesses compound: one ambiguous choice in a four-tool server produces a wrong call, a retry, or a call that succeeds but stores the wrong thing.

This is a design argument, not a measured benchmark. If you want evidence from your own server, run a fixed set of prompts in Claude and ChatGPT and record which tool each one calls:

| Prompt | Correct tool |
| --- | --- |
| “Save a note that the Q3 stock count is due Friday.” | `create_note` |
| “What notes do I have?” | `list_notes` |
| “Read the note about the Q3 stock count.” | `get_note` |
| “Delete the note about the old supplier.” | `delete_note` |
| “Add a note titled ‘Returns policy’ with the text …” | `create_note` |

Five runs is enough to see the pattern; it is not enough to quote a percentage. If you do count, say how many prompts and how many runs, and keep the prompts in `NOTES.md` so the result can be reproduced.
