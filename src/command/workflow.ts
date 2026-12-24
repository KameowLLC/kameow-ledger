// Each message of the AI 指令 is answered in the background: sending one only creates a Cloudflare Workflow, which runs the
// AI's tool loop and stores the answer. The page reads command_turns for its progress, and closing it stops nothing.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { aiPorts } from "../ai";
import { STEP } from "../background-run";
import type { Env } from "../env";
import { inOwnersLang } from "../settings";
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
        await inOwnersLang(this.env.DB, () => runTurn(this.env.DB, this.env.BUCKET, aiPorts(this.env).commandAgent, run, { today, sandbox: usesSandbox(this.env) }));
      }),
    );
  }
}
