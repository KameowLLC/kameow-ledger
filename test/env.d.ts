import type { D1Migration } from "cloudflare:test";
import type { Env as AppEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

declare module "vitest" {
  interface ProvidedContext {
    /** The settings of wrangler.jsonc the tests run with (vitest.config.ts) */
    wranglerConfig: { vars: Record<string, string> };
  }
}
