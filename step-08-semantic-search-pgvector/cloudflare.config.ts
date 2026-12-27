import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		compatibilityDate: "2026-12-24",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The public URL clients connect to. Better Auth uses it as the OAuth
			// issuer, so the discovery metadata and the tokens it signs name this
			// host. It is a plain variable (not a secret) and overrides nothing
			// locally: .dev.vars wins under `cf dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-08.stockroomsamra.workers.dev"),

			// Declared, never set here: `cf deploy --secrets-file` (or the
			// dashboard) supplies the value in production, `.dev.vars` locally.
			// Signs session cookies, JWTs and the sealed confirmation state.
			BETTER_AUTH_SECRET: bindings.secret(),

			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "c2ae7564-cd18-407e-a611-053dc95682ff",
			}),

			// Per-company settings read cache. Every key starts with
			// `org:<orgId>:` through tenantKey(ctx, "settings"), and an admin's
			// update_company_settings clears the company's key. The Neon table
			// is the source of truth; KV is only a cache that can be rebuilt.
			SETTINGS_KV: bindings.kv({
				id: "efad9e69b3da426581a908b7cbae375c",
			}),

			// The business database: Neon Postgres through Cloudflare Hyperdrive.
			// Hyperdrive pools connections to the production `step-08` branch and
			// has query caching turned off: the cache keys on SQL text and does
			// not see the transaction's app.tenant_id, so a cached result could
			// hand one company another company's rows (book lesson 19.9).
			//
			// Locally, `cf dev` and tests connect straight to the `step-08`
			// branch using a different connection string (the connector role),
			// read from the git-ignored .env key
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE. The
			// password never goes in this file. The ID below is replaced with
			// the real Hyperdrive config ID after `cf hyperdrive create`.
			HYPERDRIVE: bindings.hyperdrive({
				id: "e604e1c640e44ec0aff84773b69c1840",
				dev: {
					connectionString:
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
				},
			}),

			// The enterprise tier's own Neon database, behind its own Hyperdrive
			// config with query caching off. src/tenant-router.ts sends a company
			// here only when its `tenants` row names the `HYPERDRIVE_ENTERPRISE`
			// database binding; no tool chooses it.
			//
			// The ID below is replaced with the real Hyperdrive config ID after
			// `npx cf hyperdrive create`, with query caching off.
			// Locally, `cf dev` and tests use the git-ignored .env connection
			// string below (the connector role on the `stockroom_enterprise`
			// database).
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "4845502f999e49c0ad4b1a52a440bd4f",
				dev: {
					connectionString:
						process.env
							.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE,
				},
			}),

			// Workers AI runs the embedding model (bge-m3, 1,024 dimensions)
			// beside the Worker, so tools can embed questions and passages
			// without an API key. Tests replace the model with the deterministic
			// test embedder via EMBEDDING_PROVIDER=test in vitest.config.ts and
			// remoteBindings: false, so they never call Cloudflare.
			AI: bindings.ai(),
			EMBEDDING_PROVIDER: bindings.text("workers-ai"),
		},
	},
});
