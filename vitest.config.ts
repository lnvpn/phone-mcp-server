import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          L402_ROOT_KEY: "a".repeat(64),
          ALLOWED_HOSTNAMES: "mcp.nadanada.me",
          V2_BASE_URL: "https://nadanada.test/api/v2",
        },
      },
    }),
  ],
});
