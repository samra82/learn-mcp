import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-14",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The public URL clients connect to. Better Auth uses it as the OAuth
			// issuer, so the discovery metadata and the tokens it signs name this
			// host. It is a plain variable (not a secret) and overrides nothing
			// locally: .dev.vars wins under `cf dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-05.stockroomsamra.workers.dev"),

			// Declared, never set here: `cf deploy --secrets-file` (or the
			// dashboard) supplies the value in production, `.dev.vars` locally.
			// Signs session cookies, JWTs and the sealed confirmation state.
			BETTER_AUTH_SECRET: bindings.secret(),

			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-05-auth",
				id: "054abb4c-19d4-4f04-a97f-c9251c796991",
			}),

			// The business database: Neon Postgres. Declared, never set here,
			// with a different value on each side:
			//   - production: a Worker secret, `cf workers secrets update DATABASE_URL`
			//   - local: `.dev.vars`, pointing at this step's Neon dev branch
			// The connection string holds the database password, so it must
			// never be committed or written into this file.
			DATABASE_URL: bindings.secret(),
		},
	},
});
