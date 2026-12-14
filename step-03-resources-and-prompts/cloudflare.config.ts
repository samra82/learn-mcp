import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-08",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			NOTES: bindings.kv({
				id: "db3520c9fa83443db2547422645fc942",
			}),
		},
	},
});
