/**
 * Roles for the organization plugin.
 *
 * Every person who signs in belongs to a company (a tenant) with one of two
 * roles: `member` or `admin`. The statements below describe what each role may
 * do to each resource. The server checks these at run time; a tool that only
 * admins may call checks the role itself, because hiding a tool from a list
 * does not stop someone calling it by name.
 *
 * Shared by the Worker (`src/auth.ts`) and the CLI config (`auth.config.ts`),
 * so the generated schema and the runtime roles never drift apart.
 */

import { createAccessControl } from "better-auth/plugins/access";

// Resources are the things a role acts on; the array lists allowed actions.
const statements = {
  member: ["read", "list", "invite", "remove", "update-role"],
  note: ["read", "write"],
} as const;

export const ac = createAccessControl(statements);

export const adminRole = ac.newRole({
  member: ["read", "list", "invite", "remove", "update-role"],
  note: ["read", "write"],
});

export const memberRole = ac.newRole({
  member: ["read"],
  // Members still read and write their own notes; the org-scoped key prefix
  // in the Worker is what keeps one person's notes away from another's.
  note: ["read", "write"],
});
