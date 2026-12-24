// Reading the 帳戶 (money_accounts): which there are, how a 帳上餘額 is computed, what each type is called, and which take a
// 手動交易. A bank account, a credit card and Treasury are all kind 'bank' (synced from Mercury and reconciled), told apart
// by subtype; 股東代墊 is kind 'owner'. A Stripe account is kind 'bank' too, subtype 'stripe' (ADR 0011).
// The names the ledger gives (股東代墊, Mercury 信用卡) read in the language of now, a bank's own name as it is.
import { said, say } from "../i18n";

export interface Account {
  id: string;
  name: string;
  kind: "bank" | "owner";
  /** deposit / credit / treasury / stripe */
  subtype: string;
  source: "mercury" | "manual" | "stripe";
  opening_date: string;
  last_synced_at: string | null;
  /** 銀行回報的餘額和回報的時間；手動帳戶沒有 */
  source_balance_cents: number | null;
  source_balance_at: string | null;
  active: number;
  /** 帳上餘額 */
  book_cents: number;
  /** 交易筆數（不含作廢） */
  txn_count: number;
}

/**
 * SQL 運算式：帳上餘額 = 期初餘額 + 這個帳戶已入帳交易的加總。a 是 money_accounts 的別名。
 * asOf 為 true 時只算到某一天（含），那一天用一個 ? 綁定。
 */
export const bookBalanceSql = (asOf = false) =>
  `a.opening_balance_cents + COALESCE((SELECT SUM(amount_cents) FROM transactions WHERE account_id = a.id AND status = 'posted'${asOf ? " AND txn_date <= ?" : ""}), 0)`;

/**
 * SQL: the account's whole history has been read from its source, and no import of it is under way. `a` is the alias of
 * money_accounts. src/sync/import.ts keeps the two columns.
 */
export const importedSql = (a = "a") => `(${a}.last_synced_at IS NOT NULL AND ${a}.sync_position IS NULL)`;
/**
 * SQL: every 交易 behind the balance the source last reported has been read, so the 帳上餘額 can be compared with it. It
 * is not while an import is under way, nor when the balance was read but the listing after it failed.
 */
export const readToBalanceSql = (a = "a") => `(${importedSql(a)} AND ${a}.last_synced_at >= ${a}.source_balance_at)`;

const COLS = "a.id, a.name, a.kind, a.subtype, a.source, a.opening_date, a.last_synced_at, a.source_balance_cents, a.source_balance_at, a.active";
const COUNT_SQL = "(SELECT COUNT(*) FROM transactions WHERE account_id = a.id AND status != 'void')";

/** 全部帳戶（含停用的，排在後面）。asOf 有給的話，帳上餘額只算到那一天。 */
export async function listAccounts(db: D1Database, opts: { asOf?: string } = {}): Promise<Account[]> {
  const stmt = db.prepare(`SELECT ${COLS}, ${bookBalanceSql(!!opts.asOf)} AS book_cents, ${COUNT_SQL} AS txn_count FROM money_accounts a ORDER BY a.active DESC, a.kind, a.name`);
  return (await (opts.asOf ? stmt.bind(opts.asOf) : stmt).all<Account>()).results.map(inWords);
}
const inWords = (a: Account): Account => ({ ...a, name: said(a.name) });

export async function getAccount(db: D1Database, id: string): Promise<Account | null> {
  const a = await db.prepare(`SELECT ${COLS}, ${bookBalanceSql()} AS book_cents, ${COUNT_SQL} AS txn_count FROM money_accounts a WHERE a.id = ?`).bind(id).first<Account>();
  return a && inWords(a);
}

type Typed = Pick<Account, "kind" | "subtype">;

/** 可以手動新增交易的帳戶：啟用中的手動帳戶（股東代墊）。銀行帳戶的交易一律來自同步，手動加會讓餘額核對不上。 */
export const acceptsManualTxns = (a: Pick<Account, "source" | "active">) => a.source === "manual" && !!a.active;

/** What an account's type is called in short, for a table. */
export function accountTypeName(a: Typed): string {
  if (a.kind === "owner") return say("股東代墊");
  return a.subtype === "credit" ? say("信用卡") : a.subtype === "treasury" ? "Treasury" : a.subtype === "stripe" ? "Stripe" : say("銀行");
}

/** An account's type in full: on 交易明細, and the account_type an AI is given. */
export function accountTypeLabel(a: Typed): string {
  if (a.kind === "owner") return say("股東代墊（負責人用個人的錢替公司付款）");
  if (a.subtype === "credit") return say("公司信用卡");
  if (a.subtype === "treasury") return say("Mercury Treasury（貨幣市場基金帳戶）");
  if (a.subtype === "stripe") return say("Stripe 帳戶（客戶的刷卡付款先進到這裡，Stripe 扣掉手續費後撥款到 Mercury）");
  return say("公司銀行存款帳戶");
}
