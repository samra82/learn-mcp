/**
 * Company tools: the caller's companies, per-company settings, invitations and
 * removals.
 *
 * The company always comes from the verified tenant context (`tenant.orgId`),
 * never from a tool argument. Settings live in Neon (`public.company_settings`,
 * migration 008) behind forced row-level security, so a shared-tier company and
 * an enterprise company reach them through `forTenant` without this file
 * knowing which database it is talking to. Workers KV is only a read cache
 * under `tenantKey(tenant, "settings")`; an admin's update clears it.
 *
 * Invitations and removals use Better Auth's organization database adapter
 * directly. The plugin's HTTP endpoints expect a signed-in browser session
 * cookie, not the MCP client's OAuth access token, so these tools write through
 * the same D1 tables after re-checking the caller's current admin role
 * themselves. The invitee accepts on the server's `/accept-invitation` page
 * (see `invitation.ts`), signed in to this server as the invited email.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getAuth, organizationAdapter, type AuthEnv } from "./auth";
import { forTenant, logDbError, type DatabaseEnv } from "./db";
import { errorResult } from "./sales";
import { tenantKey, type TenantContext } from "./tenant";

export type CompanyEnv = DatabaseEnv &
  AuthEnv & {
    SETTINGS_KV: KVNamespace;
  };

function noIdentity() {
  return errorResult(
    "This request has no verified identity, so the server cannot tell who is calling or which company they belong to. Reconnect and sign in again.",
  );
}

// ---------------------------------------------------------------------------
// Company settings
// ---------------------------------------------------------------------------

type CompanySettings = {
  currency: string;
  fiscalYearStart: number;
  salesThreshold: number;
};

const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: 1,
  salesThreshold: 0,
};

type SettingsRow = {
  currency: string;
  fiscal_year_start: number | string;
  sales_threshold: string | number;
};

const settingsRowSql =
  "SELECT currency, fiscal_year_start, sales_threshold::text AS sales_threshold FROM public.company_settings WHERE org_id = $1 LIMIT 1";

function settingsFromRow(row: SettingsRow): CompanySettings {
  return {
    currency: String(row.currency),
    fiscalYearStart: Number(row.fiscal_year_start),
    salesThreshold: Number(row.sales_threshold),
  };
}

/** Checks a value read from KV before trusting it as settings. */
function parseCachedSettings(value: unknown): CompanySettings | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const { currency, fiscalYearStart, salesThreshold } = record;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return null;
  if (
    typeof fiscalYearStart !== "number" ||
    !Number.isInteger(fiscalYearStart) ||
    fiscalYearStart < 1 ||
    fiscalYearStart > 12
  ) {
    return null;
  }
  if (
    typeof salesThreshold !== "number" ||
    !Number.isFinite(salesThreshold) ||
    salesThreshold < 0
  ) {
    return null;
  }
  return { currency, fiscalYearStart, salesThreshold };
}

const companySettingsSchema = z.object({
  currency: z
    .string()
    .length(3)
    .describe("Three-letter ISO currency code the company sells in, for example USD."),
  fiscalYearStart: z
    .number()
    .int()
    .min(1)
    .max(12)
    .describe("Month the company's fiscal year starts: 1 (January) to 12 (December)."),
  salesThreshold: z
    .number()
    .nonnegative()
    .describe(
      "Sales amount, in the company's currency, at or above which a sale needs attention.",
    ),
});

function settingsResult(settings: CompanySettings) {
  return {
    // The answer depends on the caller's company, so it must never be shared.
    _meta: { cacheScope: "private" },
    content: [
      {
        type: "text" as const,
        text: `Company settings: currency ${settings.currency}, fiscal year starts in month ${settings.fiscalYearStart}, sales threshold ${settings.salesThreshold}.`,
      },
    ],
    structuredContent: settings,
  };
}

// ---------------------------------------------------------------------------
// Members and invitations
// ---------------------------------------------------------------------------

