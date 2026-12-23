import { app } from "./app";
import type { Env } from "./env";
import { runDaily } from "./jobs";

export { SyncWorkflow } from "./sync-workflow";
export { CommandWorkflow } from "./command/workflow";

export default {
  fetch: app.fetch,
  // 每天一次（見 wrangler.jsonc 的 cron）：補抓、分類、配對、核對，最後備份。
  async scheduled(_ctrl: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runDaily(env));
  },
} satisfies ExportedHandler<Env>;
