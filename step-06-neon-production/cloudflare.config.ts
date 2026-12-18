import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The public URL clients connect to. Better Auth uses it as the OAuth
			// issuer, so the discovery metadata and the tokens it signs name this
			// host. It is a plain variable (not a secret) and overrides nothing
			// locally: .dev.vars wins under `cf dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.stockroomsamra.workers.dev"),

			// Declared, never set here: `cf deploy --secrets-file` (or the
			// dashboard) supplies the value in production, `.dev.vars` locally.
			// Signs session cookies, JWTs and the sealed confirmation state.
			BETTER_AUTH_SECRET: bindings.secret(),

			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				id: "05bb9dc8-cadc-4092-ba36-74552c72c445",
			}),

			// The business database: Neon Postgres through Cloudflare Hyperdrive.
			// Hyperdrive pools connections to the production `step-06` branch and
			// has query caching turned off: the cache keys on SQL text and does
			// not see the transaction's app.tenant_id, so a cached result could
			// hand one company another company's rows (book lesson 19.9).
			//
			// Locally, `cf dev` and tests connect straight to the `step-06-dev`
			// branch using a different connection string (the connector role),
			// read from the git-ignored .env key
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE. The
			// password never goes in this file. The ID below is replaced with
			// the real Hyperdrive config ID after `cf hyperdrive create`.
			HYPERDRIVE: bindings.hyperdrive({
				id: "76385cdb622b4daca8a8c1db01ea94d5",
				dev: {
					connectionString:
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
				},
			}),
		},
	},
});
