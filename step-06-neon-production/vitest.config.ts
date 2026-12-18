import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: "./cloudflare.config.ts",
      // cloudflare.config.ts carries the deployed base URL. Under Wrangler the
      // `.dev.vars` entry overrode it in tests; the cf-config path doesn't, so
      // set the same local value here. Tests must see what `cf dev` serves.
      miniflare: {
        bindings: { BETTER_AUTH_URL: "http://localhost:8787" },
      },
    }),
  ],
  test: {
    include: ["test/**/*.spec.ts"],
    // The first test in a worker pays the cold-start cost; 5s is too tight.
    testTimeout: 60_000,
  },
});
