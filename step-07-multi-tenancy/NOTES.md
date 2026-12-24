# Step 07 notes: Multi-tenancy: One Tenant Context per Request, Shared and Dedicated Databases

Live server: https://learn-mcp-step-07.stockroomsamra.workers.dev/mcp


# screenshots chat links

[claude chat link](https://claude.ai/share/0ccd86b6-2df7-4f55-97ce-5dc1214787b5)
[chatgpt chat link](https://chatgpt.com/share/6b2d1798-3d58-83ee-a1a7-ded6dcdc2c54)

## What I built and how to run it

This step added a tenant module (`src/tenant.ts`), a tenant router
(`src/tenant-router.ts`) and a `public.tenants` registry, plus company settings,
members and invitations, on top of the step 6 sales server.

- `src/tenant.ts` resolves `{ orgId, userId, role, tier, databaseBinding }`
  once per request from the verified token, re-reading the user's membership
  and role from the D1 `member` table every time.
- `src/tenant-router.ts` reads the caller's row in `public.tenants` (shared
  Neon database) and picks `HYPERDRIVE` (shared tables with forced RLS) or
  `HYPERDRIVE_ENTERPRISE` (the dedicated `stockroom_enterprise` Neon database).
  Tools never see the tier.
- `src/company.ts` adds `list_my_companies`, `get_company_settings`,
  `update_company_settings`, `invite_member` and `remove_member`.
- `src/invitation.ts` serves `/accept-invitation`, where an invitee accepts
  after signing in with the matching, verified email.
- `src/company-sso.ts` (`/company-sso`, `POST /sso-signin`) and `src/picker.ts`
  (`/select-company`) add the optional per-company SSO and company picker from
  prompt 6.

Commands, from inside `step-07-multi-tenancy/`:

```bash
npm install
npm run db:migrate:all   # shared database plus every dedicated binding
npm run dev              # local Worker
npm test                 # includes test/tenancy/isolation.spec.ts and test/sso.spec.ts
npm run deploy           # cf deploy
```

## My decisions

- Shared tables with forced RLS for every new company; a dedicated Neon
  database (`stockroom_enterprise` behind its own Hyperdrive config) for the
  enterprise tier. Schema-per-tenant was rejected. Recorded with the
  comparison table in `TENANCY.md`.
- One tenant module and one tenant router: no tool accepts a company or user
  id, and no tool branches on the tier.
- No email is sent, so invitations are links the admin shares and can only be
  accepted by a signed-in, email-verified user whose address matches. This
  limit is written down in `TENANCY.md`.
- SSO providers are linked from a signed-in admin page (`/company-sso`), not
  from an MCP tool, so the client secret is typed in the admin's own browser,
  stored in D1, and never logged or returned. Discovery only accepts issuer
  origins listed in the optional `SSO_TRUSTED_ORIGINS` variable.

## Per-company SSO (prompt 6): step 4 compared with step 7, and two companies

**How it differs from the step 4 SSO setup.** Step 4 only described SSO as an
option: the server had no SSO endpoints, and a provider, if registered, was
not tied to any company. Here the provider is linked to one organization:

- An admin of a company opens `/company-sso`, which lists only the companies
  they administer, and registers that company's OIDC provider (issuer, email
  domain, client ID and optional client secret). The call is Better Auth's
  `registerSSOProvider` with `organizationId` set to that company; the plugin
  re-checks membership and the admin role itself. `migrations/0002_sso.sql`
  adds the `ssoProvider` table.
- `sso({ organizationProvisioning: { defaultRole: "member" } })` adds a
  first-time SSO user to the provider's organization as `member`, not `admin`.
- Staff sign in with their work email on `/login` (the "Continue with
  single sign-on" form posts to `/sso-signin`); Better Auth resolves the
  provider by email domain and redirects to the company's identity provider.
- The user-create hook skips the personal company for an email domain a linked
  provider covers, so SSO staff start in their employer's company only.
- The issuer's origin must be in `SSO_TRUSTED_ORIGINS` (comma-separated), or
  discovery is refused; the login/company page explains this when linking fails.

**What happens when someone belongs to two companies.** The company always
comes from the verified token, and one token speaks for one company:

- After sign-in, when a user with two or more memberships authorizes a client,
  Better Auth's `postLogin.shouldRedirect` sends them to `/select-company`
  instead of straight through. The picker lists only their own companies.
- Picking one re-checks membership in D1, stores it as the browser session's
  active organization, and posts `{ postLogin: true, oauth_query }` to
  `/api/auth/oauth2/continue`. `consentReferenceId` reads that active company
  (membership re-checked) so the access token's `org_id` is the chosen company.
- To work in the other company they reconnect from Claude or ChatGPT and pick
  it there; there is no `switch_company` tool. `resolveTenant` still re-checks
  membership and role on every request, so a removal or demotion takes effect on
  the next call rather than at token expiry.
- SSO staff who belong to two companies (for example, an employee who is also
  an admin of another company) go through the same picker after the identity
  provider redirects back.

## What I verified

- `npm run typecheck` passes; `npm test` passes 9 files and 118 tests,
  including the 16 cross-tenant tests in `test/tenancy/isolation.spec.ts`
  (shared-tier and dedicated-tier companies) and the 19 SSO and picker page
  tests in `test/sso.spec.ts`. Results are recorded in `TENANCY.md`.
- The cross-tenant suite was also checked with a planted bug (a tool's `WHERE`
  clause removed), which the suite caught and which was reverted.
- **Deployed checks (2026-12-20):** `learn-mcp-step-07` deployed at
  `https://learn-mcp-step-07.stockroomsamra.workers.dev`. `/health` returns
  200; unauthenticated `/mcp` returns 401 with the `resource_metadata`
  challenge; `/login`, `/company-sso` and discovery metadata return 200;
  `/select-company` returns 400 without a signed query.
- **Deployed OAuth and picker probe (2026-12-20):** a throwaway scripted OAuth
  client signed up two users on the live Worker, created company A, invited the
  second user M and accepted the invitation, then authorized M through the live
  `/select-company` picker. Picking company A issued a token with `org_id` A
  (`match true`), `whoami` reported role `member`, and
  `update_company_settings` was refused with `Forbidden (403)`. Reconnecting
  and picking M's own company issued a token with `org_id` M (`match true`),
  `whoami` reported role `admin`, and `update_company_settings` succeeded. The
  picker listed both companies each time and did not loop. All throwaway E2E
  users, orgs, clients, sessions and settings rows were deleted afterwards.
- **Still to do by hand in Claude and ChatGPT:** run the live prompts for two
  users in different companies, capture `claude.png` and `chatgpt.png` in this
  folder, and record the results below.



## Reflection

- What I learned: learned creating multi tenant architecture 
- What was hard, and how I got past it: When I was at step 7 Agent build the isolation but because I was using low thinking model it got alot of syntax error but then I change to better model and it creates the good isolation 
- What I will learn next on my own: I will learn about the CI systems

