// Mercury as the ledger reads it: the accounts, the next page of an account's 交易, one 交易 by id.
// Everything Mercury-specific about reading it stays in this file: the API paths and query strings, the three ways its
// listings page, what its status values and empty timestamps mean, and the signs of its amounts. The sync
// (src/sync/mercury.ts) decides what the ledger does with what it reads.
//
// Two adapters satisfy MercurySource: httpMercury (Mercury's API, in production) and memoryMercury (Mercury's records
// held in memory, for tests). Both turn Mercury's records into the ledger's terms with the same code, so a test meets
// the checks production makes.
//
// The API is described at https://docs.mercury.com/reference (fields and status values checked 2026-11). Three signs
// it leaves open, to confirm with real data. Each is assumed once, under "Signs" below, and nowhere else:
// - A credit card 交易 in /transactions: assumed signed like a bank account's (a purchase is negative). A positive
//   purchase stops the sync instead of writing a wrong amount; the sync program then needs adjusting.
// - /credit's currentBalance: assumed negative when money is owed (like the statements API). If wrong, the card's
//   balance check shows a mismatch.
// - A Treasury 交易's amount: assumed positive when the balance grows. Each Treasury 交易 carries the balance after it,
//   so every page is checked; a mismatch is reported to the sync, which raises a 警示.
import type { Env } from "../env";
import { listOf, msg } from "../i18n";
import type { SourceTxn } from "../ledger/write";
import { Failure } from "../lib/errors";
import { addDays, bizDate, fmtMoney, noTrailingSlash, normalizeDay, toCents } from "../lib/util";

export const MERCURY_API = "https://api.mercury.com/api/v1";
/** 交易 per page, in every listing */
const PAGE = 100;

// ---- Mercury's records, as its API returns them ----

/** GET /accounts: one account */
export interface MercuryAccount {
  id: string;
  name: string;
  nickname?: string | null;
  status: string;
  type: string;
  kind: string;
  createdAt: string;
  currentBalance: number;
  availableBalance: number;
}

/** GET /credit and GET /treasury: one account */
export interface MercurySubAccount {
  id: string;
  status: string;
  createdAt: string;
  currentBalance: number;
  availableBalance: number;
}

/** A bank account's or the card's 交易 */
export interface MercuryTxn {
  id: string;
  accountId?: string;
  amount: number;
  status: "pending" | "sent" | "cancelled" | "failed" | "reversed" | "blocked";
  kind: string;
  createdAt: string;
  postedAt?: string | null;
  counterpartyName?: string | null;
  bankDescription?: string | null;
  note?: string | null;
  externalMemo?: string | null;
  cardId?: string | null;
}

/** A Treasury 交易 */
export interface TreasuryTxn {
  id: string;
  type: string;
  accountId: string;
  description: string;
  amount: number;
  /** The balance after this 交易 */
  balance: number;
  canonicalDay: string;
  additionalDetails?: string | null;
  security?: string | null;
}

// ---- The interface ----

/** A Mercury account the ledger keeps: a bank account, the credit card or Treasury, each listed once. */
export interface SourceAccount {
  /** Mercury's id */
  id: string;
  type: "deposit" | "credit" | "treasury";
  /** What Mercury calls a bank account (its nickname first); null for the card and Treasury, which it does not name */
  name: string | null;
  /** When the account was opened (an ISO time) */
  createdAt: string;
  /** The balance Mercury reports now, signed as the ledger signs it: what is owed on the card is negative */
  balanceCents: number;
  /** Closed: Mercury still lists it, and may still have its 交易 */
  closed: boolean;
}

export interface AccountList {
  accounts: SourceAccount[];
  /**
   * The kinds Mercury gave no list of: it answered 404 for the card or Treasury (which its documentation does not mention),
   * or listed no bank account at all. There is none, or something is wrong: whoever knows of one can tell.
   */
  notListed: SourceAccount["type"][];
}

/**
 * A 交易 in the ledger's terms (see SourceTxn), and Mercury's id of its account, which the ledger maps on its own. What
 * else Mercury sent (its kind of 交易, which 固定對應 reads) is in the 交易's raw_json.
 */
export interface MercuryEntry {
  /** Mercury's id of the account; a 交易 fetched by id may not say */
  accountId: string | null;
  /** The 交易 as the ledger records it, but for the account, which the ledger chooses */
  txn: Omit<SourceTxn, "account_id">;
}

/**
 * Where an account's listing goes on. The caller keeps it between runs (as JSON) and gives it back as it is; only the
 * source reads it. Its fields are those an import cut short has been saved with, so one resumes across an upgrade.
 */
