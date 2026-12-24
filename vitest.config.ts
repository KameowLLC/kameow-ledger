import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { parse } from "./deploy/deploy.mjs";

const CONFIG = ".wrangler/test/wrangler.json";

/**
 * Copies the production settings of wrangler.jsonc to a folder of their own.
 * The plugin also reads any .dev.vars and .env next to the configuration it is
 * given. Next to wrangler.jsonc they are the developer's (DEV_NO_AUTH=1, real
 * keys), and a test must do the same on every computer.
 */
function configAlone() {
  const { env: _staging, ...config } = parse(readFileSync("wrangler.jsonc", "utf8"));
  config.main = resolve(config.main);
  config.assets.directory = resolve(config.assets.directory);
  mkdirSync(".wrangler/test", { recursive: true });
  writeFileSync(CONFIG, JSON.stringify(config));
  return config;
}

export default defineConfig(async () => {
  const wranglerConfig = configAlone();
  const migrations = await readD1Migrations("./migrations");
  return {
    envDir: false as const, // Vite reads .env too
    plugins: [
      cloudflareTest({
        wrangler: { configPath: CONFIG },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      provide: { wranglerConfig }, // for test/env.test.ts
      // Only to stop a test that hangs. GitHub's machines differ a lot: the test
      // that imports 250 transactions took 1.5 s on one, and over 5 s, the
      // default limit, on another.
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
