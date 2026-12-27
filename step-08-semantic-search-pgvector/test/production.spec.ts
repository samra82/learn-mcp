import { env as workerEnv } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import {
  dbErrorCode,
  forTenant,
  type DatabaseEnv,
  type Db,
} from "../src/db";
import { formatVectorLiteral } from "../src/embedding-format";
import { fetchMcpAs, type McpIdentity } from "../src/index";
import { testEmbedOne } from "../src/test-embedder";
import {
  QUESTION_NAMES,
  TENANT_SCOPED_QUERIES,
} from "../src/sales";

// These tests use the real Neon dev branch through the local Hyperdrive
// binding (the app_connector role). They never change the demo company's data:
// each test tenant gets its own deterministic fixture seeded in beforeAll.

const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const MATRIX_ORG = "org_test_matrix";
const VICTIM_ORG = "org_test_victim";
const WRITE_ORG = "org_test_write";

const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "policy_documents",
  "policy_passages",
] as const;

const TEST_DB_ENV = workerEnv as unknown as DatabaseEnv;

function identityFor(orgId: string): McpIdentity {
  return {
    token: "test-access-token",
    clientId: "vitest",
    scopes: ["mcp:tools"],
    tenant: { userId: "user_test", orgId, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" },
  };
}

// Open a transaction as one company using the same helper the tools use. The
// helper sets app.tenant_id locally, so every statement in the callback is
// scoped to orgId by row-level security.
async function asOrg<T>(orgId: string, run: (db: Db) => Promise<T>): Promise<T> {
  return forTenant(
    {
      env: TEST_DB_ENV,
      tenant: { userId: "user_test", orgId, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" },
    },
    run,
  );
}

async function resetOrg(
  orgId: string,
  seed: (db: Db) => Promise<void>,
): Promise<void> {
  await asOrg(orgId, async (db) => {
    for (const table of [...BUSINESS_TABLES].reverse()) {
      await db.query(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
    }
    await seed(db);
  });
}

async function seedPolicy(
  db: Db,
  orgId: string,
  documentId: string,
  title: string,
  rule: string,
): Promise<void> {
  await db.query(
    "INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)",
    [orgId, documentId, title, `${orgId}-admin`],
  );
  await db.query(
    "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, 3, $3, $4::vector)",
    [orgId, documentId, rule, formatVectorLiteral(testEmbedOne(rule))],
  );
}

async function orderCount(orgId: string): Promise<number> {
  return asOrg(orgId, async (db) => {
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.orders",
    );
    return rows[0]?.n ?? -1;
  });
}

beforeAll(async () => {
  // The caller's company: one customer, one category, two products (one
  // unsold), two orders for the same customer, and two order lines.
  await resetOrg(MATRIX_ORG, async (db) => {
    await db.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'MC-1', 'Matrix Buyer', 'buyer@matrix.test', 'Austin')",
      [MATRIX_ORG],
    );
    await db.query(
      "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'MCAT-1', 'Matrix Category')",
      [MATRIX_ORG],
    );
    await db.query(
      "INSERT INTO public.products (org_id, product_id, name, category_id, unit_price) VALUES ($1, 'MP-1', 'Matrix Widget', 'MCAT-1', 10.00), ($1, 'MP-2', 'Matrix Unsold', 'MCAT-1', 5.00)",
      [MATRIX_ORG],
    );
    await db.query(
      "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'MO-1', '2026-02-10', 'MC-1'), ($1, 'MO-2', '2026-02-20', 'MC-1')",
      [MATRIX_ORG],
    );
    await db.query(
      "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'MO-1', 'MP-1', 2, 10.00), ($1, 'MO-2', 'MP-1', 1, 10.00)",
      [MATRIX_ORG],
    );
    await seedPolicy(
      db,
      MATRIX_ORG,
      "matrix-policy.md",
      "Matrix Policy",
      "Matrix returns are accepted within ten days.",
    );
  });

  // The other company whose rows the matrix tries to reach. The order has a
  // line for VP-2, leaving (VO-1, VP-1) free for a valid cross-company insert.
  await resetOrg(VICTIM_ORG, async (db) => {
    await db.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'VC-1', 'Victim Buyer', 'victim@victim.test', 'Seattle')",
      [VICTIM_ORG],
    );
    await db.query(
      "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'VCAT-1', 'Victim Category')",
      [VICTIM_ORG],
    );
    await db.query(
      "INSERT INTO public.products (org_id, product_id, name, category_id, unit_price) VALUES ($1, 'VP-1', 'Victim Widget', 'VCAT-1', 9.99), ($1, 'VP-2', 'Victim Bolt', 'VCAT-1', 1.00)",
      [VICTIM_ORG],
    );
    await db.query(
      "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'VO-1', '2026-03-05', 'VC-1')",
      [VICTIM_ORG],
    );
    await db.query(
      "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'VO-1', 'VP-2', 1, 1.00)",
      [VICTIM_ORG],
    );
    await seedPolicy(
      db,
      VICTIM_ORG,
      "victim-policy.md",
      "Victim Policy",
      "Victim returns require a voucher within ninety days.",
    );
  });

  // The company the write tests create orders for, so the caller's fixture
  // stays at two orders for the matrix.
  await resetOrg(WRITE_ORG, async (db) => {
    await db.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'WC-1', 'Write Buyer', 'write@example.test', 'Denver')",
      [WRITE_ORG],
    );
    await db.query(
      "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'WCAT-1', 'Write Category')",
      [WRITE_ORG],
    );
    await db.query(
      "INSERT INTO public.products (org_id, product_id, name, category_id, unit_price) VALUES ($1, 'WP-1', 'Write Widget', 'WCAT-1', 12.50), ($1, 'WP-2', 'Write Gadget', 'WCAT-1', 7.25)",
      [WRITE_ORG],
    );
    await seedPolicy(
      db,
      WRITE_ORG,
      "write-policy.md",
      "Write Policy",
      "Write returns are accepted within fourteen days.",
    );
  });
}, 60_000);

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type JsonRpcResponse<T = unknown> = {
  id?: number;
  result?: T;
  error?: { code: number; message: string };
};