export interface Position {
  /** The first day of a bank account's or the card's listing */
  start: string;
  /** A bank account's listing: how many 交易 have been read */
  offset: number;
  /** The card's listing: the id of the last 交易 read */
  after?: string;
  /** Treasury's listing: Mercury's cursor */
  tcursor?: number;
}

/** The first page of an account's listing: a bank account's and the card's from `since` on; Treasury's newest. */
export const startAt = (since: string): Position => ({ start: since, offset: 0 });

export interface Page {
  entries: MercuryEntry[];
  /** Where the next page starts; null when this one was the last */
  next: Position | null;
  /**
   * Treasury's pages only: each 交易 whose amount was checked against the balances around it (the third sign
   * assumption), by its external_id, with Mercury's record when the amount did not add up (null when it did). The
   * oldest 交易 on a page has no earlier balance there, so it is not checked.
   */
  amountCheck?: { external_id: string; mismatch: TreasuryTxn | null }[];
}

export interface MercurySource {
  /** The accounts the ledger keeps, bank accounts first, closed ones too. Other people's (recipients) are left out. */
  accounts(): Promise<AccountList>;
  /**
   * One page of an account's 交易, at `at`: `startAt(day)` for the first page, then each page's `next`. A bank account
   * and the card list 交易 created on or after that day, oldest first. Treasury cannot be filtered by day: it lists the
   * newest first, and the caller decides when it has read far enough back. An account Mercury does not know (404) is a
   * failure, unless it is closed: then it has no more to give.
   */
  page(account: SourceAccount, at: Position): Promise<Page>;
  /** One bank or card 交易 as it is now; null when Mercury has no such 交易 (it answers 404). */
  txn(id: string): Promise<MercuryEntry | null>;
}

// ---- Signs: the three assumptions of the file header are made here ----

/**
 * A credit card purchase is negative, as a bank account's spending is. A positive one stops the sync (throws). The
 * error names the purchase by payee, amount and day, not Mercury's id: it reaches a 警示, which the AI 指令 reads.
 */
function checkCardSign(m: MercuryTxn) {
  if (m.kind === "creditCardTransaction" && m.amount > 0 && STATUS[m.status] !== "void") {
    const txn = listOf([m.counterpartyName, fmtMoney(toCents(m.amount)), normalizeDay(m.createdAt) ?? m.createdAt].filter((x) => !!x).map(String));
    throw new Failure(msg("一筆信用卡消費（{txn}）是正數，和預期的正負號相反。為了不寫入錯誤的金額，信用卡同步已停止，需要調整同步程式。", { txn }));
  }
}

/** What is owed on the card is a negative currentBalance in /credit, as the ledger signs it: taken as it comes. */
const cardBalanceCents = (a: MercurySubAccount) => toCents(a.currentBalance);

/**
 * A Treasury amount is positive when the balance grows. A page lists the newest first, so the difference between the
 * balances of two neighbouring 交易 is the newer one's amount. Returns the 交易 for which it is not.
 */
function treasuryMismatches(page: TreasuryTxn[]): TreasuryTxn[] {
  const bad: TreasuryTxn[] = [];
  for (let i = 0; i + 1 < page.length; i++) {
    if (toCents(page[i].balance) - toCents(page[i + 1].balance) !== toCents(page[i].amount)) bad.push(page[i]);
  }
  return bad;
}

// ---- Mercury's records in the ledger's terms (both adapters) ----

const STATUS: Record<MercuryTxn["status"], SourceTxn["status"]> = {
  pending: "pending",
  sent: "posted",
  cancelled: "void",
  failed: "void",
  reversed: "void",
  blocked: "void",
};

/** Mercury gives a "zero time" such as 0001-01-01T00:00:00Z where a time has no value: taken as none. */
const realTs = (ts: string | null | undefined) => (ts && Date.parse(ts) >= Date.UTC(2000, 0, 1) ? ts : null);

function bankEntry(m: MercuryTxn, accountId: string | null): MercuryEntry {
  checkCardSign(m);
  const status = STATUS[m.status] ?? "pending";
  const ts = (status === "posted" ? realTs(m.postedAt) : null) ?? m.createdAt;
  return {
    accountId,
    txn: {
      source: "mercury",
      external_id: m.id,
      status,
      // A time that does not parse is kept as it came: the ledger refuses it and raises a 警示 (bizDate would throw,
      // failing the whole sync)
      date: Number.isNaN(Date.parse(ts)) ? String(ts) : bizDate(ts),
      source_ts: ts,
      amount_cents: toCents(m.amount),
      payee_raw: m.counterpartyName ?? null,
      description: [m.bankDescription, m.externalMemo, m.note].filter(Boolean).join(" | ") || null,
      raw_json: JSON.stringify(m),
    },
  };
}

