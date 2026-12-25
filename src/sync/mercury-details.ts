// The 交易明細 page's 銀行資料: what Mercury's raw data says about a 交易, for the owner. It is wider than what the AI
// sees, and never feeds an AI: what leaves for the AI is decided in src/ai-view.ts, whose rows are marked here.
import { mercuryAiDetails } from "../ai-view";
import { listOf, named, say, type Label } from "../i18n";
import { fmtDateTime } from "../lib/util";
import { MERCURY_STATUS_LABEL, mercuryFacts } from "./mercury-facts";

export interface DetailRow {
  /** Both in the language of now */
  label: string;
  value: string;
  /** An outside link (Mercury's addresses only) */
  href?: string;
  /** The AI sees this too when classifying, as one of Mercury's clues or inside the description */
  ai?: boolean;
}

/**
 * The rows the AI sees when classifying, plus those only for the owner (times, status, failure reason, the currency
 * conversion, attachments, the Mercury link). Mercury's `details` (addresses, account and routing numbers) are never
 * shown. The page looks up the related transactions' ids as links itself.
 */
export function mercuryDetailRows(rawJson: string | null): DetailRow[] {
  const f = mercuryFacts(rawJson);
  const ai = mercuryAiDetails(rawJson);
  const rows: DetailRow[] = [];
  const add = (label: Label, value: string | null, extra: Partial<DetailRow> = {}) => {
    if (value) rows.push({ label: say(label), value, ...extra });
  };
  add("交易類型", ai.kind ?? null, { ai: true });
  if (!f.isTreasury) add("Mercury 狀態", named(MERCURY_STATUS_LABEL, f.status));
  add("建立時間", fmtDateTime(f.createdAt));
  add("入帳時間", fmtDateTime(f.postedAt));
  if (f.status === "pending") add("預計完成", fmtDateTime(f.estimatedDeliveryDate));
  add("失敗時間", fmtDateTime(f.failedAt));
  add("失敗原因", f.reasonForFailure);
  add("銀行上的對象", f.counterpartyName);
  add("對象暱稱", ai.counterparty_nickname ?? null, { ai: true });
  add("銀行描述", f.bankDescription, { ai: true });
  add("對外備註", f.externalMemo, { ai: true });
  add("Mercury 備註", f.note, { ai: true });
  add("Treasury 證券", f.security);
  add("Mercury 分類", ai.mercury_category ?? null, { ai: true });
  add("分類", ai.category ?? null, { ai: true });
  add("Mercury GL code", ai.gl_code ?? null, { ai: true });
  add("商家類別", ai.merchant_category ?? null, { ai: true });
  add("幣別", ai.currency ?? null, { ai: true });
  add("外幣換算", say(listOf(f.exchange.map(([k, v]) => `${k}: ${v}`))));
  add("支票號碼", f.checkNumber);
  add("相關交易", ai.related ?? null, { ai: true });
  add("Mercury 上的附件", say(listOf(f.attachments)));
  if (f.missingReceipt) add("收據##一個", say("Mercury 標示這筆缺收據"));
  if (f.dashboardLink) rows.push({ label: "Mercury", value: say("在 {site} 開啟", { site: "Mercury" }), href: f.dashboardLink });
  return rows;
}
