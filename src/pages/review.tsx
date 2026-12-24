// The 待確認 page: the 交易 waiting for the owner to confirm their 分類, one card each, sorted by date or confidence.
// Every AI 分類 waits here (docs/adr/0009-ai-suggests-owner-confirms.md): a card the AI is unsure of is marked and
// listed first, and a payee the owner keeps confirming the same way has 「這個對象以後都這樣分」 checked already.
// A card confirms (with a new 分類 and a 規則 if asked) or asks the AI again; either answer replaces the card.
// 確認全部有把握的 confirms at once the cards marked 有把握 (docs/adr/0010-confirm-the-sure-cards-at-once.md).
import type { FC } from "hono/jsx";
import { reclassifyWithAI } from "../classify/engine";
import { dots, labels, say, sentences } from "../i18n";
import { reasonInWords } from "../ledger/provenance";
import { reviewTotal } from "../ledger/query";
import { REVIEW_LIMIT, REVIEW_SORTS, confirmSure, getReviewRow, payeeCards, reviewQueue, reviewTxn, sureItems, type ReviewRow, type ReviewSort } from "../ledger/review";
import { txnActions, txnShown } from "../ledger/write";
import { getCategories, type Category } from "../categories";
import { shownBy } from "../lib/audit";
import { str } from "../lib/form";
import { getSettings } from "../settings";
import { fmtMoney } from "../lib/util";
import { Gone, Send, SendButton, along } from "../views/send";
import { CategorySelect, Money, OpenDialog, PageHead, ReclassifyDialog, Tabs } from "../views/ui";
import { page, pageRoutes, sentQuery } from "./page";

const REVIEW_SORT_LABEL = labels<ReviewSort>({ new: "最新的在前", old: "最舊的在前", low: "信心度低的在前", high: "信心度高的在前" });

export interface ReviewPage {
  cats: Category[];
  sort: ReviewSort;
  /** The first REVIEW_LIMIT 交易 in this order */
  rows: ReviewRow[];
  /** Every 交易 in 待確認, past the cards shown */
  total: { count: number; cents: number };
  /** What 確認全部有把握的 just did, from the address it sent the owner back to */
  done?: { confirmed: number; skipped: number };
}

const count = (v: string | undefined) => (v && /^\d{1,4}$/.test(v) ? Number(v) : 0);

/** `q`, the page's query: `sort`, `first` (a 交易's 待確認 chip) and what 確認全部有把握的 did. */
export async function loadReview(db: D1Database, q: Record<string, string>): Promise<ReviewPage> {
  const [cats, settings] = await Promise.all([getCategories(db), getSettings(db)]);
  const [queue, total] = await Promise.all([reviewQueue(db, q, settings), reviewTotal(db)]);
  const done = { confirmed: count(q.confirmed), skipped: count(q.skipped) };
  return { cats, ...queue, total, done: done.confirmed || done.skipped ? done : undefined };
}

/** The AI's confidence (0 to 1) as a bar with its figure: at a glance which cards to read closely. */
const Confidence = ({ value }: { value: number }) => {
  const n = value.toFixed(2);
  return (
    <div class="conf" role="img" aria-label={say("信心度 {n}", { n })}><span class="small muted">{say("信心度")}</span><div class="track"><div style={`width:${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`}></div></div><span class="small">{n}</span></div>
  );
};

/**
 * One 交易 on the 待確認 page. Confirming removes the card; asking the AI again replaces it with a card for the AI's
 * new 分類, which waits here like every AI 分類. `also`: it comes with the answer to another card.
 */
const ReviewCard = ({ t, cats, also }: { t: ReviewRow; cats: Category[]; also?: boolean }) => (
  <div class="card" id={`r-${t.id}`} {...along(also)}>
    <Send to={`/transactions/${t.id}/confirm`} replace={`#r-${t.id}`} shown={txnShown(t)}>
      <div class="hd">
        <span>
          <a href={`/transactions/${t.id}`}>{t.payee_raw || say("（無對象）")}</a> {t.ai_unsure && <span class="chip warn">{say("AI 沒把握")}</span>}{t.ai_sure && <span class="chip ok">{say("有把握")}</span>}
        </span>
        <span class="amt"><Money cents={t.amount_cents} signed /></span>
      </div>
      <div class="small muted">{dots(t.txn_date, t.account_name, t.description)}</div>
      {t.ai_reason && <div class="small">{reasonInWords(t)}</div>}
      {t.ai_confidence != null && <Confidence value={t.ai_confidence} />}
      {!t.classified_by && <div class="small muted">{say("還沒有建議分類。")}</div>}
      <div class="row" style="margin-top:10px">
        <div class="grow"><CategorySelect cats={cats} value={t.category_code} attrs={{ "aria-label": say("分類") }} /></div>
        <label class="small"><input type="checkbox" name="make_rule" value="1" checked={t.precheck_rule} data-precheck={t.precheck_rule ? t.category_code : undefined} /> {say("這個對象以後都這樣分")}</label>
        {txnActions(t).reclassify && <OpenDialog target={`ai-${t.id}`} ghost>{say("請 AI 重新分類")}</OpenDialog>}
        <button type="submit">{say("確認")}</button>
      </div>
    </Send>
    {txnActions(t).reclassify && <ReclassifyDialog t={t} replace={`#r-${t.id}`} />}
  </div>
);

