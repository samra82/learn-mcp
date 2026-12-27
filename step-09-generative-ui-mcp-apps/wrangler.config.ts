import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	alias: {
		"zod/v4": "zod",
		"zod/v4/core": "zod/v4/classic/schemas.js",
		"zod/v4/locales": "zod/v4/classic/locales/index.js",
	},
});