function treasuryEntry(m: TreasuryTxn, accountId: string): MercuryEntry {
  return {
    accountId,
    txn: {
      source: "mercury",
      external_id: `treasury:${m.id}`, // apart from bank and card ids, which could be the same
      status: "posted",
      date: normalizeDay(m.canonicalDay) ?? String(m.canonicalDay), // a day that does not parse is kept, and refused before writing
      source_ts: null,
      amount_cents: toCents(m.amount),
      payee_raw: "Mercury Treasury",
      description: [m.description, m.security, m.additionalDetails].filter(Boolean).join(" | ") || null,
      raw_json: JSON.stringify(m),
    },
  };
}

const bankPage = (txns: MercuryTxn[], account: SourceAccount, next: Position | null): Page => ({
  entries: txns.map((m) => bankEntry(m, account.id)),
  next,
});

function treasuryPage(txns: TreasuryTxn[], account: SourceAccount, next: Position | null): Page {
  const entries = txns.map((m) => treasuryEntry(m, account.id));
  const bad = new Set(treasuryMismatches(txns));
  const amountCheck = txns.slice(0, -1).map((m, i) => ({ external_id: entries[i].txn.external_id, mismatch: bad.has(m) ? m : null }));
  return { entries, next, amountCheck };
}

/** `credit` and `treasury` are undefined when Mercury answered 404 for them. */
function accountList(listed: MercuryAccount[], credit: MercurySubAccount[] | undefined, treasury: MercurySubAccount[] | undefined): AccountList {
  const [cards, funds] = [credit ?? [], treasury ?? []];
  // The card and Treasury have listings of their own. When /accounts lists them too, theirs is used, so nothing is
  // imported twice.
  const own = new Set([...cards, ...funds].map((a) => a.id));
  const banks = listed.filter((a) => a.type === "mercury" && !own.has(a.id));
  const closed = (a: { status: string }) => a.status === "deleted";
  return {
    accounts: [
      ...banks.map((a): SourceAccount => ({ id: a.id, type: "deposit", name: a.nickname || a.name, createdAt: a.createdAt, balanceCents: toCents(a.currentBalance), closed: closed(a) })),
      ...cards.map((a): SourceAccount => ({ id: a.id, type: "credit", name: null, createdAt: a.createdAt, balanceCents: cardBalanceCents(a), closed: closed(a) })),
      ...funds.map((a): SourceAccount => ({ id: a.id, type: "treasury", name: null, createdAt: a.createdAt, balanceCents: toCents(a.currentBalance), closed: closed(a) })),
    ],
    notListed: [...(banks.length ? [] : ["deposit" as const]), ...(credit ? [] : ["credit" as const]), ...(treasury ? [] : ["treasury" as const])],
  };
}

// ---- The HTTP adapter ----

/** The 交易 come from the Mercury sandbox: made up, down to their GL codes. */
export const usesSandbox = (env: Pick<Env, "MERCURY_API_BASE">): boolean => /sandbox/i.test(env.MERCURY_API_BASE ?? "");

