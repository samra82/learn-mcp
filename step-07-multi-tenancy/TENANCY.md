# Tenancy decision record: Stockroom's sales server

**Status:** accepted (step 7). **Decision owner:** the FDE building Stockroom's server.
**Sources:** [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book lessons
[18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/),
[18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/),
[18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/),
[18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/),
[19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/),
[19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/),
[19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/),
[19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/),
[19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/).

## The decision

Stockroom's sales server gives **every new company shared tables with forced
row-level security (RLS)** in one Neon Postgres database. A company moves to a
**dedicated Neon database with its own Hyperdrive config** only when there is a
written reason: a contract that requires its data in its own database or region,
or a workload that would slow other companies down. The first such customer is
the large retailer that insists on its own database and its own sign-in.

**Schema per company is rejected.** It would multiply every migration by the
number of companies, strain the database's catalog, and still depend on the
connection being pointed at the right schema — without the stronger isolation
of a database of its own.

The choice is made **per kind of customer, behind one tenant router**. No tool
knows which tier a company is on, so moving a company between tiers changes the
router's answer, not the tools.

## The three models compared

| | 1. Shared tables + RLS (Stockroom's default) | 2. Schema per company | 3. Database / Neon project per company (Stockroom's enterprise tier) |
| --- | --- | --- | --- |
| **What it is** | One set of tables; every row carries `org_id`; one policy per table filters and checks `org_id = current_setting('app.tenant_id', true)` | One database, with a separate named set of tables (a schema) per company | One Neon database (in practice its own Neon project) per company, reached through its own Hyperdrive config |
| **Isolation** | The database blocks a wrong or missing filter: policies are `FORCE`d on every business table (`USING` and `WITH CHECK`), and a query with no company set sees zero rows | Depends on the connection always using the right schema; Postgres does not refuse a query that names another company's schema | Strongest: separate database, separate compute and separate credentials; one company cannot reach another's tables at all |
| **Cost** | Cheapest: an extra company adds a few rows | Adds tables and catalog entries; shares the same compute and database | One project per customer; empty projects are nearly free (scale-to-zero), active ones pay for their own compute |
| **Migrations** | One numbered migration (`001`–`008` today) runs once | Every migration runs once per schema; thousands of schemas make the catalog slow | The same migrations run once per database, so they need an automated runner that reaches every tenant database |
| **Noisy neighbours** | All companies share compute: one company's large import can slow everyone, so per-company limits come first and a dedicated tier is the escape hatch | Shares compute with everyone else, same risk | Each company has its own compute, so a spike for one cannot slow the others |
| **Backups** | One database-wide point-in-time recovery (PITR) for everyone; restoring rewinds every company | One database-wide PITR for everyone | Per-project PITR and restore without touching the rest of the fleet; export and delete are simple |
| **Compliance** | Data sits in one region and database; export/delete by `org_id` runs through the policies | Same as shared tables, with many schemas to manage | A customer's project can live in a region its contract requires; the strongest story for a compliance review |
| **What still depends on the application** | The single place that sets `app.tenant_id` (`forTenant`), and who holds the connector role's password. RLS trusts the setting, so a tool that takes a company from input would defeat it | The schema the connection is set to use | Which connection string the tenant router opens |

The Neon guide leans toward a project per customer when a product needs strong
isolation, per-customer backups or regional compliance. The book's rule (19.7)
is to start every company on shared tables and move one out only for a reason
you can write down. Stockroom follows the book: shared by default, and the
Neon-style project-per-customer model for the enterprise tier.

## How Stockroom enforces it

- **The company comes only from the verified token.** `auth.ts` puts `org_id`
  in the access token when the client connects (the active organization, or the
  user's personal company). No tool, resource or prompt accepts an `org_id` or
  `user_id` as input. A user with two companies reconnects and picks the other
  company; there is no switch-company tool.
- **One tenant module per request.** `src/tenant.ts` resolves
  `{ userId, orgId, role, tier, databaseBinding }` once per request, after
  the token is verified. It re-reads the user's membership and role from the
  `member` table on **every** request, so a removed member or demoted admin
  loses access on their next call, not when their token expires.
- **One company per transaction.** `src/db.ts`'s `forTenant` runs every tool's
  queries inside a transaction that sets `app.tenant_id` with
  `set_config(..., true)`, using the company from the tenant context. Because
  the setting is local to the transaction, a pooled Hyperdrive connection never
  carries one company into the next call. Hyperdrive query caching stays off:
  the cache keys on SQL text and cannot see the transaction's company.
- **The database is the second lock.** Forced RLS on every business table means
  a query that forgets `WHERE org_id = $1` still sees only the current company's
  rows. The `app_connector` role has `NOBYPASSRLS`, no schema ownership and no
  `TRUNCATE`.
- **The tenant router.** `public.tenants` in the shared database (`org_id`,
  `tier`, `database_binding`, migration `007_tenants.sql`) is the registry the
  router reads before it knows which database to open. A company with no row
  is on shared tables (`HYPERDRIVE`); an enterprise company has a row naming
  `dedicated` and `HYPERDRIVE_ENTERPRISE`. `src/tenant-router.ts` reads the
  caller's row inside a transaction with `app.tenant_id` set, so forced RLS
  lets it see only that company's route, validates that tier and binding
  agree, and builds a client for that binding. Tools keep calling `forTenant`
  and never branch on the tier or binding. The connector role may `SELECT`
  only its own `tenants` row and cannot `INSERT`, `UPDATE`, `DELETE` or
  `TRUNCATE` it; changing a company's route is an owner migration, not a tool
  call.
- **The dedicated database and migrations.** The enterprise database
  `stockroom_enterprise` is a separate Neon database behind its own
  `HYPERDRIVE_ENTERPRISE` Hyperdrive config (query caching off), created in
  the same Neon branch for this step; the router and binding stay the same if
  it later moves to its own Neon project. The same numbered files in
  `db/migrations/` apply to both databases, and `npm run db:migrate:all`
  migrates the shared database plus every configured dedicated binding using
  owner connection strings from the git-ignored `.dev.vars`. Both databases
  have forced RLS on all seven tables that carry `org_id` (`customers`,
  `categories`, `products`, `orders`, `order_items`, `company_settings` and
  `tenants`).
- **Names carry the company too (prompt 3).** Helpers build every key and name
  from the verified context: `tenantKey(ctx, …)` for KV keys (for example
  `org:<orgId>:settings`), `tenantObjectName(ctx)` for Durable Objects, and a
  `TenantEnvelope { orgId, userId, requestId }` carried by queue messages,
  Workflow parameters, tasks and events. Background handlers re-check the
  user's current membership and role before each consequential action.
- **Errors do not reveal other companies.** A row that exists for another
  company and a row that exists nowhere produce the same "not found" answer, so
  a reply never tells one company that another company's record exists.
- **Logs never hold rows.** Log lines name the company, user, app, tool, outcome
  and duration; never tokens, inputs, results, SQL or connection strings.
- **Closing a company reaches every store.** Deletion must stop new tokens,
  remove its rows in Neon (shared rows by `org_id`, or its own database), its
  KV keys under its prefix and its Durable Objects, then record what was done.

### Invitations: a limit written down

The server sends no email, so an invitation is created inside the inviting
admin's company (`invite_member`, admin only, through Better Auth's database
adapter) and returns a link to this server's `/accept-invitation` page for the
admin to share. The link is the only delivery.

The invitee can accept it only:

- **signed in to this server in a browser** with the account whose email matches
  the invitation's email (compared case-insensitively). A visitor without a
  session sees only a sign-in form, no invitation details, and a user signed in
  as a different email gets a 403 that does not reveal the company or the
  invited address;
- **when that account's email is marked verified.** The server sends no
  verification email either, so accounts created through `/api/auth/sign-up`
  start unverified and accept nothing until an operator verifies them; tests seed
  verified accounts directly;
- **while the invitation is still pending and unexpired** (Better Auth's default
  48-hour expiry). Accepting claims the invitation atomically, so a second tab
  or a replayed link gets "no longer pending" instead of a second membership;
- **while the company is below Better Auth's 100-member limit**, and with a role
  this server uses (`member` or `admin`).

Inviting also refuses an existing member of the company, a second pending
invitation for the same email and company, and a company that already has 100
pending invitations. Removing a member (`remove_member`, admin only) deletes the
membership row through the same adapter, so the removed person's next MCP request
fails `resolveTenant`'s membership check with a 403; the company's last admin
cannot be removed. A member who calls any of these admin-only tools gets a clear
`Forbidden (403)` error. The accept page sets the joined company as the browser
session's active company but leaves existing MCP connections on the company
their token was issued for: the new member disconnects and reconnects their
MCP app to work in it.

### Per-company single sign-on, and the company picker (prompt 6)

Step 4's SSO note was an optional setup description: the server had no SSO
endpoints, and a provider was not tied to a company. Step 7 links **one
company's OIDC identity provider to that organization**, so staff who sign in
through it land in the company with the `member` role.

- **An admin links it from a signed-in browser page, not a tool.**
  `/company-sso` lists only the companies where the signed-in user is an admin
  and posts the provider's `providerId`, issuer, email domain, client ID and
  (optionally) client secret to Better Auth's `registerSSOProvider` with that
  company's `organizationId`. The plugin re-checks membership and the admin
  role itself, so a tampered form cannot link a provider for another company;
  a member gets `403`, and an admin of another company gets `403 "not a member
  of company ..."`. The secret is typed in the admin's own browser, stored in
  D1, never logged and never rendered back; the page's provider table shows
  only the viewer's own companies' providers.
- **The issuer's origin must be allowlisted.** `SSO_TRUSTED_ORIGINS` (optional,
  comma-separated origins) is appended to Better Auth's `trustedOrigins`, so
  the plugin will only fetch OIDC discovery and accept endpoints on origins the
  operator named. With it unset, no external issuer can be linked.
