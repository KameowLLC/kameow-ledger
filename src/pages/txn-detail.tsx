// The 交易明細 page: one 交易, its 分類 and where it came from, what can be done with it now (edit and confirm, void,
// 調整, ask the AI again, or its 備註 alone where the 分類 is not edited), the bank's fields, related 交易, its 收據 and
// its 修改紀錄; and the routes of those forms.
// For the owner only: no AI reads this loader (the AI 指令's get_txn is shaped in src/ai-view.ts).
import type { FC } from "hono/jsx";
import { dots, msg, named, say } from "../i18n";
import { sourceName } from "../labels";
import { txnWithSurroundings, type TxnWithSurroundings } from "../ledger/query";
import { isAi, provenanceLabel, reasonInWords } from "../ledger/provenance";
import { reviewTxn } from "../ledger/review";
import { TXN_FIELDS as F, correctCategory, noteBlocker, txnShown, updateTxnNote, voidManualTxn } from "../ledger/write";
import { ACTOR_LABEL, actionInWords, changeLines, shownBy } from "../lib/audit";
import { getCategories, type Category } from "../categories";
import { str } from "../lib/form";
import { fileKind, UPLOAD_ACCEPT, UPLOAD_HINT } from "../lib/upload";
import { bizDate, fmtMoney } from "../lib/util";
import { addReceipts, deleteReceipt, openReceipt } from "../receipts";
import { mercuryDetailRows } from "../sync/mercury-details";
import { stripeDetailRows } from "../sync/stripe-details";
import { stripeDepositProposal } from "../sync/stripe-deposits";
import { Send, SendButton } from "../views/send";
import { CategorySelect, Field, Money, OpenDialog, PageHead, ReclassifyDialog, StatusChips } from "../views/ui";
import { page, pageRoutes } from "./page";

/** The 交易 and what surrounds it (src/ledger/query.ts), with what this page adds to show it. */
export interface TxnDetail extends TxnWithSurroundings {
  cats: Category[];
  /** Its own 分類 */
  cat: Category | undefined;
  /** The 分類 its 調整 moved it to (its effective 分類), when that is not its own */
  adjustedTo: Pick<Category, "code" | "name"> | null;
  /** The fields the bank or Stripe gave (not the sensitive ones such as account numbers, addresses or the customer); none for a manual 交易 */
  bankRows: ReturnType<typeof mercuryDetailRows>;
  /** The 調整 to 8000 proposed for a Mercury deposit from Stripe in a closed month (ADR 0011 §13); null when none */
  stripeProposal: { code: string; reason: string } | null;
}

/** null when there is no such 交易. */
export async function loadTxnDetail(db: D1Database, id: string): Promise<TxnDetail | null> {
  const [d, cats] = await Promise.all([txnWithSurroundings(db, id), getCategories(db)]);
  if (!d) return null;
  const { t } = d;
  return {
    ...d,
    cats,
    cat: cats.find((k) => k.code === t.category_code),
    adjustedTo: t.effective_category_code === t.category_code ? null : { code: t.effective_category_code, name: cats.find((k) => k.code === t.effective_category_code)?.name ?? "" },
    bankRows: t.source === "mercury" ? mercuryDetailRows(t.raw_json) : t.source === "stripe" ? stripeDetailRows(t.raw_json) : [],
    stripeProposal: t.source === "mercury" ? await stripeDepositProposal(db, t) : null,
  };
}