function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  identity: McpIdentity,
) {
  return fetchMcpAs(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    identity,
  );
}

async function readJsonRpc<T>(response: Response): Promise<JsonRpcResponse<T>> {
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"));
    const lastData = dataLines.at(-1);

    if (!lastData) {
      throw new Error("No SSE data event in response");
    }

    return JSON.parse(lastData.slice("data:".length).trim()) as JsonRpcResponse<T>;
  }

  return (await response.json()) as JsonRpcResponse<T>;
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  orgId: string,
): Promise<ToolResult> {
  const response = await callTool(name, args, id, identityFor(orgId));

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.clone().text()}`);
  }

  const body = await readJsonRpc<JsonRpcResponse<ToolResult>>(response);

  if (body.error) {
    throw new Error(`JSON-RPC ${body.error.code}: ${body.error.message}`);
  }

  if (!body.result) {
    throw new Error("Missing tool result");
  }

  return body.result;
}

// Like runTool, but turns either a JSON-RPC error or an isError tool result
// into a failed outcome, so schema-validation tests can accept both.
async function failedCall(
  name: string,
  args: Record<string, unknown>,
  orgId: string,
): Promise<{ failed: boolean; text: string }> {
  const response = await callTool(name, args, 900, identityFor(orgId));
  if (!response.ok) {
    return { failed: true, text: `HTTP ${response.status}: ${await response.text()}` };
  }
  const body = await readJsonRpc<JsonRpcResponse<ToolResult>>(response);
  if (body.error) return { failed: true, text: body.error.message };
  const result = body.result;
  return {
    failed: result?.isError === true,
    text: textOf(result ?? {}),
  };
}

function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

function rowsOf(result: ToolResult): Array<Record<string, unknown>> {
  const rows = result.structuredContent?.rows;
  if (!Array.isArray(rows)) throw new Error("Tool result has no rows");
  return rows as Array<Record<string, unknown>>;
}

async function expectRlsViolation(run: () => Promise<unknown>, label: string) {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, `${label}: expected a row-level security error`).toBeDefined();
  expect(dbErrorCode(caught), `${label}: SQLSTATE`).toBe("42501");
}

async function withRawClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const connectionString = TEST_DB_ENV.HYPERDRIVE?.connectionString;
  if (!connectionString) {
    throw new Error(
      "The local Hyperdrive connection string is missing. Set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env.",
    );
  }
  const client = new Client({ connectionString });
  client.on("error", () => {
    // The test's own try/finally still closes the client.
  });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

describe("database role and row-level security", () => {
  it("runs as a least-privilege app_connector role with NOBYPASSRLS", async () => {
    const info = await asOrg(MATRIX_ORG, async (db) => {
      const role = await db.query<{
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        rolcanlogin: boolean;
      }>(
        `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin
           FROM pg_roles
          WHERE rolname = 'app_connector'`,
      );
      const current = await db.query<{ current_user: string }>("SELECT current_user");
      const schemas = await db.query<{ public_create: boolean; staging_create: boolean }>(
        `SELECT has_schema_privilege('app_connector', 'public', 'CREATE') AS public_create,
                has_schema_privilege('app_connector', 'staging', 'CREATE') AS staging_create`,
      );
      return { role: role.rows[0], current: current.rows[0], schemas: schemas.rows[0] };
    });

    expect(info.role).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolcanlogin: true,
    });
    expect(info.current?.current_user).toBe("app_connector");
    expect(info.schemas).toEqual({ public_create: false, staging_create: false });
  });

  it("enables and forces RLS on every business table with one all-role policy", async () => {
    const result = await asOrg(MATRIX_ORG, async (db) => {
      const tables = await db.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        tableowner: string;
      }>(
        `SELECT c.relname,
                c.relrowsecurity,
                c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS tableowner
           FROM pg_class AS c
           JOIN pg_namespace AS n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND c.relname = ANY($1::text[])
          ORDER BY c.relname`,
        [BUSINESS_TABLES],
      );
      const policies = await db.query<{
        tablename: string;
        policyname: string;
        permissive: string;
        roles: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check
           FROM pg_policies
          WHERE schemaname = 'public' AND tablename = ANY($1::text[])
          ORDER BY tablename`,
        [BUSINESS_TABLES],
      );
      return { tables: tables.rows, policies: policies.rows };
    });

    expect(result.tables.map((row) => row.relname)).toEqual([...BUSINESS_TABLES].sort());
    for (const table of result.tables) {
      expect(table.relrowsecurity, `${table.relname} ENABLE RLS`).toBe(true);
      expect(table.relforcerowsecurity, `${table.relname} FORCE RLS`).toBe(true);
      expect(table.tableowner).not.toBe("app_connector");
    }

    expect(result.policies).toHaveLength(BUSINESS_TABLES.length);
    const policyPattern = /org_id = current_setting\('app\.tenant_id'::text, true\)/;
    for (const policy of result.policies) {
      expect(policy.policyname).toBe("tenant_isolation");
      expect(policy.roles).toContain("public");
      expect(policy.cmd).toBe("ALL");
      expect(policy.qual).toMatch(policyPattern);
      expect(policy.with_check).toMatch(policyPattern);
      expect(policy.qual).toBe(policy.with_check);
    }
  }, 30_000);

  it("fails closed when no company has been set for the transaction", async () => {
    await withRawClient(async (client) => {
      // No set_config call on this fresh connection: current_setting(..., true)
      // is null, so every tenant table returns zero rows.
      const counts = await client.query<{ table_name: string; n: number }>(`
        SELECT 'customers' AS table_name, count(*)::int AS n FROM public.customers
        UNION ALL SELECT 'categories', count(*)::int FROM public.categories
        UNION ALL SELECT 'products', count(*)::int FROM public.products
        UNION ALL SELECT 'orders', count(*)::int FROM public.orders
        UNION ALL SELECT 'order_items', count(*)::int FROM public.order_items
        ORDER BY table_name`);
      expect(counts.rows.map((row) => row.n)).toEqual([0, 0, 0, 0, 0]);

      await client.query("BEGIN");
      let caught: unknown;
      try {
        await client.query(
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'NO-TENANT-C', 'No Tenant', 'no-tenant@example.test', 'Nowhere')",
          [VICTIM_ORG],
        );
      } catch (error) {
        caught = error;
      }
      await client.query("ROLLBACK");
      expect(dbErrorCode(caught)).toBe("42501");
    });
  }, 30_000);

  it("closes the lesson 19.10 gaps: no SECURITY DEFINER, unsafe view, or TRUNCATE", async () => {
    const gaps = await asOrg(MATRIX_ORG, async (db) => {
      const definerFunctions = await db.query<{ nspname: string; proname: string }>(
        `SELECT n.nspname, p.proname
           FROM pg_proc AS p
           JOIN pg_namespace AS n ON n.oid = p.pronamespace
          WHERE p.prosecdef
            AND n.nspname NOT IN ('pg_catalog', 'information_schema')
            AND has_function_privilege('app_connector', p.oid, 'EXECUTE')`,
      );

      const accessibleViews = await db.query<{
        schema: string;
        relname: string;
        relkind: "v" | "m";
        reloptions: string[] | null;
      }>(
        `SELECT n.nspname AS schema,
                c.relname,
                c.relkind,
                c.reloptions
           FROM pg_class AS c
           JOIN pg_namespace AS n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging')
            AND c.relkind IN ('v', 'm')
            AND has_table_privilege('app_connector', c.oid, 'SELECT')`,
      );

      const truncate = await db.query<{
        relname: string;
        owner: string;
        connector_truncate: boolean;
        owner_truncate: boolean;
      }>(
        `SELECT c.relname,
                pg_get_userbyid(c.relowner) AS owner,
                has_table_privilege('app_connector', c.oid, 'TRUNCATE') AS connector_truncate,
                has_table_privilege(pg_get_userbyid(c.relowner), c.oid, 'TRUNCATE') AS owner_truncate
           FROM pg_class AS c
           JOIN pg_namespace AS n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging')
            AND c.relkind = 'r'
            AND c.relname = ANY($1::text[])
          ORDER BY c.relname`,
        [[...BUSINESS_TABLES, "flat_sales"]],
      );

      const dml = await db.query<{
        relname: string;
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
      }>(
        `SELECT c.relname,
                has_table_privilege('app_connector', c.oid, 'SELECT') AS can_select,
                has_table_privilege('app_connector', c.oid, 'INSERT') AS can_insert,
                has_table_privilege('app_connector', c.oid, 'UPDATE') AS can_update,
                has_table_privilege('app_connector', c.oid, 'DELETE') AS can_delete,
                has_table_privilege('app_connector', c.oid, 'TRUNCATE') AS can_truncate
           FROM pg_class AS c
           JOIN pg_namespace AS n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND c.relname = ANY($1::text[])
          ORDER BY c.relname`,
        [BUSINESS_TABLES],
      );

      return {
        definerFunctions: definerFunctions.rows,
        accessibleViews: accessibleViews.rows,
        truncate: truncate.rows,
        dml: dml.rows,
      };
    });

    expect(gaps.definerFunctions).toEqual([]);

    // Any view the connector can read must be a security_invoker view; a
    // materialized view has no security_invoker option, so it may not be
    // readable at all.
    const unsafeViews = gaps.accessibleViews.filter((view) => {
      if (view.relkind !== "v") return true;
      const options = view.reloptions ?? [];
      return !options.some(
        (option) =>
          option === "security_invoker=true" || option === "security_invoker=on",
      );
    });
    expect(unsafeViews).toEqual([]);

    expect(gaps.truncate).toHaveLength(BUSINESS_TABLES.length + 1);
    for (const table of gaps.truncate) {
      expect(table.connector_truncate, `${table.relname} connector TRUNCATE`).toBe(false);
      expect(table.owner_truncate, `${table.relname} owner TRUNCATE`).toBe(false);
      expect(table.owner).not.toBe("app_connector");
    }

    expect(gaps.dml).toHaveLength(BUSINESS_TABLES.length);
    for (const table of gaps.dml) {
      expect(table.can_select, `${table.relname} SELECT`).toBe(true);
      expect(table.can_insert, `${table.relname} INSERT`).toBe(true);
      expect(table.can_update, `${table.relname} UPDATE`).toBe(true);
      expect(table.can_delete, `${table.relname} DELETE`).toBe(true);
      expect(table.can_truncate, `${table.relname} TRUNCATE`).toBe(false);
    }
  }, 30_000);
});

