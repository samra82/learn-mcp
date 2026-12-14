import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-08",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The public URL clients connect to. Better Auth uses it as the OAuth
			// issuer, so the discovery metadata and the tokens it signs name this
			// host. It is a plain variable (not a secret) and overrides nothing
			// locally: .dev.vars wins under `cf dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-04.stockroomsamra.workers.dev"),

			// Declared, never set here: `cf deploy --secrets-file` (or the
			// dashboard) supplies the value in production, `.dev.vars` locally.
			// Signs session cookies, JWTs and the sealed confirmation state.
			BETTER_AUTH_SECRET: bindings.secret(),

			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-04-auth",
				id: "30b74843-4de8-4f83-ac9b-05a01e191af2",
			}),
			NOTES: bindings.kv({
				id: "641018b15021428c90735f76afc21140",
			}),
		},
	},
});