/** Collapses any role value other than admin to the least privilege. */
function readRole(role: string): "admin" | "member" {
  return role === "admin" ? "admin" : "member";
}

function roleIncludesAdmin(role: string): boolean {
  return role
    .split(",")
    .map((part) => part.trim())
    .includes("admin");
}

function toIsoDate(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerCompanyTools(
  server: McpServer,
  ctx: { env: CompanyEnv; tenant?: TenantContext },
) {
  const { env, tenant } = ctx;

  // The companies this user belongs to. It cannot switch the connection's
  // company: the company in the token stays fixed until the user reconnects,
  // so the tool only reports memberships and tells the user how to switch.
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role in each and which company this connection is currently scoped to. There is no switch tool: to work in another company the user must disconnect and reconnect this app, choosing that company. Use when the user asks which companies they can work in or how to change company. Reads no sales data and changes nothing.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        currentOrgId: z
          .string()
          .describe("The company this connection's verified token is bound to."),
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            slug: z.string(),
            role: z.enum(["admin", "member"]),
          }),
        ),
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

      try {
        const { results } = await env.AUTH_DB.prepare(
          `SELECT o.id AS orgId, o.name AS name, o.slug AS slug, m.role AS role
             FROM member m
             JOIN organization o ON o.id = m.organizationId
            WHERE m.userId = ?
            ORDER BY o.name COLLATE NOCASE, o.id`,
        )
          .bind(tenant.userId)
          .all<{ orgId: string; name: string; slug: string; role: string }>();

        const companies = (results ?? []).map((row) => ({
          orgId: row.orgId,
          name: row.name,
          slug: row.slug,
          role: readRole(row.role),
        }));

        const listText =
          companies.length === 0
            ? "You do not belong to any company yet."
            : companies
                .map(
                  (company) =>
                    `- ${company.name} (${company.orgId}) — ${company.role}${
                      company.orgId === tenant.orgId ? " — this connection" : ""
                    }`,
                )
                .join("\n");

        return {
          _meta: { cacheScope: "private" },
          content: [
            {
              type: "text",
              text: `${listText}\n\nThis connection works in company ${tenant.orgId} only. No tool can change that. To work in another company, disconnect and reconnect this app and choose that company when asked.`,
            },
          ],
          structuredContent: { currentOrgId: tenant.orgId, companies },
        };
      } catch (error) {
        console.error("company: list_my_companies query failed", errorName(error));
        return errorResult(
          "Could not list your companies right now. Tell the user the lookup failed and try again once.",
        );
      }
    },
  );

  // Reads the company's settings, cached in KV under the tenant's key. The KV
  // entry is only a cache: a miss rebuilds it from Neon through forTenant.
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in user's company settings: its currency, the month its fiscal year starts and its sales threshold. Returns the defaults (USD, January, 0) until an admin saves settings. Use when the user asks how their company is configured. Reads only the caller's company and changes nothing.",
      inputSchema: z.object({}).strict(),
      outputSchema: companySettingsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!tenant) return noIdentity();

      const key = tenantKey(tenant, "settings");
      try {
        const cached = parseCachedSettings(await env.SETTINGS_KV.get(key, "json"));
        if (cached) return settingsResult(cached);
      } catch (error) {
        // A cache failure must not fail the read: fall through to Neon.
        console.error("company: settings cache read failed", errorName(error));
      }

      try {
        const row = await forTenant({ env, tenant }, async (db) => {
          const { rows } = await db.query<SettingsRow>(settingsRowSql, [tenant.orgId]);
          return rows[0] ?? null;
        });
        const settings = row ? settingsFromRow(row) : { ...DEFAULT_SETTINGS };

        try {
          await env.SETTINGS_KV.put(key, JSON.stringify(settings));
        } catch (error) {
          console.error("company: settings cache write failed", errorName(error));
        }

        return settingsResult(settings);
      } catch (error) {
        logDbError("company: settings read failed", error);
        return errorResult(
          "Could not read this company's settings right now. Try again in a moment.",
        );
      }
    },
  );

  // Admin-only. Re-checks the current role in the handler on every call, not
  // just when the tool is described to the model. The company is the token's
  // company, and the SQL runs inside forTenant so RLS applies as a second lock.
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the signed-in user's company settings. Admins only: a member's call returns a forbidden error. Give at least one of currency (three-letter code such as EUR), fiscalYearStart (1 to 12) or salesThreshold (0 or more); omitted settings keep their current values. Saves to the company's database and clears its settings cache. Use when an admin asks to change the company's currency, fiscal year or sales threshold.",
      inputSchema: z
        .object({
          currency: z
            .string()
            .regex(
              /^[A-Za-z]{3}$/,
              "Use a three-letter currency code such as USD.",
            )
            .optional()
            .describe("New three-letter currency code, for example EUR."),
          fiscalYearStart: z
            .number()
            .int("Use a whole month number from 1 to 12.")
            .min(1, "Use a month from 1 (January) to 12 (December).")
            .max(12, "Use a month from 1 (January) to 12 (December).")
            .optional()
            .describe("Month the fiscal year starts: 1 (January) to 12 (December)."),
          salesThreshold: z
            .number()
            .min(0, "The sales threshold cannot be negative.")
            .max(999_999_999_999.99, "Use a sales threshold below one trillion.")
            .optional()
            .describe("Sales amount at or above which a sale needs attention."),
        })
        .strict()
        .refine(
          (input) =>
            input.currency !== undefined ||
            input.fiscalYearStart !== undefined ||
            input.salesThreshold !== undefined,
          {
            message:
              "Provide at least one setting to update: currency, fiscalYearStart or salesThreshold.",
          },
        ),
      outputSchema: companySettingsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      if (!tenant) return noIdentity();

      if (tenant.role !== "admin") {
        return errorResult(
          'Forbidden (403): only an admin of this company may change its settings. Your role is "member". Ask a company admin to change them.',
        );
      }

      const currency = input.currency?.trim().toUpperCase();
      const fiscalYearStart = input.fiscalYearStart;
      const salesThreshold = input.salesThreshold;
      if (
        currency === undefined &&
        fiscalYearStart === undefined &&
        salesThreshold === undefined
      ) {
        return errorResult(
          "Provide at least one setting to update: currency, fiscalYearStart or salesThreshold. Nothing was changed.",
        );
      }

      let saved: CompanySettings;
      try {
        saved = await forTenant({ env, tenant }, async (db) => {
          const current = await db.query<SettingsRow>(settingsRowSql, [tenant.orgId]);
          const base = current.rows[0]
            ? settingsFromRow(current.rows[0])
            : { ...DEFAULT_SETTINGS };
          const next: CompanySettings = {
            currency: currency ?? base.currency,
            fiscalYearStart: fiscalYearStart ?? base.fiscalYearStart,
            salesThreshold: salesThreshold ?? base.salesThreshold,
          };
          const { rows } = await db.query<SettingsRow>(
            `INSERT INTO public.company_settings
               (org_id, currency, fiscal_year_start, sales_threshold, updated_at, updated_by)
             VALUES ($1, $2, $3, $4, now(), $5)
             ON CONFLICT (org_id) DO UPDATE
               SET currency = EXCLUDED.currency,
                   fiscal_year_start = EXCLUDED.fiscal_year_start,
                   sales_threshold = EXCLUDED.sales_threshold,
                   updated_at = now(),
                   updated_by = EXCLUDED.updated_by
             RETURNING currency, fiscal_year_start, sales_threshold::text AS sales_threshold`,
            [
              tenant.orgId,
              next.currency,
              next.fiscalYearStart,
              next.salesThreshold,
              tenant.userId,
            ],
          );
          return settingsFromRow(rows[0]!);
        });
      } catch (error) {
        logDbError("company: settings update failed", error);
        return errorResult(
          "Could not save this company's settings right now. Nothing was changed; try again in a moment.",
        );
      }

      // Clear the read cache only after the database committed. If the delete
      // fails, overwrite the entry with the saved values so it is never stale.
      const key = tenantKey(tenant, "settings");
      try {
        await env.SETTINGS_KV.delete(key);
      } catch (error) {
        console.error("company: settings cache invalidation failed", errorName(error));
        try {
          await env.SETTINGS_KV.put(key, JSON.stringify(saved));
        } catch (putError) {
          console.error("company: settings cache refresh failed", errorName(putError));
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Updated company settings: currency ${saved.currency}, fiscal year starts in month ${saved.fiscalYearStart}, sales threshold ${saved.salesThreshold}. The cached copy was cleared.`,
          },
        ],
        structuredContent: saved,
      };
    },
  );

  // Admin-only. Writes an invitation through Better Auth's database adapter,
  // mirroring the checks its own invite endpoint makes. The server sends no
  // email, so the result carries the accept link for the admin to share.
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite a person to join the signed-in user's company by email address, with the member role (default) or admin role. Admins only: a member's call returns a forbidden error. Creates a pending invitation and returns a link to open in a browser; the server sends no email. The invitation can be accepted only after signing in as that email address on this server's accept page, and expires in 48 hours. Use when an admin asks to invite someone to the company.",
      inputSchema: z
        .object({
          email: z
            .email("Use a valid email address.")
            .max(254)
            .describe("Email address of the person to invite."),
          role: z
            .enum(["member", "admin"])
            .default("member")
            .describe("Role the person gets once they accept: member or admin."),
        })
        .strict(),
      outputSchema: z.object({
        invitation: z.object({
          id: z.string(),
          email: z.string(),
          role: z.enum(["admin", "member"]),
          organizationId: z.string(),
          status: z.literal("pending"),
          createdAt: z.string(),
          expiresAt: z.string().describe("When the invitation expires (ISO 8601, UTC)."),
          acceptUrl: z
            .string()
            .describe("Page on this server where the invitee accepts after signing in."),
        }),
        emailSent: z
          .literal(false)
          .describe("Always false: the server sends no email, so share acceptUrl yourself."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ email: rawEmail, role }) => {
      if (!tenant) return noIdentity();

      if (tenant.role !== "admin") {
        return errorResult(
          'Forbidden (403): only an admin of this company may invite members. Your role is "member". Ask a company admin to send the invitation.',
        );
      }

      const email = rawEmail.trim().toLowerCase();
      const baseURL = (env.BETTER_AUTH_URL ?? "http://localhost:8787").replace(/\/$/, "");

      try {
        const auth = await getAuth(env);
        const adapter = await organizationAdapter(auth);

        const organization = await adapter.findOrganizationById(tenant.orgId);
        if (!organization) {
          return errorResult(
            "This company was not found in the auth database, so an invitation cannot be created. Ask Stockroom to check the auth database.",
          );
        }

        if (await adapter.findMemberByEmail({ email, organizationId: tenant.orgId })) {
          return errorResult(
            `${email} is already a member of this company, so they do not need an invitation.`,
          );
        }

        const alreadyInvited = await adapter.findPendingInvitation({
          email,
          organizationId: tenant.orgId,
        });
        if (alreadyInvited.length > 0) {
          return errorResult(
            `${email} already has a pending invitation to this company. Share the earlier link with them instead of inviting them again.`,
          );
        }

        // Mirror Better Auth's default cap of 100 pending invitations per company.
        const pending = await adapter.findPendingInvitations({ organizationId: tenant.orgId });
        if (pending.length >= 100) {
          return errorResult(
            "This company already has 100 pending invitations, the most it can have at once. Wait for one to expire or be accepted before inviting someone else.",
          );
        }

        const inviter = await (await auth.$context).internalAdapter.findUserById(
          tenant.userId,
        );
        if (!inviter) {
          return errorResult(
            "The signed-in admin's user record was not found in the auth database, so an invitation cannot be created.",
          );
        }

        const invitation = await adapter.createInvitation({
          invitation: {
            email,
            role,
            organizationId: tenant.orgId,
            teamIds: [],
          },
          user: inviter,
        });

        const acceptUrl = `${baseURL}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;
        const expiresAt = toIsoDate(invitation.expiresAt);
        const createdAt = toIsoDate(invitation.createdAt);

        return {
          content: [
            {
              type: "text",
              text: `Invitation created for ${email} as ${role} in this company. No email is sent: share this link with them yourself:\n${acceptUrl}\n\nThey must open it in a browser signed in to this server as ${email} and accept it there. The invitation expires at ${expiresAt}.`,
            },
          ],
          structuredContent: {
            invitation: {
              id: invitation.id,
              email,
              role,
              organizationId: tenant.orgId,
              status: "pending" as const,
              createdAt,
              expiresAt,
              acceptUrl,
            },
            emailSent: false as const,
          },
        };
      } catch (error) {
        console.error("company: invite_member failed", errorName(error));
        return errorResult(
          "Could not create the invitation right now. Tell the user the invitation was not saved and try again once.",
        );
      }
    },
  );

  // Admin-only. Removes a membership row through Better Auth's adapter, so the
  // removed person's next MCP request fails resolveTenant's membership check.
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the signed-in user's company by their email address. Admins only: a member's call returns a forbidden error. The removed person loses access on their next call. The company's last admin cannot be removed. Use when an admin asks to remove someone from the company.",
      inputSchema: z
        .object({
          email: z
            .email("Use a valid email address.")
            .max(254)
            .describe("Email address of the member to remove from this company."),
        })
        .strict(),
      outputSchema: z.object({
        removed: z.object({
          email: z.string(),
          name: z.string(),
          role: z.enum(["admin", "member"]),
        }),
        endedOwnAccess: z
          .boolean()
          .describe(
            "True when the admin removed themselves; this connection loses access on its next call.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email: rawEmail }) => {
      if (!tenant) return noIdentity();

      if (tenant.role !== "admin") {
        return errorResult(
          'Forbidden (403): only an admin of this company may remove members. Your role is "member". Ask a company admin to remove them.',
        );
      }

      const email = rawEmail.trim().toLowerCase();

      try {
        const auth = await getAuth(env);
        const adapter = await organizationAdapter(auth);

        const target = await adapter.findMemberByEmail({
          email,
          organizationId: tenant.orgId,
        });
        if (!target || target.organizationId !== tenant.orgId) {
          return errorResult(
            `No member of this company has the email address ${email}. Nothing was removed.`,
          );
        }

        // Better Auth refuses to remove the last member holding the creator
        // role (admin in this server). Removing any other member, including
        // yourself when another admin remains, is allowed.
        if (roleIncludesAdmin(target.role)) {
          const { members } = await adapter.listMembers({
            organizationId: tenant.orgId,
          });
          const adminCount = members.filter((member) =>
            roleIncludesAdmin(member.role),
          ).length;
          if (adminCount <= 1) {
            return errorResult(
              `${target.user.email} is the only admin of this company, so they cannot be removed. Make another member an admin first, then remove them.`,
            );
          }
        }

        await adapter.deleteMember({
          memberId: target.id,
          organizationId: tenant.orgId,
          userId: target.userId,
        });

        const endedOwnAccess = target.userId === tenant.userId;
        return {
          content: [
            {
              type: "text",
              text: `Removed ${target.user.name} (${target.user.email}) as ${readRole(target.role)} from this company. Their access ends on their next call.${
                endedOwnAccess
                  ? " You removed yourself, so this connection loses access on its next call."
                  : ""
              }`,
            },
          ],
          structuredContent: {
            removed: {
              email: target.user.email.toLowerCase(),
              name: target.user.name,
              role: readRole(target.role),
            },
            endedOwnAccess,
          },
        };
      } catch (error) {
        console.error("company: remove_member failed", errorName(error));
        return errorResult(
          "Could not remove that member right now. Tell the user nothing was removed and try again once.",
        );
      }
    },
  );
}