// True when the query's outer (first) WHERE clause filters on org_id = $1.
// Checking only the first WHERE segment catches an outer filter removed from a
// query that still mentions org_id = $1 deeper inside a subquery.
function hasOuterTenantFilter(sql: string): boolean {
  const firstWhere = sql.search(/\bWHERE\b/i);
  if (firstWhere === -1) return false;
  const afterWhere = sql.slice(firstWhere + "WHERE".length);
  const nextWhere = afterWhere.search(/\bWHERE\b/i);
  const outerPredicate = nextWhere === -1 ? afterWhere : afterWhere.slice(0, nextWhere);
  return /\borg_id\s*=\s*\$1\b/i.test(outerPredicate);
}

describe("query check", () => {
  it("fails when any tenant-scoped tool query lacks org_id = $1 in its outer WHERE clause", () => {
    // This static check is deliberately separate from the data matrix: RLS
    // hides another company's rows even when a query's own org_id filter is
    // missing, so the matrix cannot catch that bug.
    const missing = TENANT_SCOPED_QUERIES.filter(
      ({ sql }) => !hasOuterTenantFilter(sql),
    ).map(({ name }) => name);

    expect(TENANT_SCOPED_QUERIES.length).toBeGreaterThanOrEqual(15);
    expect(missing).toEqual([]);
  });

  it("would catch a planted tool query that loses its tenant filter", () => {
    const planted = [
      ...TENANT_SCOPED_QUERIES,
      {
        name: "planted:no-org-filter",
        sql: "SELECT order_id FROM public.orders",
      },
    ];

    const missing = planted
      .filter(({ sql }) => !hasOuterTenantFilter(sql))
      .map(({ name }) => name);

    expect(missing).toContain("planted:no-org-filter");
  });
});

