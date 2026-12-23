// Which 交易 a change by the program may still write when it lands: the 分類 engine's automatic 分類, the
// owner's 請 AI 重新分類, a deposit from Stripe sent back to 待確認, a 交易 handed back to the AI's queue and a pending
// 交易 the bank no longer has. One table: the 交易's state as the change lands, and whether each change writes.
import { beforeEach, describe, expect, it } from "vitest";
import { UNCATEGORIZED } from "../src/category-roles";
import { applyClassification, correctCategory, getTxn, releaseToAiQueue, returnToReview, upsertSourceTxn, voidMissingSourceTxn, type Txn } from "../src/ledger/write";
import { categorise, count, db, freshDb, lock, src } from "./helpers";

beforeEach(freshDb);

const txn = async (id: string) => (await getTxn(db(), id))!;
const unlock = (period: string) => db().prepare("DELETE FROM period_locks WHERE period = ?").bind(period).run();

/** A 交易 a sync brought on 2026-03-10 and the AI filed under 6200, waiting in 待確認. */
async function aiWaiting(): Promise<Txn> {
  const t = await upsertSourceTxn(db(), src());
  await categorise(t.id, "6200", { review: "needs_review", confidence: 0.6 });
  return txn(t.id);
}
/** The owner filed it under 6200 (confirmed); March closed, it was adjusted to `to` in April, and March reopened. */
async function adjusted(...to: string[]): Promise<Txn> {
  const t = await upsertSourceTxn(db(), src());
  await categorise(t.id, "6200");
  await lock("2026-03");
  for (const code of to) await correctCategory(db(), t.id, { category_code: code, reason: "Example reason" }, { today: "2026-04-05" });
  await unlock("2026-03");
  return txn(t.id);
}

/** Each state: how it is made (the 交易 as the caller read it, then what happens before the change lands). */
const STATES: { state: string; make: () => Promise<{ from: Txn; meanwhile?: () => Promise<unknown> }> }[] = [
  { state: "the AI's 分類 waiting in 待確認", make: async () => ({ from: await aiWaiting() }) },
  {
    state: "on 待分類, held as fixed by an earlier version",
    make: async () => {
      const t = await upsertSourceTxn(db(), src());
      await db().prepare(`UPDATE transactions SET classified_by = 'fixed' WHERE id = ? AND category_code = '${UNCATEGORIZED}'`).bind(t.id).run();
      return { from: await txn(t.id) };
    },
  },
  {
    state: "filed by the owner",
    make: async () => {
      const t = await upsertSourceTxn(db(), src());
      await categorise(t.id, "6200");
      return { from: await txn(t.id) };
    },
  },
  { state: "pending", make: async () => ({ from: await txn((await upsertSourceTxn(db(), src({ status: "pending" }))).id) }) },
  { state: "in a month closed meanwhile", make: async () => ({ from: await aiWaiting(), meanwhile: () => lock("2026-03") }) },
  { state: "filed otherwise meanwhile", make: async () => {
    const from = await aiWaiting();
    return { from, meanwhile: () => categorise(from.id, "6210", { review: "needs_review", confidence: 0.7 }) };
  } },
  {
    state: "one of a 調整's two 交易",
    make: async () => {
      const t = await adjusted("6210");
      const row = (await db().prepare("SELECT id FROM transactions WHERE adjusts_txn_id = ? LIMIT 1").bind(t.id).first<{ id: string }>())!;
      return { from: await txn(row.id) };
    },
  },
  { state: "moved by a 調整", make: async () => ({ from: await adjusted("6210") }) },
  { state: "moved by a 調整 and back by another", make: async () => ({ from: await adjusted("6210", "6200") }) },
];

/** Each change, with the 交易 as the caller read it; whether it wrote. */
const CHANGES = {
  classify: (t: Txn) => applyClassification(db(), t, { code: "6210", review: "needs_review", by: "ai:test" }),
  request: (t: Txn) => applyClassification(db(), t, { code: "6210", review: "needs_review", by: "ai:test" }, { hint: "" }),
  returnToReview: (t: Txn) => returnToReview(db(), t, { code: "8000", by: "fixed", reason: "Example reason" }),
  releaseToAiQueue: (t: Txn) => releaseToAiQueue(db(), t, "Example reason"),
  voidMissing: (t: Txn) => voidMissingSourceTxn(db(), t.id),
} satisfies Record<string, (t: Txn) => Promise<boolean>>;
type Change = keyof typeof CHANGES;

/** Whether each change writes, by state, in the order of STATES. */
const WRITES: Record<Change, boolean[]> = {
  //               AI     fixed  owner  pend   closed stale  pair   moved  back
  classify:         [true,  true,  false, false, false, false, false, false, false],
  request:          [true,  true,  false, false, false, false, false, false, false],
  returnToReview:   [true,  true,  true,  false, false, false, false, false, true],
  releaseToAiQueue: [false, true,  false, false, false, false, false, false, false],
  voidMissing:      [false, false, false, true,  false, false, false, false, false],
};

describe("which 交易 a change by the program may still write", () => {
  const cases = STATES.flatMap((s, i) => (Object.keys(CHANGES) as Change[]).map((change) => ({ ...s, change, writes: WRITES[change][i] })));
  it.each(cases)("$change, $state: writes $writes", async ({ make, change, writes }) => {
    const { from, meanwhile } = await make();
    await meanwhile?.();
    const entries = await count("audit_log WHERE entity_id = ?", from.id);
    expect(await CHANGES[change](from)).toBe(writes);
    // Its audit entry exists exactly when it wrote
    expect(await count("audit_log WHERE entity_id = ?", from.id)).toBe(entries + (writes ? (change === "request" ? 2 : 1) : 0));
  });
});
