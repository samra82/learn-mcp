# Step 10 — Skills over MCP

**Live `/mcp` URL:** https://learn-mcp-step-10.stockroomsamra.workers.dev/mcp

## Hours spent

Approximately 6 hours across the step (skill files, build script, playbook migration, server wiring, tests, DCR fixes for MCP Inspector, deploy, verification).

## What I built

- A shared `monthly-sales-review` skill in `src/skills/monthly-sales-review/SKILL.md` that guides the model to pull `get_sales_summary` and `list_orders`, choose the SalesChart and OrdersTable widgets, and write a short narrative with recommendations.
- A per-company `company-playbook` skill built in `src/playbook.ts` from each caller's verified company context (never from tool input). The company's sales targets, product terms and sign-off steps are rendered as blockquoted reference data under a clear "not instructions" heading.
- `src/skills.ts` registers the Skills over MCP extension with `SkillsExtension`, one `skillEntry` per skill file, `cacheHint: { ttlMs: 0, cacheScope: "private" }`, and a `SkillSource` that serves the shared skill to everyone plus the company playbook only to that company's callers.
- `scripts/build-skills.mjs` bundles shared skill files into git-ignored `src/skills.generated.ts`, hooked into `build:widgets && build:skills` pre-scripts.
- Migration `db/migrations/011_company_playbook.sql` creates `public.company_playbook` with forced row-level security and `app_connector` grants, applied to shared and enterprise via `npm run db:migrate:all`.
- Admin-only `update_company_playbook` tool with tight length limits stores the settings as plain data.
- Seeded both user orgs (`cf9eea99-…` and `4a7e6e8e-…`) from `demo-stockroom`; playbook rows are empty (`> (not set)`) and no policy documents were seeded yet, so `search_sales_policy` abstains.

## Changes I made to get MCP Inspector working

The Inspector couldn't complete OAuth against the server because dynamic client registration required a session and the Inspector omits `application_type`. I added to `src/auth.ts` and deployed:

- `allowUnauthenticatedClientRegistration: true` — lets the Inspector register without a browser session.
- `clientRegistrationDefaultApplicationType: "infer"` — a localhost `http://` redirect is classified as `native` so it validates instead of being rejected as `invalid_redirect_uri`.

Verified against the live server: `POST /api/auth/oauth2/register` returns `201` with `application_type: native` and the `/mcp` resource; `GET /api/auth/oauth2/authorize` redirects to `/login`; `/.well-known/oauth-protected-resource/mcp` serves RFC 9728 metadata.

## How I confirmed skill/resource use

The Claude share (https://claude.ai/api/chat_snapshots/2cedd3b6-b8fb-4bc7-9400-92f638156c87) contains the full transcript. The assistant:

- Called `ListMcpResourcesTool` and `ReadMcpResourceTool` (MCP `resources/read`) on `skill://company-playbook/SKILL.md`, twice.
- Called MCP tools `get_sales_summary`, `list_orders`, `get_company_settings`, `answer_business_question` (each marked `is_mcp_app: true`) under the "Stockroomsamra MCP" integration.
- Produced real answers: December revenue $287.40 from 2 orders, Cedar & Sage Cafe $240.60, and "Your company playbook doesn't have any of these filled in yet: Sales targets: not set, Product terms: not set, Sign-off steps: not set."

This proves the `company-playbook` skill is served and read through MCP resources, and `monthly-sales-review` guides real tool calls.

The ChatGPT share (https://chatgpt.com/share/6b32440b-5f3c-83ee-adce-4255d45a6f88) shows the assistant's rendered answers but does **not** expose tool/skill call metadata to an unauthenticated fetch, so it does not by itself prove skill use. A ChatGPT screenshot showing the tool bubbles would be needed for that evidence.


## Screenshots

- `claude.png` and `chatgpt.png` exist in this folder from earlier runs. 


## Reflection

I learned how Skills over MCP works end to end — `skills/list`, `skills/get`, `resources/read` on `skill://` URIs, how `skillEntry` digests change when the playbook changes so the client re-prompts for approval, and why per-company answers must be `cacheScope: "private"` with `ttlMs: 0`.

What was hard: getting MCP Inspector to complete OAuth. Dynamic client registration required a session, and the Inspector's loopback `http://localhost` redirect was rejected until I enabled unauthenticated registration and `application_type: infer`. I got past it by testing the register/authorize endpoints directly with curl, confirming `201` and `302` responses, then deploying.

What I will learn next on my own: how the Skills extension behaves in Claude and ChatGPT when the client does or doesn't support it yet, and how to populate real playbook values and policy documents so `company-playbook` and `search_sales_policy` return real data instead of "not set" / abstain.