- **Staff land in the company as `member`.**
  `sso({ organizationProvisioning: { defaultRole: "member" } })` adds a
  first-time SSO user to the provider's organization as `member` (`admin` only
  by an explicit role change). The user-create hook skips the personal company
  for an email domain a linked provider covers, so SSO staff get their
  employer's company, not an empty personal one.
- **A user in two companies picks at connect time.** After any sign-in
  (password or SSO) that leaves the browser session signed in, the OAuth
  provider's `postLogin.shouldRedirect` sends a user with two or more
  memberships to `/select-company` the first time this connection authorizes.
  The page lists only their own companies; posting a choice re-checks
  membership in D1, stores it as the session's active organization (refreshed
  session cookies), and resumes authorization through
  `/api/auth/oauth2/continue`, where `consentReferenceId` reads that active
  organization (membership re-checked) and the access token's `org_id` follows.
  One token = one company: to work in the other, the user reconnects and picks
  again. A user with a single company skips the picker. `resolveTenant` still
  re-checks membership and role on every request, so removing or demoting them
  takes effect on the next call, not at the next reconnect.

## Where the server touches company data, and how each gets the tenant

| Touchpoint | Where | How it gets the tenant context |
| --- | --- | --- |
| **MCP request entry** | `src/index.ts` `protectMcp` calls `resolveTenant(env, claims)` and attaches `tenant` to `McpIdentity` on `authInfo` | Membership and role come from the D1 `member` table; tier and binding come from the shared Neon `public.tenants` row through `src/tenant-router.ts`; a failed lookup returns a JSON-RPC 401/403/500 before any tool runs |
| **Tenant registry (Neon)** | `public.tenants` in the shared database, created by `db/migrations/007_tenants.sql` | `src/tenant-router.ts` reads the caller's row in a transaction with `app.tenant_id` set; forced RLS exposes only that company's row and the connector role has `SELECT` only; a missing row defaults to `shared` / `HYPERDRIVE` |
| **Token claims** | `src/auth.ts` `customAccessTokenClaims` | `org_id` is bound at connect time from `referenceId` (the active organization the client asked for) or the user's earliest membership (personal company) |
| **Existing tools** | `whoami` and `list_company_members` in `src/index.ts`; `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` in `src/sales.ts` | All read `tenant` from the per-request identity. `whoami` reports the resolved context; `list_company_members` filters D1 by `tenant.orgId` and requires `tenant.role === "admin"`; every sales tool calls `forTenant` with `tenant` and filters `org_id = $1`, never inspecting `tier` or `databaseBinding` |
| **Company tools** | `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` in `src/company.ts` | `list_my_companies` reads only `tenant.userId`'s memberships and tells the user to reconnect to switch (no tool changes the company); settings are read and written in Neon under `tenant.orgId` via `forTenant` and cached in KV under `tenantKey(ctx, "settings")`, cleared on update, with `update_company_settings` re-checking `tenant.role === "admin"`; `invite_member` and `remove_member` re-check `tenant.role === "admin"` and write through Better Auth's organization adapter for `tenant.orgId` only |
| **MCP resources** | none registered today | Any future resource must be registered per request with the same `tenant` context, never from module-level data |
| **MCP prompts** | none registered today | Same rule as resources |
| **Workers KV** | `SETTINGS_KV` binding in `cloudflare.config.ts` (title `learn-mcp-step-07-settings`), used by `get_company_settings` and `update_company_settings` in `src/company.ts` | Cache only, never the source of truth: every key starts with `org:<orgId>:` through `tenantKey(ctx, "settings")`, the value is re-validated on read and falls back to Neon on a miss or error, an admin update clears the key, and caller-dependent tool results are returned with `_meta.cacheScope: "private"` |
| **Business database (Neon)** | `src/db.ts` `forTenant` asks `src/tenant-router.ts` for the client and sets `app.tenant_id` for one transaction | The router picks `HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE` from the per-request tenant context; `tenant.orgId` is bound as a parameter; tool code stays tier-blind and only receives `query` |
| **Auth database (D1)** | `src/auth.ts` (`findPersonalOrgId`, `ensurePersonalOrg`), `resolveTenant`, `list_company_members` and the company tools in `src/company.ts` | Queries are filtered by `tenant.orgId` or `tenant.userId`; no cross-company reads; membership and role are re-checked on every request; `invite_member`, `remove_member` and the accept page write through Better Auth's organization adapter scoped to `tenant.orgId` only |
| **Logs** | `src/db.ts` and `src/tenant-router.ts` log only the Postgres error code and ignore the socket-close event during their own cleanup; `src/auth.ts` and `src/index.ts` log failure messages without row data | Log lines carry the company and user once logging is added; never tokens, SQL, rows or connection strings |
| **Company life** | `invite_member` and `remove_member` in `src/company.ts`; the accept page in `src/invitation.ts`; closing a company (documented above) | Invites and removals run inside the caller's tenant context with `tenant.role === "admin"` re-checked; the accept page acts only for the signed-in, email-verified invitee whose email matches the invitation, claims the invitation atomically and rolls it back to pending if adding the member fails |
| **Scripts** | `scripts/migrate.mjs`, `scripts/migrate-all.mjs`, `scripts/create-dedicated-database.mjs` and `scripts/seed.mjs` connect as the owner with `DATABASE_URL` (and `DATABASE_URL_ENTERPRISE` for the dedicated database) | `npm run db:migrate:all` runs the same numbered files against the shared database and every configured dedicated binding, including bindings named in `public.tenants`; migrations set the demo company while seeding |
| **Background work helpers** | `tenantKey`, `tenantObjectName` and `TenantEnvelope` in `src/tenant.ts`, with unit tests | Built from the verified tenant context and carried into every later step's keys, objects, messages, runs, tasks and events |
| **Sign-in, consent and invitation pages** | `src/login.ts`, `src/consent.ts`, `src/invitation.ts`, `src/html.ts`, `src/oauth-network.ts` | Handle the user's session and OAuth only; the invitation page checks the signed-in email, verification status, pending state and expiry before adding a `member` row for the invitation's company, and reads no business data |
| **Per-company SSO and company picker** | `src/company-sso.ts` (`/company-sso`, `POST /sso-signin`), `src/picker.ts` (`/select-company`), `src/auth.ts` (`sso`, `postLogin`, `SSO_TRUSTED_ORIGINS`) | Both pages require a signed-in browser session; `/company-sso` lists only companies where the viewer is an admin and registers a provider only for one of those, with the plugin re-checking the admin role; `/select-company` lists only the viewer's memberships, re-checks the chosen company in D1 before storing it as the session's active organization, and the token's `org_id` comes from that choice only through Better Auth's signed authorization flow |