export const ReviewView: FC<ReviewPage> = ({ cats, sort, rows, total, done }) => {
  const n = rows.length;
  const sure = rows.filter((t) => t.ai_sure);
  return (
    <>
      <PageHead title={say("待確認")} sub={total.count ? say("{n} 筆等你確認分類・合計 {amount}", { n: total.count, amount: fmtMoney(total.cents) }) : undefined}>
        {sure.length > 0 && (
          // The cards shown, each with what it shows: what the owner saw is what is confirmed
          <Send to="/review/confirm-sure">
            <input type="hidden" name="items" value={sureItems(rows)} />
            <SendButton confirm={say("照卡片上的分類確認這 {n} 筆標「有把握」的交易？不會建規則。", { n: sure.length })}>{say("確認全部有把握的（{n} 筆）", { n: sure.length })}</SendButton>
          </Send>
        )}
      </PageHead>
      {done && (
        <div class={done.skipped ? "alert" : "alert ok"} role="status">
          <span>{sentences(say("已確認 {n} 筆。", { n: done.confirmed }), done.skipped > 0 && say("{n} 筆在頁面打開後變了，沒有確認，請一張一張看。", { n: done.skipped }))}</span>
        </div>
      )}
      {n > 1 && <Tabs label={say("排序")} items={REVIEW_SORTS.map((k): [string, string, boolean] => [k === "new" ? "/review" : `/review?sort=${k}`, say(REVIEW_SORT_LABEL[k]), k === sort])} />}
      {n === 0 && <p class="muted">{say("沒有需要確認的交易。")}</p>}
      {rows.map((t) => <ReviewCard t={t} cats={cats} />)}
      {n === REVIEW_LIMIT && <p class="muted small">{say("只顯示依目前排序的前 {n} 筆，處理完再重新整理。", { n: REVIEW_LIMIT })}</p>}
    </>
  );
};

export const reviewRoutes = pageRoutes();

reviewRoutes.get("/review", async (c) => page(c, say("待確認"), <ReviewView {...await loadReview(c.env.DB, sentQuery(c.req.query()))} />));

// 確認全部有把握的: `items` is the cards the page showed (`sureItems`); a card that changed since is skipped
reviewRoutes.post("/review/confirm-sure", async (c) => {
  const { confirmed, skipped } = await confirmSure(c.env.DB, str((await c.req.parseBody()).items), await getSettings(c.env.DB));
  return c.redirect(`/review?confirmed=${confirmed}${skipped ? `&skipped=${skipped}` : ""}`, 303);
});

// A card's 確認, with a new 分類 and a 規則 if asked. The answer removes the card, and what the 規則 made of the payee's
// other cards comes with it: those it confirmed go too, and one that still waits shows its new 分類.
reviewRoutes.post("/transactions/:id/confirm", async (c) => {
  const [db, id, b] = [c.env.DB, c.req.param("id"), await c.req.parseBody()];
  const settings = await getSettings(db);
  const before = b.make_rule ? await payeeCards(db, id, settings) : null;
  await reviewTxn(db, id, { category_code: str(b.category_code), make_rule: !!b.make_rule }, shownBy(b));
  if (!before?.size) return c.body("");
  const [after, cats] = await Promise.all([payeeCards(db, id, settings), getCategories(db)]);
  return c.html(
    <>
      {[...before.keys()].filter((x) => !after.has(x)).map((x) => <Gone id={`r-${x}`} />)}
      {[...after.values()].filter((t) => t.category_code !== before.get(t.id)?.category_code).map((t) => <ReviewCard t={t} cats={cats} also />)}
    </>,
  );
});

// 請 AI 重新分類, from a 待確認 card (htmx: a card for the AI's answer replaces it) or from 交易明細 (back to that page).
reviewRoutes.post("/transactions/:id/reclassify", async (c) => {
  const id = c.req.param("id");
  const b = await c.req.parseBody();
  await reclassifyWithAI(c.env.DB, c.var.ai.classifier, id, str(b.hint));
  if (!c.req.header("HX-Request") || str(b.from) === "detail") return c.redirect(`/transactions/${id}`, 303);
  const [cats, settings] = await Promise.all([getCategories(c.env.DB), getSettings(c.env.DB)]);
  return c.html(<ReviewCard t={(await getReviewRow(c.env.DB, id, settings))!} cats={cats} />);
});
