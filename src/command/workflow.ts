// AI 指令的每一則訊息在背景回答：送出時只建立一個 Cloudflare Workflow，由它跑完 AI 的工具迴圈、存下回答。
// 網頁定時讀 command_turns 顯示進度，關掉頁面也會做完。
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { aiPorts } from "../ai";
import { STEP } from "../background-run";
import type { Env } from "../env";
import { usesSandbox } from "../sync/mercury-source";
import { TURN_RUN } from "./conversation";
import { runTurn } from "./run";

export class CommandWorkflow extends WorkflowEntrypoint<Env, { turnId: string; today: string }> {
  async run(event: Readonly<WorkflowEvent<{ turnId: string; today: string }>>, step: WorkflowStep) {
    const { turnId, today } = event.payload;
    // The instance id is the attempt (launch in run.ts). The step runs once: a rerun would call the AI and make its
    // 提案 again; the reason of a failure is kept on the turn, and the page offers 重試. A step that fails or runs out
    // of time is recorded on the turn, as SyncWorkflow does.
    const run = { id: turnId, attempt: event.instanceId };
    await TURN_RUN.carryOut(this.env.DB, step, run, () =>
      step.do("answer", STEP, async () => {
        await runTurn(this.env.DB, this.env.BUCKET, aiPorts(this.env).commandAgent, run, { today, sandbox: usesSandbox(this.env) });
      }),
    );
  }
}
