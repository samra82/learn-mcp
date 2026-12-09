import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["test/**/*.spec.ts"],
    // The first test in a worker pays the cold-start cost; 5s is too tight.
    testTimeout: 20_000,
  },
});