## Isolation proof

The cross-tenant suite lives in `test/tenancy/isolation.spec.ts` (inside the
existing `test/` folder, so the copied Vitest config runs it with `npm test`).
It talks to the real auth D1 database and the real Neon databases behind the
local Hyperdrive bindings, not mocks.

- **Companies:** `org_tenancy_a` (A) is the shared-tier caller on `HYPERDRIVE`;
  `org_tenancy_b` (B) is the dedicated-tier target in `stockroom_enterprise` on
  `HYPERDRIVE_ENTERPRISE`; `org_tenancy_c` (C) is a second shared-tier company
  used only to prove row-level security when a query's `WHERE` clause is
  removed. A's users belong only to A.
- **Tool discovery and inputs:** `tools/list` exposes all 13 tools and no input
  schema has a company or user id property. Passing `org_id`, `orgId`,
  `organizationId`, `user_id`, `userId`, `tenantId` or `companyId` to any of
  the 13 tools is refused, and no member, invitation, order or setting changes.
- **Every tool acting as A:** `whoami`, `list_my_companies` and
  `list_company_members` describe A only (a member's member-list call gets
  `Forbidden (403)`); `describe_schema` reports A's row counts (1 customer, 1
  category, 2 products, 2 orders, 2 order items); all ten
  `answer_business_question` questions and `compare_designs` return only A's
  rows; `list_orders` returns only `TA-1001`/`TA-1002` and returns no rows for
  B's customer id, email, product id/name, order dates or crafted cursors
  carrying B's order ids; `get_sales_summary` returns only A's totals;
  `create_order` refuses B's customer and products with "not found for your
  company" and leaves A's and B's order counts at 2 and 3. None of these
  responses contains B's or C's names, emails, ids, cities or orders.