describe("data matrix: one company against every table and tool", () => {
  it("keeps the other company's rows out of every business table", async () => {
    const ownCounts = await asOrg(MATRIX_ORG, async (db) => {
      const counts: Record<string, number> = {};
      for (const table of BUSINESS_TABLES) {
        const { rows } = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.${table}`,
        );
        counts[table] = rows[0]?.n ?? -1;
      }
      return counts;
    });
    expect(ownCounts).toEqual({
      customers: 1,
      categories: 1,
      products: 2,
      orders: 2,
      order_items: 2,
      policy_documents: 1,
      policy_passages: 1,
    });

    for (const table of BUSINESS_TABLES) {
      const crossRead = await asOrg(MATRIX_ORG, (db) =>
        db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.${table} WHERE org_id = $1`,
          [VICTIM_ORG],
        ),
      );
      expect(crossRead.rows[0]?.n, `${table} explicit cross-company read`).toBe(0);

      const crossUpdate = await asOrg(MATRIX_ORG, (db) =>
        db.query(
          `UPDATE public.${table} SET org_id = org_id WHERE org_id = $1 RETURNING 1`,
          [VICTIM_ORG],
        ),
      );
      expect(crossUpdate.rowCount, `${table} cross-company update`).toBe(0);
    }

    // Each insert is valid for the victim company (its parent rows exist and
    // the keys are free), so only row-level security's WITH CHECK can refuse
    // it. If WITH CHECK is true, the matrix fails here.
    const crossInserts: Array<{
      table: string;
      sql: string;
      extraParams?: unknown[];
    }> = [
      {
        table: "customers",
        sql: "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'INTRUDER-C', 'Intruder', 'intruder-c@example.test', 'Nowhere')",
      },
      {
        table: "categories",
        sql: "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'INTRUDER-CAT', 'Intruder Category')",
      },
      {
        table: "products",
        sql: "INSERT INTO public.products (org_id, product_id, name, category_id, unit_price) VALUES ($1, 'INTRUDER-P', 'Intruder Product', 'VCAT-1', 1.00)",
      },
      {
        table: "orders",
        sql: "INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'INTRUDER-O', '2026-03-01', 'VC-1')",
      },
      {
        table: "order_items",
        sql: "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'VO-1', 'VP-1', 1, 9.99)",
      },
      {
        table: "policy_documents",
        sql: "INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'INTRUDER-DOC', 'Intruder Document', 'intruder')",
      },
      {
        table: "policy_passages",
        sql: "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'victim-policy.md', 99, 'Intruder rule', $2::vector)",
        extraParams: [formatVectorLiteral(testEmbedOne("Intruder rule"))],
      },
    ];
    for (const { table, sql, extraParams } of crossInserts) {
      await expectRlsViolation(
        () =>
          asOrg(MATRIX_ORG, (db) =>
            db.query(sql, [VICTIM_ORG, ...(extraParams ?? [])]),
          ),
        `${table} cross-company insert`,
      );
    }
  }, 180_000);

  it("returns only the caller's data from every sales data tool", async () => {
    const victimSentinels = [
      "Victim Buyer",
      "Victim Category",
      "Victim Widget",
      "Victim Bolt",
      "victim@victim.test",
    ];
    const expectNoVictim = (value: string) => {
      for (const sentinel of victimSentinels) {
        expect(value).not.toContain(sentinel);
      }
    };

    const schema = await runTool("describe_schema", {}, 10, MATRIX_ORG);
    expect(schema.isError).toBeFalsy();
    const tables = (schema.structuredContent?.tables ?? []) as Array<{
      name: string;
      rows: number | null;
    }>;
    const rowsByName = new Map(tables.map((table) => [table.name, table.rows]));
    expect(rowsByName.get("orders")).toBe(2);
    expect(rowsByName.get("order_items")).toBe(2);
    expectNoVictim(JSON.stringify(schema));

    const questionExpectations: Record<
      string,
      { rowCount: number; includes: string[] }
    > = {
      monthly_revenue: { rowCount: 1, includes: ["2026-02", "30.00"] },
      revenue_by_category: { rowCount: 1, includes: ["Matrix Category", "30.00"] },
      top_products: { rowCount: 1, includes: ["Matrix Widget", "30.00"] },
      top_customers: { rowCount: 1, includes: ["Matrix Buyer", "buyer@matrix.test"] },
      orders_by_city: { rowCount: 1, includes: ["Austin", "30.00"] },
      average_order_value: { rowCount: 1, includes: ["30.00", "15.00"] },
      biggest_orders: { rowCount: 2, includes: ["MO-1", "MO-2", "Matrix Buyer"] },
      repeat_customers: { rowCount: 1, includes: ["Matrix Buyer", "30.00"] },
      unsold_products: { rowCount: 1, includes: ["MP-2", "Matrix Unsold", "5.00"] },
      price_check: { rowCount: 0, includes: [] },
    };
    expect(Object.keys(questionExpectations).sort()).toEqual([...QUESTION_NAMES].sort());

    let counter = 11;
    for (const question of QUESTION_NAMES) {
      const result = await runTool(
        "answer_business_question",
        { question },
        100 + counter++,
        MATRIX_ORG,
      );
      expect(result.isError, `question ${question}`).toBeFalsy();
      expect(rowsOf(result), `question ${question} rows`).toHaveLength(
        questionExpectations[question]!.rowCount,
      );
      const output = JSON.stringify(result);
      for (const expected of questionExpectations[question]!.includes) {
        expect(output, `question ${question} own value`).toContain(expected);
      }
      expectNoVictim(output);
    }

    const orders = await runTool(
      "list_orders",
      {},
      200,
      MATRIX_ORG,
    );
    expect(orders.isError).toBeFalsy();
    const listedOrders = orders.structuredContent?.orders as Array<{
      orderId: string;
      customer: string;
      lineCount: number;
      total: string;
    }>;
    expect(listedOrders.map((order) => order.orderId)).toEqual(["MO-2", "MO-1"]);
    expect(listedOrders.every((order) => order.customer === "Matrix Buyer")).toBe(true);
    expectNoVictim(JSON.stringify(orders));

    for (const args of [
      { customer: "Victim Buyer" },
      { customer: "VC-1" },
      { product: "VP-1" },
      { product: "Victim Widget" },
    ]) {
      const filtered = await runTool("list_orders", args, 201, MATRIX_ORG);
      expect(filtered.isError).toBeFalsy();
      expect(filtered.structuredContent?.returned).toBe(0);
      expectNoVictim(JSON.stringify(filtered));
    }

    const summaries = await runTool(
      "get_sales_summary",
      { group: "month" },
      210,
      MATRIX_ORG,
    );
    expect(summaries.isError).toBeFalsy();
    expect(rowsOf(summaries)).toEqual([
      { month: "2026-02", orders: 2, revenue: "30.00" },
    ]);
    expectNoVictim(JSON.stringify(summaries));

    const productSummary = await runTool(
      "get_sales_summary",
      { group: "product" },
      211,
      MATRIX_ORG,
    );
    expect(rowsOf(productSummary)).toEqual([
      {
        product: "Matrix Widget",
        category: "Matrix Category",
        units: 3,
        revenue: "30.00",
      },
    ]);
    expectNoVictim(JSON.stringify(productSummary));

    const customerSummary = await runTool(
      "get_sales_summary",
      { group: "customer" },
      212,
      MATRIX_ORG,
    );
    expect(rowsOf(customerSummary)).toEqual([
      {
        customer: "Matrix Buyer",
        email: "buyer@matrix.test",
        orders: 2,
        revenue: "30.00",
      },
    ]);
    expectNoVictim(JSON.stringify(customerSummary));

    // compare_designs reads the shared flat sample sheet by design; its
    // normalized side must still be the caller's own company only.
    const comparison = await runTool(
      "compare_designs",
      { question: "monthly_revenue" },
      220,
      MATRIX_ORG,
    );
    expect(comparison.isError).toBeFalsy();
    expect(comparison.structuredContent?.flatRows).toBe(12);
    expect(comparison.structuredContent?.normalizedRows).toBe(1);
    expectNoVictim(JSON.stringify(comparison));

    // create_order: own ids succeed (cleaned up afterwards), and another
    // company's ids are refused with the same wording as missing ids.
    const before = await orderCount(MATRIX_ORG);
    let createdId: string | undefined;
    try {
      const created = await runTool(
        "create_order",
        {
          customerId: "MC-1",
          orderDate: "2026-05-01",
          items: [{ productId: "MP-1", quantity: 1 }],
        },
        230,
        MATRIX_ORG,
      );
      expect(created.isError).toBeFalsy();
      const order = created.structuredContent as {
        orderId: string;
        customer: string;
        total: string;
      };
      createdId = order.orderId;
      expect(order.customer).toBe("Matrix Buyer");
      expect(order.total).toBe("10.00");
      expectNoVictim(JSON.stringify(created));
    } finally {
      if (createdId) {
        await asOrg(MATRIX_ORG, async (db) => {
          await db.query(
            "DELETE FROM public.order_items WHERE org_id = $1 AND order_id = $2",
            [MATRIX_ORG, createdId],
          );
          await db.query(
            "DELETE FROM public.orders WHERE org_id = $1 AND order_id = $2",
            [MATRIX_ORG, createdId],
          );
        });
      }
    }
    expect(await orderCount(MATRIX_ORG)).toBe(before);

    const victimCustomer = await runTool(
      "create_order",
      { customerId: "VC-1", items: [{ productId: "MP-1", quantity: 1 }] },
      231,
      MATRIX_ORG,
    );
    const victimProduct = await runTool(
      "create_order",
      { customerId: "MC-1", items: [{ productId: "VP-1", quantity: 1 }] },
      232,
      MATRIX_ORG,
    );
    const victimOrders = await orderCount(VICTIM_ORG);
    expect(victimCustomer.isError).toBe(true);
    expect(victimProduct.isError).toBe(true);
    expect(textOf(victimCustomer)).toContain("was not found for your company");
    expect(textOf(victimProduct)).toContain("was not found for your company");
    expect(textOf(victimCustomer)).not.toMatch(/another company|forbidden|exists/i);
    expect(textOf(victimProduct)).not.toMatch(/another company|forbidden|exists/i);
    expect(victimOrders).toBe(1);
  }, 180_000);

  it("gives identical not-found answers for a missing id and another company's id", async () => {
    const existingElsewhere = await runTool(
      "create_order",
      { customerId: "VC-1", items: [{ productId: "MP-1", quantity: 1 }] },
      300,
      WRITE_ORG,
    );
    const missing = await runTool(
      "create_order",
      { customerId: "WC-404", items: [{ productId: "MP-1", quantity: 1 }] },
      301,
      WRITE_ORG,
    );

    expect(existingElsewhere.isError).toBe(true);
    expect(missing.isError).toBe(true);
    const shape = (text: string, id: string) =>
      text.split(JSON.stringify(id)).join('"<id>"').replace(/\s+/g, " ").trim();
    expect(shape(textOf(existingElsewhere), "VC-1")).toBe(
      shape(textOf(missing), "WC-404"),
    );
  }, 30_000);
});

