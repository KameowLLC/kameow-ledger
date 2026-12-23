import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      // Only to stop a test that hangs. GitHub's machines differ a lot: the test
      // that imports 250 transactions took 1.5 s on one, and over 5 s, the
      // default limit, on another.
      testTimeout: 30_000,
    },
  };
});
