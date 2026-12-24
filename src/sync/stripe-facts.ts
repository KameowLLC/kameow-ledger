// What the ledger kept about a Stripe 交易 (raw_json, written by stripeSourceTxns in src/sync/stripe-source.ts), read
// back for 固定對應, the AI and the 交易明細 page. Only the fields ADR 0011 §9 lists are there: nothing about the customer.
import { say, type Label } from "../i18n";
import type { StripeProduct } from "./stripe-source";

/**
 * The 描述 of a Stripe 交易 that is not a payment's own (a payment's is its product names), by its reporting category; a
 * fee's by "fee". The ledger keeps the words as they are here, which a 規則 on 描述 compares, and shows them in the
 * language of now (descriptionInWords).
 */
export const STRIPE_DESCRIPTION = {
  fee: "Stripe 手續費",
  refund: "Stripe 退款",
  refund_failure: "Stripe 退款失敗",
  dispute: "Stripe 爭議款",
  dispute_reversal: "Stripe 爭議款退回",
  payout: "Stripe 撥款",
  payout_reversal: "Stripe 撥款退回",
} as const satisfies Record<string, Label>;

/** A 交易's 描述 as it is read: one the ledger gave a Stripe 交易 in the language of now; any other is data, as it came. */
export function descriptionInWords(t: { source: string; description: string | null }): string | null {
  const given = t.source === "stripe" && Object.values(STRIPE_DESCRIPTION).find((d) => d === t.description);
  return given ? say(given) : t.description;
}

export interface StripeFacts {
  reportingCategory: string | null;
  type: string | null;
  /** gross: a payment's or dispute's amount; fee: its fee; net: any other balance transaction */
  part: "gross" | "fee" | "net" | null;
  amount: number | null;
  fee: number | null;
  net: number | null;
  currency: string | null;
  /** Unix times, in seconds */
  created: number | null;
  availableOn: number | null;
  /** The object behind it (ch_…, po_…, …) */
  source: string | null;
  products: StripeProduct[];
  paymentLink: string | null;
  payout: string | null;
  arrivalDate: number | null;
  amountTax: number;
  livemode: boolean;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The facts of a Stripe 交易's raw_json; every field empty when it does not read. */
export function stripeFacts(rawJson: string | null): StripeFacts {
  let r: Record<string, unknown> = {};
  try {
    const parsed: unknown = rawJson ? JSON.parse(rawJson) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) r = parsed as Record<string, unknown>;
  } catch {
    // An unreadable raw_json has no facts
  }
  const part = r.part === "gross" || r.part === "fee" || r.part === "net" ? r.part : null;
  const products = Array.isArray(r.products)
    ? r.products.flatMap((p: unknown) => {
        const o = p as Record<string, unknown> | null;
        const id = str(o?.id);
        return id ? [{ id, name: str(o?.name) ?? id }] : [];
      })
    : [];
  return {
    reportingCategory: str(r.reporting_category), type: str(r.type), part,
    amount: num(r.amount), fee: num(r.fee), net: num(r.net), currency: str(r.currency),
    created: num(r.created), availableOn: num(r.available_on), source: str(r.source),
    products, paymentLink: str(r.payment_link), payout: str(r.payout), arrivalDate: num(r.arrival_date),
    amountTax: num(r.amount_tax) ?? 0, livemode: r.livemode === true,
  };
}

/**
 * A payment that carries sales tax: its gross 交易, which no 規則 and no AI file; it waits for the owner (ADR 0011 §11).
 * Its fee 交易 keeps the payment's amount_tax in raw_json but is filed by 固定對應 like any fee, so it is not one.
 */
export function carriesSalesTax(t: { source: string; raw_json: string | null }): boolean {
  if (t.source !== "stripe") return false;
  const f = stripeFacts(t.raw_json);
  return f.part === "gross" && f.amountTax > 0;
}

/**
 * SQL: the 交易 `t` carries sales tax (as carriesSalesTax), for the AI's queue. json_extract only runs on a valid
 * raw_json, which a Stripe 交易 always has.
 */
export const carriesSalesTaxSql = (t: string) =>
  `(${t}.source = 'stripe' AND CASE WHEN json_valid(${t}.raw_json) THEN json_extract(${t}.raw_json, '$.part') = 'gross' AND COALESCE(json_extract(${t}.raw_json, '$.amount_tax'), 0) > 0 ELSE 0 END)`;

/** The page in Stripe's dashboard for the object behind a 交易: a payment, a payout or a dispute; null for others. */
export function stripeDashboardUrl(f: Pick<StripeFacts, "source" | "livemode">): string | null {
  if (!f.source) return null;
  const base = `https://dashboard.stripe.com/${f.livemode ? "" : "test/"}`;
  const id = encodeURIComponent(f.source);
  if (/^(ch|py|pi)_/.test(f.source)) return `${base}payments/${id}`;
  if (/^po_/.test(f.source)) return `${base}payouts/${id}`;
  if (/^(dp|du)_/.test(f.source)) return `${base}disputes/${id}`;
  return null;
}
