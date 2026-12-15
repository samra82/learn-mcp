/**
 * The business database: Neon Postgres, reached with node-postgres (`pg`).
 *
 * Sign-in data stays in D1 (`AUTH_DB`); sales data lives in Neon. Each tool
 * call opens its own short-lived Client and closes it when the call ends:
 *
 * - A Worker can be restarted at any time and many copies answer requests, so
 *   a Client kept in a module-level variable would be shared unsafely and
 *   could be closed under another request.
 * - Neon limits how many connections a database allows. Step 6 puts Cloudflare
 *   Hyperdrive in front of Neon to pool connections; until then, one Client
 *   per call is simple and honest about that cost.
 *
 * The connection string holds the database password, so it comes from
 * `env.DATABASE_URL` (a secret binding) and never from a tool argument.
 */

import { Client } from "pg";

export type DatabaseEnv = {
  DATABASE_URL?: string;
};

// What a tool handler receives. It is the pg Client narrowed to `query`, so a
// tool can run parameterized SQL and nothing else.
export type Db = Pick<Client, "query">;

export async function withDb<T>(
  env: DatabaseEnv,
  run: (db: Db) => Promise<T>,
): Promise<T> {
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not set. Locally add it to .dev.vars; in production set it with `npx cf workers secrets update DATABASE_URL`.",
    );
  }

  const client = new Client({ connectionString });

  // pg reports a dropped or failed connection as an "error" event. An
  // EventEmitter with no "error" listener throws it as an unhandled error,
  // which would crash the whole request. Logging it lets the request's own
  // error handling answer the tool call and leaves a trace for debugging.
  client.on("error", (error) => {
    console.error("db: Postgres connection error", error);
  });

  await client.connect();
  try {
    return await run(client);
  } finally {
    // Always close the connection, even when the query fails, so a failed
    // call cannot hold a Neon connection until the Worker is evicted.
    try {
      await client.end();
    } catch (error) {
      console.error("db: failed to close Postgres connection", error);
    }
  }
}
