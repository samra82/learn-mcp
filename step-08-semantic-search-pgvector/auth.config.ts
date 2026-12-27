/**
 * Build-time auth configuration for the Better Auth CLI.
 *
 * The Worker's real config (`src/auth.ts`) talks to D1 through a Cloudflare
 * binding, which exists only inside Workers, so the CLI cannot load it. This
 * file mirrors the same plugins and roles on a plain SQLite database, which the
 * CLI can introspect to emit migrations. The generated SQL targets SQLite, and
 * D1 *is* SQLite, so the files apply unchanged with `cf d1 migrations apply`.
 *
 * `npx auth generate` loads this file (see package.json's `auth:generate`).
 * Keep the plugin list in step with `src/auth.ts`.
 */

import Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { adminRole, ac, memberRole } from "./src/auth-roles";

const baseURL = "http://localhost:8787";

const auth = betterAuth({
  // A throwaway database: the CLI only needs the schema shape, not data.
  database: new Database(":memory:"),
  baseURL,
  secret: "cli-only-secret-never-used-at-runtime",
  plugins: [
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: "/login",
      consentPage: "/consent",
      resource: `${baseURL}/mcp`,
      scopes: ["mcp:tools"],
    }),
    cimd({
      // The CLI never fetches client metadata; a stub keeps it offline.
      fetchClientMetadataResource: async () => new Response(null, { status: 404 }),
      metadataProfile: "mcp-2026-07-28",
      metadataStaleIfError: "6h",
    }),
    organization({
      creatorRole: "admin",
      ac,
      roles: { admin: adminRole, member: memberRole },
    }),
    sso({ organizationProvisioning: { defaultRole: "member" } }),
  ],
  emailAndPassword: { enabled: true, requireEmailVerification: false },
});

export default auth;