/** Mercury's API with the token in MERCURY_API_TOKEN, at MERCURY_API_BASE when set (staging: the sandbox). */
export function httpMercury(env: Pick<Env, "MERCURY_API_TOKEN" | "MERCURY_API_BASE">, f: typeof fetch = fetch): MercurySource {
  /**
   * GET a path; null when Mercury answers 404, or another of `none`. A failure gives only the status: the path holds
   * Mercury's ids, and the sync says what was being read, in the ledger's names.
   */
  async function get<T>(path: string, query: Record<string, string | number | undefined> = {}, none = [404]): Promise<T | null> {
    if (!env.MERCURY_API_TOKEN) throw new Failure(msg("沒有設定 {name}", { name: "MERCURY_API_TOKEN" }));
    const base = noTrailingSlash(env.MERCURY_API_BASE?.trim() || MERCURY_API);
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) q.set(k, String(v));
    const qs = q.toString();
    const res = await f(`${base}${path}${qs ? `?${qs}` : ""}`, { headers: { Authorization: `Bearer ${env.MERCURY_API_TOKEN}`, Accept: "application/json" } });
    if (none.includes(res.status)) return null;
    if (!res.ok) throw new Failure(msg("{name} API 回應 {status}", { name: "Mercury", status: res.status }));
    return (await res.json()) as T;
  }
  const notFound = () => new Failure(msg("{name} API 回應 {status}", { name: "Mercury", status: 404 }));
  /**
   * A page of the account's listing; null once a closed account has none any more. Mercury's documentation does not say how
   * it refuses one: taken for a failure, it would keep every month from closing for good.
   */
  async function listing<T>(account: SourceAccount, path: string, query: Parameters<typeof get>[1]): Promise<T | null> {
    const body = await get<T>(path, query, account.closed ? [400, 403, 404, 410] : undefined);
    if (!body && !account.closed) throw notFound();
    return body;
  }

  return {
    async accounts() {
      const listed = await get<{ accounts: MercuryAccount[] }>("/accounts");
      if (!listed) throw notFound();
      const credit = await get<{ accounts: MercurySubAccount[] }>("/credit");
      const treasury = await get<{ accounts: MercurySubAccount[] }>("/treasury");
      return accountList(listed.accounts, credit?.accounts, treasury?.accounts);
    },

    async page(account, at) {
      if (account.type === "treasury") {
        // Newest first, with no filter by day; paged by an integer cursor
        const body = await listing<{ cursor?: number | null; transactions: TreasuryTxn[] }>(account, `/treasury/${account.id}/transactions`, { limit: PAGE, order: "desc", cursor: at.tcursor });
        const txns = body?.transactions ?? [];
        return treasuryPage(txns, account, txns.length && body?.cursor != null ? { ...at, tcursor: body.cursor } : null);
      }
      // Filtered by the day a 交易 was created. Up to two days ahead, so no time zone cuts off today's.
      const q = { limit: PAGE, order: "asc", start: at.start, end: addDays(bizDate(), 2) };
      const body =
        account.type === "credit"
          ? // The card has no listing of its own: all 交易, filtered by account, paged by the id of the last one read
            await listing<{ transactions: MercuryTxn[] }>(account, "/transactions", { ...q, accountId: account.id, start_after: at.after })
          : await listing<{ transactions: MercuryTxn[] }>(account, `/account/${account.id}/transactions`, { ...q, offset: at.offset });
      const txns = body?.transactions ?? [];
      const last = txns.at(-1);
      return bankPage(txns, account, txns.length < PAGE || !last ? null : { ...at, offset: at.offset + txns.length, after: last.id });
    },

    async txn(id) {
      const m = await get<MercuryTxn>(`/transaction/${encodeURIComponent(id)}`);
      return m && bankEntry(m, m.accountId ?? null);
    },
  };
}

// ---- The in-memory adapter (tests) ----

/** Mercury's records, as its API returns them. */
export interface MercuryRecords {
  /** GET /accounts */
  accounts?: MercuryAccount[];
  /** GET /credit; left out, it answers 404 */
  credit?: MercurySubAccount[];
  /** GET /treasury; left out, it answers 404 */
  treasury?: MercurySubAccount[];
  /** Bank accounts' and the card's 交易, each with its accountId, oldest first */
  txns?: MercuryTxn[];
  /** Treasury 交易, newest first */
  treasuryTxns?: TreasuryTxn[];
}

/** What a caller asked an in-memory Mercury for: a page of an account (from which day), or one 交易. */
export type MercuryRead = { page: string; since: string } | { txn: string };

/**
 * Mercury held in memory, for tests: it lists, pages and answers like the API (a bank account's and the card's listings
 * filtered by the day a 交易 was created), with every page as long as the API's. `reads` records what was asked.
 */
export function memoryMercury(records: MercuryRecords = {}): MercurySource & { reads: MercuryRead[] } {
  const reads: MercuryRead[] = [];
  return {
    reads,
    accounts: async () => accountList(records.accounts ?? [], records.credit, records.treasury),
    async page(account, at) {
      reads.push({ page: account.id, since: at.start });
      if (account.type === "treasury") {
        const all = (records.treasuryTxns ?? []).filter((t) => t.accountId === account.id);
        const from = at.tcursor ?? 0;
        const txns = all.slice(from, from + PAGE);
        return treasuryPage(txns, account, txns.length && from + PAGE < all.length ? { ...at, tcursor: from + PAGE } : null);
      }
      const all = (records.txns ?? []).filter((t) => t.accountId === account.id && t.createdAt.slice(0, 10) >= at.start);
      const txns = all.slice(at.offset, at.offset + PAGE);
      const last = txns.at(-1);
      return bankPage(txns, account, txns.length < PAGE || !last ? null : { ...at, offset: at.offset + txns.length, after: last.id });
    },
    async txn(id) {
      reads.push({ txn: id });
      const m = (records.txns ?? []).find((t) => t.id === id);
      return m ? bankEntry(m, m.accountId ?? null) : null;
    },
  };
}