describe("list_orders, get_sales_summary and create_order", () => {
  it("pages through orders with an opaque cursor and a limit", async () => {
    const first = await runTool(
      "list_orders",
      { customer: "Matrix Buyer", limit: 1 },
      400,
      MATRIX_ORG,
    );
    expect(first.isError).toBeFalsy();
    const firstOrders = first.structuredContent?.orders as Array<{ orderId: string }>;
    expect(firstOrders).toHaveLength(1);
    expect(firstOrders[0]?.orderId).toBe("MO-2");
    const cursor = first.structuredContent?.nextCursor;
    expect(typeof cursor).toBe("string");

    const second = await runTool(
      "list_orders",
      { customer: "Matrix Buyer", limit: 1, cursor },
      401,
      MATRIX_ORG,
    );
    const secondOrders = second.structuredContent?.orders as Array<{ orderId: string }>;
    expect(secondOrders).toHaveLength(1);
    expect(secondOrders[0]?.orderId).toBe("MO-1");
    expect(second.structuredContent?.nextCursor).toBeNull();

    const invalidCursor = await runTool(
      "list_orders",
      { cursor: "not-a-cursor" },
      402,
      MATRIX_ORG,
    );
    expect(invalidCursor.isError).toBe(true);
    expect(textOf(invalidCursor)).toContain("cursor");
  }, 30_000);

  it("filters list_orders by date range, customer and product", async () => {
    const dateRange = await runTool(
      "list_orders",
      { from: "2026-02-15", to: "2026-02-28" },
      410,
      MATRIX_ORG,
    );
    expect(
      (dateRange.structuredContent?.orders as Array<{ orderId: string }>).map(
        (order) => order.orderId,
      ),
    ).toEqual(["MO-2"]);

    const byProduct = await runTool(
      "list_orders",
      { product: "widget" },
      411,
      MATRIX_ORG,
    );
    expect(
      (byProduct.structuredContent?.orders as Array<{ orderId: string }>).map(
        (order) => order.orderId,
      ),
    ).toEqual(["MO-2", "MO-1"]);

    const byProductId = await runTool(
      "list_orders",
      { product: "mp-1" },
      412,
      MATRIX_ORG,
    );
    expect(byProductId.structuredContent?.returned).toBe(2);

    const invalidRange = await failedCall(
      "list_orders",
      { from: "2026-03-01", to: "2026-02-01" },
      MATRIX_ORG,
    );
    expect(invalidRange.failed).toBe(true);
  }, 30_000);

  it("summarizes by month, product and customer and rejects unknown groups", async () => {
    for (const [group, expected] of [
      ["month", { month: "2026-02", orders: 2, revenue: "30.00" }],
      [
        "product",
        {
          product: "Matrix Widget",
          category: "Matrix Category",
          units: 3,
          revenue: "30.00",
        },
      ],
      [
        "customer",
        {
          customer: "Matrix Buyer",
          email: "buyer@matrix.test",
          orders: 2,
          revenue: "30.00",
        },
      ],
    ] as const) {
      const result = await runTool(
        "get_sales_summary",
        { group },
        500,
        MATRIX_ORG,
      );
      expect(result.isError).toBeFalsy();
      expect(rowsOf(result)).toEqual([expected]);
      expect(result.structuredContent?.truncated).toBe(false);
      expect(textOf(result)).toBeTruthy();
    }

    const badGroup = await failedCall(
      "get_sales_summary",
      { group: "quarter" },
      MATRIX_ORG,
    );
    expect(badGroup.failed).toBe(true);
  }, 30_000);

  it("creates an order and its lines in one call, copying catalog prices into the total", async () => {
    const result = await runTool(
      "create_order",
      {
        customerId: "WC-1",
        orderDate: "2026-04-01",
        items: [
          { productId: "WP-1", quantity: 2 },
          { productId: "WP-2", quantity: 3 },
        ],
      },
      600,
      WRITE_ORG,
    );
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent as {
      orderId: string;
      orderDate: string;
      customerId: string;
      customer: string;
      items: Array<{
        productId: string;
        product: string;
        quantity: number;
        unitPrice: string;
      }>;
      total: string;
    };
    expect(order.orderId).toMatch(/^ORD-[0-9A-F]{12}$/);
    expect(order.orderDate).toBe("2026-04-01");
    expect(order.customerId).toBe("WC-1");
    expect(order.customer).toBe("Write Buyer");
    expect(order.items).toHaveLength(2);
    expect(order.items.find((line) => line.productId === "WP-1")).toEqual({
      productId: "WP-1",
      product: "Write Widget",
      quantity: 2,
      unitPrice: "12.50",
    });
    expect(order.items.find((line) => line.productId === "WP-2")).toEqual({
      productId: "WP-2",
      product: "Write Gadget",
      quantity: 3,
      unitPrice: "7.25",
    });
    expect(order.total).toBe("46.75");
    expect(textOf(result)).toContain(order.orderId);
    expect(textOf(result)).toContain("46.75");

    const listed = await runTool(
      "list_orders",
      { customer: "WC-1", from: "2026-04-01", to: "2026-04-01" },
      601,
      WRITE_ORG,
    );
    const created = (
      listed.structuredContent?.orders as Array<{
        orderId: string;
        lineCount: number;
        total: string;
      }>
    ).find((candidate) => candidate.orderId === order.orderId);
    expect(created).toBeDefined();
    expect(created?.lineCount).toBe(2);
    expect(created?.total).toBe("46.75");
  }, 30_000);

  it("keeps the price charged on the line when the catalog price changes later", async () => {
    const created = await runTool(
      "create_order",
      {
        customerId: "WC-1",
        orderDate: "2026-04-02",
        items: [{ productId: "WP-1", quantity: 1 }],
      },
      610,
      WRITE_ORG,
    );
    expect(created.isError).toBeFalsy();
    const orderId = (created.structuredContent as { orderId: string }).orderId;

    try {
      await asOrg(WRITE_ORG, (db) =>
        db.query(
          "UPDATE public.products SET unit_price = 99.99 WHERE org_id = $1 AND product_id = 'WP-1'",
          [WRITE_ORG],
        ),
      );
      const line = await asOrg(WRITE_ORG, (db) =>
        db.query<{ unit_price: string }>(
          "SELECT unit_price::text AS unit_price FROM public.order_items WHERE org_id = $1 AND order_id = $2 AND product_id = 'WP-1'",
          [WRITE_ORG, orderId],
        ),
      );
      expect(line.rows[0]?.unit_price).toBe("12.50");
    } finally {
      await asOrg(WRITE_ORG, (db) =>
        db.query(
          "UPDATE public.products SET unit_price = 12.50 WHERE org_id = $1 AND product_id = 'WP-1'",
          [WRITE_ORG],
        ),
      );
    }
  }, 30_000);

  it("returns recoverable errors for unknown customers and products without saving anything", async () => {
    const before = await orderCount(WRITE_ORG);

    const unknownCustomer = await runTool(
      "create_order",
      {
        customerId: "WC-404",
        items: [{ productId: "WP-1", quantity: 1 }],
      },
      620,
      WRITE_ORG,
    );
    expect(unknownCustomer.isError).toBe(true);
    expect(textOf(unknownCustomer)).toContain("No order was created");
    expect(textOf(unknownCustomer)).toContain("was not found for your company");

    const unknownProduct = await runTool(
      "create_order",
      {
        customerId: "WC-1",
        items: [{ productId: "WP-404", quantity: 1 }],
      },
      621,
      WRITE_ORG,
    );
    expect(unknownProduct.isError).toBe(true);
    expect(textOf(unknownProduct)).toContain("No order was created");
    expect(textOf(unknownProduct)).toContain("Product");
    expect(textOf(unknownProduct)).toContain("was not found for your company");

    expect(await orderCount(WRITE_ORG)).toBe(before);
  }, 30_000);

  it("strictly validates create_order input before running a query", async () => {
    const cases: Array<Record<string, unknown>> = [
      { customerId: "WC-1", items: [] },
      {
        customerId: "WC-1",
        items: [
          { productId: "WP-1", quantity: 1 },
          { productId: "WP-1", quantity: 2 },
        ],
      },
      {
        customerId: "WC-1",
        orderDate: "2026-02-31",
        items: [{ productId: "WP-1", quantity: 1 }],
      },
      {
        customerId: "WC-1",
        items: [{ productId: "WP-1", quantity: 0 }],
      },
      {
        customerId: "WC-1",
        orgId: VICTIM_ORG,
        items: [{ productId: "WP-1", quantity: 1 }],
      },
    ];

    for (const args of cases) {
      const outcome = await failedCall("create_order", args, WRITE_ORG);
      expect(outcome.failed, JSON.stringify(args)).toBe(true);
      expect(outcome.text.length).toBeGreaterThan(0);
    }
  }, 30_000);
});
