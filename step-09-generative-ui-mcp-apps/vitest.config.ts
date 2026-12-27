import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: "./cloudflare.config.ts",
      // No remote binding sessions in tests: the AI binding stays local and
      // never calls Workers AI (EMBEDDING_PROVIDER=test selects the
      // deterministic test embedder), so unit tests and CI need no network and
      // no Cloudflare login.
      remoteBindings: false,
      // cloudflare.config.ts carries the deployed base URL. Under Wrangler the
      // `.dev.vars` entry overrode it in tests; the cf-config path doesn't, so
      // set the same local value here. Tests must see what `cf dev` serves.
      miniflare: {
        bindings: {
          BETTER_AUTH_URL: "http://localhost:8787",
          // Deterministic, network-free embedder for tests and CI. The same
          // 1,024-number shape as bge-m3, but hash-based so results are stable.
          // The deployed Worker uses the default "workers-ai".
          EMBEDDING_PROVIDER: "test",
          // Test-only owner connection for setting up and cleaning up rows in
          // public.tenants (the app's connector role may only SELECT its own
          // route). It is not in cloudflare.config.ts, so the deployed Worker
          // never receives it. `npm test` loads .dev.vars, which sets it.
          TENANT_TEST_OWNER_URL: process.env.DATABASE_URL ?? "",
          // The same owner connection for the enterprise database, used only
          // by the tenancy suite to clean up its dedicated-tier test rows.
          TENANT_TEST_ENTERPRISE_OWNER_URL:
            process.env.DATABASE_URL_ENTERPRISE ?? "",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.spec.ts"],
    // The first test in a worker pays the cold-start cost; 5s is too tight.
    testTimeout: 60_000,
  },
});
