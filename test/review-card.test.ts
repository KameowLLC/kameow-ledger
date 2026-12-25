import { beforeEach, describe, expect, it } from "vitest";
import { classifiedBy, isAi, provenanceLabel, ruleIdOf } from "../src/ledger/provenance";
import { cardPolicy, confirmSure, isLarge, reviewQueue, sureItems } from "../src/ledger/review";
import { getTxn, updateTxnByUser, upsertSourceTxn } from "../src/ledger/write";
import { DEFAULT_SETTINGS } from "../src/settings";
import { categorise, db, freshDb, html, lock, src } from "./helpers";

describe("classified_by: who filed a 交易's 分類", () => {
  it("is built, read and shown to the owner in one place", () => {
    expect([classifiedBy.fixed, classifiedBy.user, classifiedBy.rule("01HX"), classifiedBy.ai("claude-x")]).toEqual(["fixed", "user", "rule:01HX", "ai:claude-x"]);
    expect([null, "fixed", "user", "rule:01HX", "ai:claude-x"].map(isAi)).toEqual([false, false, false, false, true]);
    expect([null, "fixed", "rule:01HX", "ai:m"].map(ruleIdOf)).toEqual([null, null, "01HX", null]);
    expect([null, "fixed", "user", "rule:01HX", "ai:claude-x"].map(provenanceLabel)).toEqual(["還沒分類", "固定對應", "你", "規則", "AI（claude-x）"]);
  });
});

describe("the 待確認 card's policy (ADR 0009, ADR 0010)", () => {
  const s = DEFAULT_SETTINGS; // 門檻 0.85, 確認筆數 2, 大額 $5,000
  const card = (over: Record<string, unknown> = {}) => ({
    amount_cents: -4900, category_code: "6200", payee_norm: "GITHUB", raw_json: "{}", classified_by: "ai:m", ai_confidence: 0.9, ...over,
  });

  it.each([
    ["an AI 分類 at the 門檻, the payee confirmed twice", card({ ai_confidence: 0.85 }), 2, { ai_unsure: false, precheck_rule: true, ai_sure: true }],
    ["below the 門檻", card({ ai_confidence: 0.84 }), 2, { ai_unsure: true, precheck_rule: true, ai_sure: false }],
    ["the payee confirmed once", card(), 1, { ai_unsure: false, precheck_rule: false, ai_sure: false }],
    ["大額", card({ amount_cents: -500000 }), 5, { ai_unsure: false, precheck_rule: true, ai_sure: false }],
    ["just under 大額", card({ amount_cents: 499999 }), 5, { ai_unsure: false, precheck_rule: true, ai_sure: true }],
    ["a Treasury 交易", card({ raw_json: JSON.stringify({ type: "maturityPosted" }) }), 5, { ai_unsure: false, precheck_rule: false, ai_sure: false }],
    ["a 規則's 分類", card({ classified_by: "rule:r1", ai_confidence: null }), 5, { ai_unsure: false, precheck_rule: true, ai_sure: false }],
    ["待分類", card({ category_code: "9999", classified_by: null, ai_confidence: null }), 5, { ai_unsure: false, precheck_rule: false, ai_sure: false }],
    ["no payee", card({ payee_norm: "" }), 5, { ai_unsure: false, precheck_rule: false, ai_sure: false }],
  ])("%s", (_name, t, confirmed, want) => {
    expect(cardPolicy(t as never, confirmed, s)).toEqual(want);
  });

  it("確認筆數 0 pre-checks nothing, and so nothing is 有把握", () => {
    expect(cardPolicy(card() as never, 9, { ...s, ai_trust_min_confirmed: 0 })).toEqual({ ai_unsure: false, precheck_rule: false, ai_sure: false });
  });

  it("大額 is the same line for the final check and for the card: at the 門檻 is 大額", () => {
    expect([499999, 500000, -500000, -499999].map((c) => isLarge(c, s))).toEqual([false, true, true, false]);
  });
});

describe("確認全部有把握的, through its own interface", () => {
  beforeEach(freshDb);

  const suggested = async (date: string, confidence: number) => {
    const t = await upsertSourceTxn(db(), src({ date, source_ts: `${date}T18:00:00Z` }));
    await categorise(t.id, "6200", { review: "needs_review", confidence });
    return t.id;
  };
  const history = async () => {
    for (const d of ["2026-02-01", "2026-02-02"]) await categorise((await upsertSourceTxn(db(), src({ date: d, source_ts: `${d}T18:00:00Z` }))).id, "6200");
  };

  it("the page sends what it showed and the module reads it back", async () => {
    await history();
    const a = await suggested("2026-03-10", 0.9);
    const b = await suggested("2026-03-11", 0.95);
    const { rows } = await reviewQueue(db(), { sort: "old" }, DEFAULT_SETTINGS);
    const sent = sureItems(rows);
    const shown = { amount_cents: -4900, payee: "GitHub", category_code: "6200" };
    expect(JSON.parse(sent)).toEqual([{ id: a, txn_date: "2026-03-10", ...shown }, { id: b, txn_date: "2026-03-11", ...shown }]);
    expect(await confirmSure(db(), sent, DEFAULT_SETTINGS)).toEqual({ confirmed: 2, skipped: 0 });
    for (const id of [a, b]) expect(await getTxn(db(), id)).toMatchObject({ review_status: "confirmed", category_code: "6200" });
  });

  it("counts a malformed item, an unknown 交易 and a card that changed as skipped", async () => {
    await history();
    const ok = await suggested("2026-03-10", 0.9);
    const unsure = await suggested("2026-03-11", 0.3);
    const closed = await suggested("2026-01-11", 0.9);
    await lock("2026-01");
    const sent = [{ id: ok, category_code: "6210" }, { id: ok, category_code: "6200" }, { id: unsure }, { id: closed }, { id: "nope" }, { id: 7 }, "garbage", null];
    expect(await confirmSure(db(), JSON.stringify(sent), DEFAULT_SETTINGS)).toEqual({ confirmed: 1, skipped: 7 });
    for (const nothing of ["", "[", "{}", "null"]) expect(await confirmSure(db(), nothing, DEFAULT_SETTINGS), nothing).toEqual({ confirmed: 0, skipped: 0 });
  });

  it("a 交易's page shows 分類來源 in words", async () => {
    const id = await suggested("2026-03-10", 0.9);
    expect(await html(`/transactions/${id}`)).toContain("<dt>分類來源</dt><dd>AI（test）（信心度 0.90）</dd>");
    await updateTxnByUser(db(), id, { category_code: "6210" });
    expect(await html(`/transactions/${id}`)).toContain("<dt>分類來源</dt><dd>你</dd>");
  });
});
