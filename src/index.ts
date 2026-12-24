import { app } from "./app";
import type { Env } from "./env";
import { runDaily } from "./jobs";

export { SyncWorkflow } from "./sync-workflow";
export { CommandWorkflow } from "./command/workflow";

export default {
  fetch: app.fetch,
  // Once a day (the cron in wrangler.jsonc)
  async scheduled(_ctrl: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runDaily(env));
  },
} satisfies ExportedHandler<Env>;