- **Resources and prompts:** this step registers no MCP resources or prompts.
  `resources/list`, `resources/templates/list` and `prompts/list` expose
  nothing, and `resources/read` of guessed `note://...` URIs and `prompts/get`
  of `summarize_notes` (with and without a company id argument) are refused
  with no B or C data.
- **KV keys:** with B's and C's keys seeded with distinct canary settings,
  A's `get_company_settings` reads only `org:org_tenancy_a:settings` and A's
  row (`EUR`, month 4, 1111), never B's or C's canary. A's
  `update_company_settings` clears and rewrites only A's key and row; B's
  dedicated row (`GBP`, month 7, 2222) and C's row (`CAD`, month 10, 3333)
  stay unchanged, and B has no settings row in the shared database. No
  unscoped `settings` key exists.
- **Membership and switching:** A's users resolving a token for B or C get
  403 "not a member"; a token with no company gets 403 and one with no subject
  gets 401. `invite_member` and `remove_member` act only on A: A's admin can
  invite to A, a member is refused, and removing B's member by email returns
  "No member of this company..." while B's membership row stays. Removing an A
  member succeeds; the same user's next `resolveTenant` call returns 403 and
  they disappear from A's member list.
- **`WHERE` clause removed:** inside A's transaction, `SELECT *` with no
  `WHERE` on all seven tables returns only A's rows (1/1/2/2/2 business rows,
  A's settings row and A's `tenants` row); explicit `WHERE org_id = C` or `B`
  reads return 0. `UPDATE public.orders` and `UPDATE public.company_settings`
  with no `WHERE` touch only A's 2 orders and 1 settings row; cross-company
  updates affect 0 rows; inserts with C's `org_id` and connector writes to
  `public.tenants` fail with SQLSTATE `42501`. Running `LIST_ORDERS_SQL` with
  its outer `WHERE o.org_id = $1` replaced by `WHERE true` and C's org id as
  `$1` still returns only A's orders; the schema counts query with C's org id
  returns zero rows, never C's counts.
- **Planted bug:** temporarily replacing `WHERE o.org_id = $1` in
  `LIST_ORDERS_SQL` with `WHERE true` made the suite's static query check fail
  with `[ 'list_orders' ]` (the runtime RLS check still returned only A's
  rows). The change was reverted immediately.
- **Results (2026-12-20):** `npm run typecheck` passed; `npm test` passed
  8 files and 99 tests, including all 16 tests in
  `test/tenancy/isolation.spec.ts`.
- **SSO and picker page tests (2026-12-20):** `test/sso.spec.ts` adds 19 tests
  in `npm test` (9 files, 118 tests): `/company-sso` shows an admin only their
  own company's provider, never renders a stored client secret, refuses a
  member and an admin of another company with `403`, refuses a taken provider
  id and explains an untrusted issuer; `/select-company` lists only the
  signed-in user's companies, refuses a company the user does not belong to,
  and stores the choice on the session before resuming authorization; a new
  SSO-domain user is not given a personal company. The full OIDC round trip
  with a real identity provider is checked by hand on the deployed server
  (prompt 8), because it needs an external IdP.
