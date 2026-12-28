/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640).
 *
 * The SDK extension from `@modelcontextprotocol/server/ext/skills` owns the
 * protocol side: it registers `skills/list`, `skills/get`, the `skill://`
 * resource template and the extension capability, and validates every entry a
 * source returns. This file owns only what is ours to decide:
 *
 * - which skills a caller may see: the shared `monthly-sales-review` skill
 *   for everyone, plus a `company-playbook` built from the caller's verified
 *   company context (never from an argument);
 * - the cache scope: private, with ttlMs 0, because the list and the playbook
 *   depend on the caller's company;
 * - the file digests: `skillEntry` hashes the exact bytes we serve, so a
 *   company playbook edit changes its digest and the client asks the user to
 *   approve the skill again.
 *
 * Shared skill files live in `src/skills/<name>/` and are bundled into
 * `src/skills.generated.ts` by `npm run build:skills`.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { sharedSkillFiles } from "./skills.generated";
import {
  readCompanyPlaybook,
  renderCompanyPlaybookSkill,
  type CompanyPlaybook,
} from "./playbook";
import type { DatabaseEnv } from "./db";
import type { TenantContext } from "./tenant";

const COMPANY_PLAYBOOK_NAME = "company-playbook";

type SkillRecord = {
  entry: Skill;
  files: Map<string, SkillReadResult>;
};

function mimeTypeFor(filePath: string): string {
  return filePath.toLowerCase().endsWith(".md") ? "text/markdown" : "text/plain";
}

/**
 * Builds the shared skills once. Entries, digests and sizes come from the
 * SDK's `skillEntry`, so this file never hand-computes a manifest.
 */
async function buildSharedSkillRecords(): Promise<SkillRecord[]> {
  const records: SkillRecord[] = [];
  for (const [name, files] of Object.entries(sharedSkillFiles)) {
    const entry = await skillEntry(name, files);
    const fileMap = new Map<string, SkillReadResult>();
    for (const [filePath, text] of Object.entries(files)) {
      fileMap.set(`skill://${name}/${filePath}`, {
        text,
        mimeType: mimeTypeFor(filePath),
      });
    }
    records.push({ entry, files: fileMap });
  }
  return records.sort((a, b) => a.entry.uri.localeCompare(b.entry.uri));
}

const sharedSkillRecordsPromise = buildSharedSkillRecords();

/**
 * Builds the caller's company-playbook entry from the live playbook row in
 * Neon. The rendered bytes are the exact bytes served by `read`, so their
 * SHA-256 digest in the entry always matches.
 */
async function buildCompanySkillRecord(
  playbook: CompanyPlaybook,
): Promise<SkillRecord> {
  const markdown = renderCompanyPlaybookSkill(playbook);
  const entry = await skillEntry(COMPANY_PLAYBOOK_NAME, { "SKILL.md": markdown });
  return {
    entry,
    files: new Map([
      [
        `skill://${COMPANY_PLAYBOOK_NAME}/SKILL.md`,
        { text: markdown, mimeType: "text/markdown" },
      ],
    ]),
  };
}

async function loadSkillRecords(
  env: DatabaseEnv,
  tenant: TenantContext | undefined,
): Promise<SkillRecord[]> {
  const shared = await sharedSkillRecordsPromise;
  if (!tenant) return shared;

  try {
    const playbook = await readCompanyPlaybook(env, tenant);
    const company = await buildCompanySkillRecord(playbook);
    return [...shared, company].sort((a, b) => a.entry.uri.localeCompare(b.entry.uri));
  } catch (error) {
    // A database failure must not hide the shared skill or leak anything:
    // log only the error name and serve the shared skills without the
    // per-company playbook until the database is reachable again.
    console.error(
      "skills: company playbook unavailable",
      error instanceof Error ? error.name : "unknown",
    );
    return shared;
  }
}

function createSkillSource(
  env: DatabaseEnv,
  tenant: TenantContext | undefined,
): SkillSource {
  // One request builds at most one server, and this promise keeps list, get
  // and read inside that request consistent with the same manifest.
  let recordsPromise: Promise<SkillRecord[]> | undefined;
  const records = () => (recordsPromise ??= loadSkillRecords(env, tenant));

  return {
    async list() {
      return { skills: (await records()).map((record) => record.entry) };
    },
    async get(uri) {
      return (await records()).find((record) => record.entry.uri === uri)?.entry;
    },
    async read(uri) {
      for (const record of await records()) {
        const file = record.files.get(uri);
        if (file !== undefined) return file;
      }
      return undefined;
    },
  };
}

/**
 * Attaches the Skills over MCP extension to a fresh server instance.
 *
 * The extension handles `skills/list`, `skills/get` and `resources/read` for
 * `skill://` URIs. We choose the source (shared skills plus the caller's
 * company playbook) and the cache hint (`ttlMs: 0`, `cacheScope: "private"`),
 * because the playbook answer depends on the authenticated caller's company
 * and must never be served from a shared cache.
 */
export function registerSkills(
  server: McpServer,
  ctx: { env: DatabaseEnv; tenant?: TenantContext },
): void {
  const extension = new SkillsExtension({
    source: createSkillSource(ctx.env, ctx.tenant),
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  });
  extension.attach(server);
}
