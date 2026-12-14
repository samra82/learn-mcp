import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-01",
		compatibilityDate: "2026-12-02",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
	},
});
