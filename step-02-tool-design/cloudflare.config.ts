import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-02",
		compatibilityDate: "2026-12-06",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			NOTES: bindings.kv({
				id: "3a1fb26110dc49c49017672b9271d8f6",
			}),
		},
	},
});
