// The 交易明細 page's Stripe 資料: what the ledger kept about a Stripe 交易 (ADR 0011 §9), for the owner. It never
// feeds an AI: what leaves for the AI is decided in src/ai-view.ts, whose rows are marked here.
import { stripeAiDetails } from "../ai-view";
import { say, type Label } from "../i18n";
import { bizDate, fmtMoney } from "../lib/util";
import type { DetailRow } from "./mercury-details";
import { stripeDashboardUrl, stripeFacts } from "./stripe-facts";

const day = (unix: number | null) => (unix == null ? null : bizDate(new Date(unix * 1000)));

/** The rows of a Stripe 交易: its type and products (the AI sees these), the amounts, days, payout, and the dashboard link. */
export function stripeDetailRows(rawJson: string | null): DetailRow[] {
  const f = stripeFacts(rawJson);
  const ai = stripeAiDetails(rawJson);
  const rows: DetailRow[] = [];
  const add = (label: Label, value: string | null, extra: Partial<DetailRow> = {}) => {
    if (value) rows.push({ label: say(label), value, ...extra });
  };
  add("Stripe 類型", [f.reportingCategory, f.type].filter(Boolean).join(" / ") || null, { ai: true });
  add("商品", ai.products ?? null, { ai: true });
  add("總額", f.amount == null ? null : fmtMoney(f.amount));
  add("Stripe 手續費", f.fee ? fmtMoney(-f.fee) : null);
  add("淨額", f.net == null ? null : fmtMoney(f.net));
  if (f.amountTax > 0) add("銷售稅", fmtMoney(f.amountTax));
  add("建立日", day(f.created));
  add("可動用日", day(f.availableOn));
  add("撥款", f.payout);
  add("預計到銀行", day(f.arrivalDate));
  add("Payment Link", f.paymentLink);
  const href = stripeDashboardUrl(f);
  if (href) rows.push({ label: "Stripe", value: say("在 {site} 開啟", { site: "Stripe" }), href });
  return rows;
}
