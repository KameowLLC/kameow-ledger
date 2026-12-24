import { env } from "cloudflare:test";
import { expect, inject, it } from "vitest";

/** The name of every binding in a wrangler configuration */
const bindings = (x: object): string[] =>
  Object.entries(x).flatMap(([key, value]) => (key === "binding" ? [value] : value && typeof value === "object" ? bindings(value) : []));

it("the tests' env is wrangler.jsonc and the migrations: nothing of this computer is in it", () => {
  const config = inject("wranglerConfig");
  const names = Object.keys(env).filter((name) => !name.startsWith("__VITEST_POOL_WORKERS_")); // the plugin's own
  expect(names.sort()).toEqual([...bindings(config), ...Object.keys(config.vars), "TEST_MIGRATIONS"].sort());
  // Named, not shown: a value from .dev.vars can be a key
  expect(Object.keys(config.vars).filter((name) => env[name as keyof typeof env] !== config.vars[name])).toEqual([]);
});
