import { defineConfig } from "esbuild";

export default defineConfig({
  // Alias zod/v4 to zod to avoid bundling two copies of Zod v4.
  // @modelcontextprotocol imports "zod/v4", better-auth imports "zod".
  // Both are the same package but different entry points, which esbuild
  // treats as separate modules, causing "ZodLazy is not a constructor"
  // when types from one copy meet values from the other.
  alias: {
    "zod/v4": "zod",
    "zod/v4/core": "zod/v4/classic/schemas.js",
    "zod/v4/locales": "zod/v4/classic/locales/index.js",
  },
});