export const TxnDetailView: FC<TxnDetail> = (d) => {
  const { t, cats, cat, can, bankRows, relatedMercury: relTxns, related, receipts, history } = d;
  const id = t.id;
  const lockedPosted = !!t.locked && t.status === "posted";
  /** Why its 分類 is corrected with a 調整 and not edited */
  const adjustOnly = lockedPosted ? msg("這個月已關帳") : msg("這筆交易已經用調整改過分類");
  return (
    <>
      <PageHead back={["/transactions", say("交易")]} title={<>{t.payee_raw || say("（無對象）")} <Money cents={t.amount_cents} signed /></>} sub={dots(t.txn_date, t.account_name)} />
      <div class="panel">
        <dl class="kv">
          <dt>{say("狀態")}</dt><dd><StatusChips t={t} />{lockedPosted && <span class="chip">{say("已關帳##交易")}</span>}</dd>
          <dt>{say("記帳日")}</dt><dd>{t.txn_date}{t.source_date !== t.txn_date && <span class="muted">{say("（來源日期 {date}）", { date: t.source_date })}</span>}</dd>
          <dt>{say("帳戶##一個")}</dt><dd>{t.account_name}<span class="muted small">{say("（{note}）", { note: d.accountType })}</span></dd>
          <dt>{say("描述")}</dt><dd>{t.description || "—"}</dd>
          <dt>{say("分類")}</dt><dd>{t.category_code} {cat?.name}{d.adjustedTo && <span class="muted">{say("（已調整為 {code} {name}）", { code: d.adjustedTo.code, name: d.adjustedTo.name })}</span>}</dd>
          <dt>{say("分類來源")}</dt><dd>{provenanceLabel(t.classified_by)}{isAi(t.classified_by) && t.ai_confidence != null && say("（信心度 {n}）", { n: t.ai_confidence.toFixed(2) })}</dd>
          {t.ai_reason && (<><dt>{say("原因")}</dt><dd>{reasonInWords(t)}</dd></>)}
          <dt>{say("備註")}</dt><dd>{t.note || "—"}</dd>
          <dt>{say("來源")}</dt><dd>{sourceName(t.source)}{t.external_id && <span class="muted small"> {t.external_id}</span>}</dd>
        </dl>
        {can.reclassify && (
          <div class="row" style="margin-top:12px">
            <OpenDialog target={`ai-${t.id}`} ghost>{say("請 AI 重新分類")}</OpenDialog>
            <ReclassifyDialog t={t} />
          </div>
        )}
      </div>

      {bankRows.length > 0 && (
        <div class="panel">
          <strong>{t.source === "stripe" ? say("Stripe 資料") : say("銀行資料")}</strong>
          <dl class="kv" style="margin-top:8px">
            {bankRows.map((r) => (
              <>
                <dt>{r.label}</dt>
                <dd>
                  {r.href ? <a href={r.href} target="_blank" rel="noopener noreferrer">{r.value} ↗</a> : r.value}
                  {r.ai && <span class="chip" style="margin-left:6px" title={say("AI 分類時也會看到這個欄位")}>{say("AI")}</span>}
                  {r.label === say("相關交易") && relTxns.length > 0 && (
                    <div class="small">
                      {relTxns.map((x) => <div><a href={`/transactions/${x.id}`}>{x.txn_date} {x.payee_raw ?? ""} {fmtMoney(x.amount_cents)}</a> <span class="muted">{x.kind}</span></div>)}
                    </div>
                  )}
                </dd>
              </>
            ))}
          </dl>
        </div>
      )}

      {related.length > 0 && (
        <div class="panel">
          <strong>{say("相關交易")}</strong>
          {related.map((r) => (
            <div class="small"><a href={`/transactions/${r.id}`}>{r.txn_date} {fmtMoney(r.amount_cents)} {r.category_code}</a> <span class="muted">{r.id === t.linked_txn_id ? say("轉帳的另一邊") : r.id === t.adjusts_txn_id ? say("被調整的原交易") : r.description}</span></div>
          ))}
        </div>
      )}

      <div class="panel" id="receipts">
        <strong>{say("收據")}</strong>
        {receipts.length === 0 && <p class="small muted">{say("還沒有收據。")}</p>}
        <div class="receipts">
          {receipts.map((r) => (
            <div class="receipt">
              {fileKind(r.content_type).preview ? (
                <a href={`/receipts/${r.id}`} target="_blank" rel="noopener"><img src={`/receipts/${r.id}`} alt={r.filename} loading="lazy" /></a>
              ) : (
                <a class="file" href={`/receipts/${r.id}`} target="_blank" rel="noopener">{fileKind(r.content_type).label}</a>
              )}
              <div class="small"><a href={`/receipts/${r.id}`} target="_blank" rel="noopener">{r.filename}</a></div>
              <div class="small muted">{dots(say("{n} KB", { n: (r.size_bytes / 1024).toFixed(0) }), bizDate(r.uploaded_at))}</div>
              <Send to={`/receipts/${r.id}/delete`}><button class="ghost" type="submit">{say("刪除")}</button></Send>
            </div>
          ))}
        </div>
        <Send to={`/transactions/${id}/receipts`} files style="margin-top:10px">
          <div class="row">
            <input type="file" name="file" accept={UPLOAD_ACCEPT} multiple required />
            <button type="submit">{say("上傳")}</button>
            <span class="small muted">{say(UPLOAD_HINT)}</span>
          </div>
        </Send>
      </div>

      {can.edit && (
        <Send class="panel" to={`/transactions/${id}/edit`} shown={{ ...txnShown(t), note: t.note }} style="max-width:520px">
          <Field label={say("分類")} id="txn-edit-category_code"><CategorySelect id="txn-edit-category_code" cats={cats} value={t.category_code} /></Field>
          <Field label={say(F.note.label)} id="txn-edit-note"><input id="txn-edit-note" type="text" name="note" value={t.note ?? ""} {...F.note.input} /></Field>
          <div class="field"><label><input type="checkbox" name="make_rule" value="1" /> {say("之後同一個對象（{payee}）都用這個分類", { payee: t.payee_norm || "—" })}</label></div>
          <div class="row">
            <button type="submit">{say("儲存並確認")}</button>
            {can.void && <SendButton to={`/transactions/${id}/void`} class="danger">{say("作廢")}</SendButton>}
          </div>
        </Send>
      )}
      {!can.edit && !noteBlocker(t) && (
        // The 分類 is corrected by 調整 here, but the 備註 is commentary: it changes alone, and nothing else does
        <Send class="panel" to={`/transactions/${id}/note`} shown={{ note: t.note }} style="max-width:520px">
          <p class="small muted">{say("{why}，這裡只改備註：分類和確認狀態都不會變。", { why: adjustOnly })}</p>
          <Field label={say(F.note.label)} id="txn-note"><input id="txn-note" type="text" name="note" value={t.note ?? ""} {...F.note.input} /></Field>
          <button type="submit">{say("儲存備註")}</button>
        </Send>
      )}
      {can.adjust && d.stripeProposal && (
        // Confirming the proposal is the page's own 調整, with the 分類 and the reason filled in
        <Send class="panel" to={`/transactions/${id}/adjust`} shown={txnShown(t)} style="max-width:520px">
          <strong>{say("建議調整為 {code} 內部轉帳", { code: d.stripeProposal.code })}</strong>
          <p class="small muted">{say("這筆是 Stripe 撥款到 Mercury：收入已經記在 Stripe 帳戶，記成 {code} 會算兩次。{why}，原交易不會被修改；確認後系統在今天記一對金額相反的調整，帳戶餘額不變。要維持原本的分類，就把這筆交易的警示標成已處理。", { code: t.effective_category_code, why: adjustOnly })}</p>
          <input type="hidden" name="category_code" value={d.stripeProposal.code} />
          <Field label={say(F.reason.label)} id="txn-stripe-reason"><input id="txn-stripe-reason" type="text" name="reason" value={d.stripeProposal.reason} {...F.reason.input} /></Field>
          <button type="submit">{say("確認調整為 {code}", { code: d.stripeProposal.code })}</button>
        </Send>
      )}
      {can.adjust && (
        <Send class="panel" to={`/transactions/${id}/adjust`} shown={txnShown(t)} style="max-width:520px">
          <strong>{say("調整分類")}</strong>
          <p class="small muted">{say("{why}，原交易不會被修改。系統會在今天記一對金額相反的調整：一筆沖回目前的分類，一筆記到新分類，帳戶餘額不變。", { why: adjustOnly })}</p>
          <Field label={say("新分類")} id="txn-adjust-category_code"><CategorySelect id="txn-adjust-category_code" cats={cats} value={t.effective_category_code} /></Field>
          <Field label={say(F.reason.label)} id="txn-adjust-reason"><input id="txn-adjust-reason" type="text" name="reason" {...F.reason.input} /></Field>
          <button type="submit">{say("新增調整")}</button>
        </Send>
      )}

      <h2>{say("修改紀錄")}</h2>
      <div class="tablewrap">
        <table>
          <thead><tr><th>{say("日期（MT）")}</th><th>{say("誰")}</th><th>{say("動作")}</th><th>{say("內容")}</th></tr></thead>
          <tbody>
            {history.length === 0 && <tr><td colspan={4} class="muted">{say("沒有修改紀錄。")}</td></tr>}
            {history.map((a) => (
              <tr><td class="small">{bizDate(a.at)}</td><td>{named(ACTOR_LABEL, a.actor)}</td><td>{actionInWords(a.action)}</td><td class="small muted">{changeLines(a).map((x) => <div>{x}</div>)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
};

export const txnDetailRoutes = pageRoutes();

txnDetailRoutes.get("/transactions/:id", async (c) => {
  const d = await loadTxnDetail(c.env.DB, c.req.param("id"));
  if (!d) return c.text(say("找不到這筆交易"), 404);
  return page(c, say("交易明細"), <TxnDetailView {...d} />);
});

txnDetailRoutes.post("/transactions/:id/edit", async (c) => {
  const b = await c.req.parseBody();
  const id = c.req.param("id");
  await reviewTxn(c.env.DB, id, { category_code: str(b.category_code), note: str(b.note), make_rule: !!b.make_rule }, shownBy(b));
  return c.redirect(`/transactions/${id}`, 303);
});

// 備註 only, where the 分類 is not edited (a closed month, a 交易 a 調整 moved): never its 分類 or review status
txnDetailRoutes.post("/transactions/:id/note", async (c) => {
  const b = await c.req.parseBody();
  const id = c.req.param("id");
  await updateTxnNote(c.env.DB, id, str(b.note), { decidedOn: shownBy(b) });
  return c.redirect(`/transactions/${id}`, 303);
});

txnDetailRoutes.post("/transactions/:id/void", async (c) => {
  await voidManualTxn(c.env.DB, c.req.param("id"), { decidedOn: shownBy(await c.req.parseBody()) });
  return c.redirect(`/transactions/${c.req.param("id")}`, 303);
});

// 調整分類: corrected as the 交易 is when the form arrives: a 調整 if its month is closed or a 調整 already moved it
// (an edit if the month was reopened meanwhile and no 調整 moved it)
txnDetailRoutes.post("/transactions/:id/adjust", async (c) => {
  const b = await c.req.parseBody();
  await correctCategory(c.env.DB, c.req.param("id"), { category_code: str(b.category_code), reason: str(b.reason) }, { decidedOn: shownBy(b) });
  return c.redirect(`/transactions/${c.req.param("id")}`, 303);
});

// 收據: uploaded from this page, served back to it, and deleted from it
txnDetailRoutes.post("/transactions/:id/receipts", async (c) => {
  const id = c.req.param("id");
  const b = await c.req.parseBody({ all: true });
  const files = ([] as unknown[]).concat(b.file ?? []).filter((f): f is File => f instanceof File);
  // All or nothing: one refused file stores none of them
  await addReceipts(c.env.DB, c.env.BUCKET, id, files);
  return c.redirect(`/transactions/${id}#receipts`, 303);
});

txnDetailRoutes.get("/receipts/:id", async (c) => {
  const { receipt: r, body } = await openReceipt(c.env.DB, c.env.BUCKET, c.req.param("id"));
  return c.body(body, 200, {
    "Content-Type": r.content_type,
    "Content-Length": String(r.size_bytes),
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(r.filename)}`,
  });
});

txnDetailRoutes.post("/receipts/:id/delete", async (c) => {
  const txnId = await deleteReceipt(c.env.DB, c.env.BUCKET, c.req.param("id"));
  return c.redirect(`/transactions/${txnId}#receipts`, 303);
});
