import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { loadContext } from "../src/classify/engine";
import { msg, said, say, type Message } from "../src/i18n";
import { runSync } from "../src/jobs";
import { PartialFailure, runJob } from "../src/job-runs";
import { closeBoard } from "../src/ledger/periods";
import { bookBalances } from "../src/ledger/reconcile";
import { sourceTxnsByExternalId } from "../src/ledger/write";
import { resolveAlertById } from "../src/alerts";
import { unlockPeriod } from "../src/ledger/periods";
import { addDays, bizDate } from "../src/lib/util";
import { runSyncRound, syncProgress, type SyncRequest } from "../src/sync-workflow";
import { ingestMercuryTxnById, syncMercury } from "../src/sync/mercury";
import { memoryMercury, type MercuryAccount, type MercuryRecords, type MercurySource, type MercuryTxn, type TreasuryTxn } from "../src/sync/mercury-source";
import { MAX_WRITES_PER_RUN, syncRound } from "../src/sync/round";
import { recordStripeBalanceTxn, syncStripe } from "../src/sync/stripe";
import { memoryStripes, type StripeBalanceTxnRecord, type StripeConnect, type StripeRecords } from "../src/sync/stripe-source";
import { envWith } from "./env";
import { count, db, fakeAi, freshDb, html, lock, one, syncRequest } from "./helpers";

// Importing the sources' 交易 (src/sync/import.ts), through each source's sync: an import cut short, an account that
// cannot be read, the writes one round may make, and which accounts 餘額核對 can compare.
beforeEach(async () => {
  await freshDb();
  await db().prepare("DELETE FROM money_accounts WHERE source = 'mercury'").run();
});

const noAi = fakeAi({ classifier: async () => ({ model: "m", results: [] }) });
const balances = async () => Object.fromEntries((await bookBalances(db())).map((b) => [b.account_id, b.result]));
const mismatches = () => count("alerts WHERE kind = 'balance_mismatch' AND resolved_at IS NULL");
const account = (id: string) => one<{ position: string | null; read: string | null }>("SELECT sync_position AS position, last_synced_at AS read FROM money_accounts WHERE id = ?", id);

// ---- Mercury: made-up accounts, one $1.00 交易 each unless said otherwise ----
const acct = (id: string, balance: number) => ({ id, name: `Example ${id}`, status: "active", type: "mercury", kind: "checking", createdAt: "2025-06-01T12:00:00Z", currentBalance: balance, availableBalance: balance });
const mtx = (id: string, over: Partial<MercuryTxn> = {}): MercuryTxn => ({ id, accountId: "A1", amount: -1, status: "sent", kind: "debitCardTransaction", createdAt: "2026-03-10T18:00:00Z", postedAt: "2026-03-11T18:00:00Z", counterpartyName: "Example Hosting", bankDescription: "EXAMPLE HOSTING", ...over });
const many = (prefix: string, n: number, accountId = "A1") => Array.from({ length: n }, (_, i) => mtx(`${prefix}${String(i).padStart(3, "0")}`, { accountId }));
/** Made and posted n days from today: what a daily sync reads again, unlike the 交易 above */
const on = (n: number) => ({ createdAt: `${addDays(bizDate(), n)}T18:00:00Z`, postedAt: `${addDays(bizDate(), n)}T19:00:00Z` });
/** Treasury with n records of $1.00, newest first, and its balance after each */
const interest = (n: number): TreasuryTxn[] => Array.from({ length: n }, (_, i) => ({ id: `i${n - i}`, type: "interestPosted", accountId: "T1", description: "interest", amount: 1, balance: n - i, canonicalDay: "2026-03-01" }));
const treasury = (treasuryTxns: TreasuryTxn[]) =>
  memoryMercury({ treasury: [{ id: "T1", status: "active", createdAt: "2025-08-01T12:00:00Z", currentBalance: treasuryTxns[0].balance, availableBalance: 0 }], treasuryTxns });
/** The same Mercury, with one account's listing failing */
const failing = (m: MercurySource, id: string): MercurySource => ({ ...m, page: async (a, at) => { if (a.id === id) throw new Error("Mercury API 回應 500"); return m.page(a, at); } });

// ---- Stripe: made-up accounts with test-mode keys, one −$0.10 fee each ----
const T = (iso: string) => Date.parse(iso) / 1000;
const bt = (id: string): StripeBalanceTxnRecord => ({
  id, object: "balance_transaction", amount: -10, fee: 0, net: -10, currency: "usd", created: T("2026-03-10T18:00:00Z"), available_on: T("2026-03-12T00:00:00Z"),
  reporting_category: "fee", type: "stripe_fee", source: null, status: "available", description: "fee",
});
/** n balance transactions, newest first */
const fees = (n: number, prefix = "txn_test_") => Array.from({ length: n }, (_, i) => bt(`${prefix}${String(n - i).padStart(3, "0")}`));
const stripeAccount = (id: string, balanceTransactions: StripeBalanceTxnRecord[]): StripeRecords => ({
  account: { id, created: T("2025-03-01T18:00:00Z") },
  balance: { available: [{ amount: balanceTransactions.reduce((n, b) => n + b.net, 0), currency: "usd" }], pending: [] },
  balanceTransactions,
});
const CONFIG = JSON.stringify([{ name: "Example A", key: "rk_test_a" }]);
const TWO = JSON.stringify([{ name: "Example A", key: "rk_test_a" }, { name: "Example B", key: "rk_test_refused" }]);

describe("餘額核對 compares an account once its 交易 are read up to the balance the source reported", () => {
  it("a listing that fails halfway through an import raises no false 警示, and the import goes on when it answers again", async () => {
    const m = memoryMercury({ accounts: [acct("A1", -250)], txns: many("h", 250) });
    await runSync(env, { mercury: m, ai: noAi });
    expect(await balances()).toEqual({ mercury_A1: "unread" });
    const r = await runSync(env, { mercury: failing(m, "A1"), ai: noAi });
    expect(r.round).toMatchObject({ accounts: 1, pending_accounts: 1, more: true });
    expect(say(r.round.error!)).toBe("Mercury 同步失敗：讀 Example A1 的交易時，Mercury API 回應 500");
    expect(await mismatches()).toBe(0);
    expect(await count("daily_balances")).toBe(0);
    await runSync(env, { mercury: m, ai: noAi });
    const last = await runSync(env, { mercury: m, ai: noAi });
    expect(last.round).toMatchObject({ more: false, pending_accounts: 0, error: null });
    expect(await count("transactions")).toBe(250);
    expect(await balances()).toEqual({ mercury_A1: "matched" });
  });

  it("a daily listing that fails, after the new balance was read, raises none either; a real difference still does", async () => {
    const records: MercuryRecords = { accounts: [acct("A1", -2)], txns: many("d", 2) };
    await runSync(env, { mercury: memoryMercury(records), ai: noAi });
    expect(await balances()).toEqual({ mercury_A1: "matched" });
    const later = memoryMercury({ accounts: [acct("A1", -3)], txns: many("d", 3) });
    await runSync(env, { mercury: failing(later, "A1"), ai: noAi });
    expect(await balances()).toEqual({ mercury_A1: "unread" });
    expect(await mismatches()).toBe(0);
    // Read to the end, and the bank still says something else
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", -5)], txns: many("d", 3) }), ai: noAi });
    expect(await balances()).toEqual({ mercury_A1: "mismatched" });
    expect(await mismatches()).toBe(1);
  });

  it("an account still importing keeps the others from nothing: they are compared", async () => {
    const m = memoryMercury({ accounts: [acct("A1", -1), acct("A2", -150)], txns: [mtx("one"), ...many("y", 150, "A2")] });
    await runSync(env, { mercury: m, ai: noAi });
    expect(await balances()).toEqual({ mercury_A1: "matched", mercury_A2: "unread" });
    expect(await count("daily_balances WHERE account_id = 'mercury_A1'")).toBe(1);
    expect(await count("daily_balances WHERE account_id = 'mercury_A2'")).toBe(0);
  });

  it("no month closes on an account not read to the end, even when what was read adds up to its balance; 對帳 and 關帳 say why", async () => {
    // Everything was paid out: the newest page alone comes to the balance, 0, and older months are still missing
    const pair = (n: number) => [{ ...bt(`txn_test_p${n}b`), amount: 10, net: 10 }, bt(`txn_test_p${n}a`)];
    const s = memoryStripes({ rk_test_a: stripeAccount("acct_test1", [...pair(3), ...pair(2), ...pair(1)]) });
    await syncStripe(db(), CONFIG, s, { today: "2026-04-02", budget: 2, pageSize: 2 });
    expect(await one("SELECT SUM(amount_cents) AS book FROM transactions")).toEqual({ book: 0 });
    expect(await balances()).toEqual({ stripe_acct_test1: "unread" });
    const board = await closeBoard(db(), "2026-04-02");
    expect(board.closable).toEqual([]);
    expect(board.accounts).toEqual(["Example A 的交易還沒讀完，餘額還不能核對"]);
    expect(await html("/reconciliation")).toContain("交易還沒讀完");
  });
});

describe("the source's balances were not read this round", () => {
  it("a 交易 the webhook recorded since raises no false 餘額不一致; nothing is stored for the day either", async () => {
    const m = memoryMercury({ accounts: [acct("A1", -1)], txns: [mtx("one")] });
    await runSync(env, { mercury: m, ai: noAi });
    await db().prepare("DELETE FROM daily_balances").run();
    await ingestMercuryTxnById(db(), memoryMercury({ accounts: [acct("A1", -2)], txns: [mtx("one"), mtx("two")] }), "two");
    const down: MercurySource = { ...m, accounts: async () => { throw new Error("Mercury API 回應 500"); } };
    await runSync(env, { mercury: down, ai: noAi });
    expect(await mismatches()).toBe(0);
    expect(await count("daily_balances")).toBe(0);
    // What a round that did read them says stays until another does
    await runSync(env, { mercury: m, ai: noAi });
    expect(await mismatches()).toBe(1);
    await runSync(env, { mercury: down, ai: noAi });
    expect(await mismatches()).toBe(1);
  });
});

const gone = async () => (await db().prepare("SELECT ref, message FROM alerts WHERE kind = 'account_gone' AND resolved_at IS NULL ORDER BY ref").all<{ ref: string; message: string }>()).results.map((a) => ({ ...a, message: said(a.message) }));
const active = async () => Object.fromEntries((await db().prepare("SELECT id, active FROM money_accounts WHERE kind = 'bank' ORDER BY id").all<{ id: string; active: number }>()).results.map((a) => [a.id, a.active]));

describe("an account its source no longer lists", () => {
  it("is 停用, with a 警示 that says what it was left at; 餘額核對 and 關帳 no longer wait for it; listed again, it is back", async () => {
    const txns = [mtx("one"), mtx("two", { accountId: "A2" })];
    const both = memoryMercury({ accounts: [acct("A1", -1), acct("A2", -3)], txns });
    await runSync(env, { mercury: both, ai: noAi });
    expect(await mismatches()).toBe(1);
    const closed = memoryMercury({ accounts: [acct("A1", -1)], txns });
    await runSync(env, { mercury: closed, ai: noAi });
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
    expect(await gone()).toEqual([{ ref: "mercury_A2", message: "Mercury 已經沒有帳戶「Example A2」：系統把它停用，不再同步和核對餘額，也不會再擋關帳。帳上餘額停在 -$1.00，最後回報的餘額是 -$3.00。" }]);
    expect(await balances()).toEqual({ mercury_A1: "matched" });
    expect(await mismatches()).toBe(0);
    // Said once: a later sync, or the owner's 已處理, does not bring it back
    await db().prepare("UPDATE alerts SET resolved_at = 'x' WHERE kind = 'account_gone'").run();
    await runSync(env, { mercury: closed, ai: noAi });
    expect(await gone()).toEqual([]);
    await runSync(env, { mercury: both, ai: noAi });
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 1 });
  });

  it("one that disappears while its import is under way does not keep every month from closing", async () => {
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", -1), acct("A2", -150)], txns: [mtx("one"), ...many("y", 150, "A2")] }), ai: noAi });
    expect((await closeBoard(db(), "2026-04-02")).accounts).toEqual(["Example A2 的交易還沒讀完，餘額還不能核對"]);
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", -1)], txns: [mtx("one")] }), ai: noAi });
    expect((await closeBoard(db(), "2026-04-02")).accounts).toEqual([]);
    expect((await gone())[0].message).toContain("它的交易沒有全部讀進來");
  });

  it("a list that failed, or came back empty, says nothing about the accounts", async () => {
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", 0)] }), ai: noAi });
    await runSync(env, { mercury: memoryMercury(), ai: noAi });
    expect(await active()).toEqual({ mercury_A1: 1 });
  });

  it("Stripe: only once every configured account could be opened; with STRIPE_ACCOUNTS removed, all of them, and its failed sync is no longer reported", async () => {
    const connect = memoryStripes({ rk_test_a: stripeAccount("acct_test1", fees(1)), rk_test_b: stripeAccount("acct_test2", fees(2, "txn_b_")) });
    const config = (...names: string[]) => envWith({ STRIPE_ACCOUNTS: JSON.stringify(names.map((n) => ({ name: `Example ${n.toUpperCase()}`, key: `rk_test_${n}` }))) });
    const run = (e: ReturnType<typeof envWith>) => runSync(e, { stripe: connect, mercury: memoryMercury(), ai: noAi });
    await run(config("a", "b"));
    await run(config("a", "refused"));
    expect(await active()).toEqual({ stripe_acct_test1: 1, stripe_acct_test2: 1 });
    await run(config("a"));
    expect(await active()).toEqual({ stripe_acct_test1: 1, stripe_acct_test2: 0 });
    expect((await gone())[0].message).toContain("Stripe 已經沒有帳戶「Example B」");
    await run(config("refused"));
    const failed = () => count("alerts WHERE kind = 'job_failed' AND ref = 'stripe_sync' AND resolved_at IS NULL");
    expect(await failed()).toBe(1);
    await run(env);
    expect([await failed(), await active()]).toEqual([0, { stripe_acct_test1: 0, stripe_acct_test2: 0 }]);
  });

  it("Stripe: neither two keys for one account nor an empty list keeps one that was taken out in use, or what was said of its balance", async () => {
    const same = stripeAccount("acct_test1", fees(1));
    const euros = stripeAccount("acct_test2", fees(2, "txn_b_"));
    euros.balance.available.push({ amount: 500, currency: "eur" });
    const connect = memoryStripes({ rk_test_a: same, rk_test_again: same, rk_test_b: euros });
    const run = (...keys: string[]) =>
      runSync(envWith({ STRIPE_ACCOUNTS: JSON.stringify(keys.map((key) => ({ name: `Example ${key}`, key }))) }), { stripe: connect, mercury: memoryMercury(), ai: noAi });
    const currency = () => count("alerts WHERE kind = 'stripe_currency' AND resolved_at IS NULL");
    await run("rk_test_a", "rk_test_b");
    expect(await currency()).toBe(1);
    await run("rk_test_a", "rk_test_again");
    expect([await active(), await currency()]).toEqual([{ stripe_acct_test1: 1, stripe_acct_test2: 0 }, 0]);
    await run();
    expect(await active()).toEqual({ stripe_acct_test1: 0, stripe_acct_test2: 0 });
  });

  it("a run that ends while it turns one off leaves that to the next: no account is 停用 without its 警示", async () => {
    const both = memoryMercury({ accounts: [acct("A1", 0), acct("A2", 0)] });
    await runSync(env, { mercury: both, ai: noAi });
    const left = memoryMercury({ accounts: [acct("A1", 0)] });
    const ends = new Proxy(db(), {
      get(target, key) {
        const v: unknown = Reflect.get(target, key);
        if (key === "prepare") return (sql: string) => { if (sql.startsWith("INSERT INTO alerts")) throw new Error("the request ended"); return target.prepare(sql); };
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await runSync(envWith({ DB: ends }), { mercury: left, ai: noAi }).catch(() => null);
    expect([await active(), await gone()]).toEqual([{ mercury_A1: 1, mercury_A2: 1 }, []]);
    await runSync(env, { mercury: left, ai: noAi });
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
    expect(await gone()).toHaveLength(1);
  });
});

describe("an account closed at Mercury", () => {
  const closed = (id: string) => ({ ...acct(id, 0), status: "deleted" });
  // $500.00 in A2, then moved to A1 on the day A2 was closed
  const paidIn = mtx("in", { accountId: "A2", amount: 500, ...on(-3) });
  const movedOut = [paidIn, mtx("out", { accountId: "A2", amount: -500, kind: "internalTransfer", ...on(0) }), mtx("back", { amount: 500, kind: "internalTransfer", ...on(0) })];
  const before = () => memoryMercury({ accounts: [acct("A1", 0), acct("A2", 500)], txns: [paidIn] });
  const after = () => memoryMercury({ accounts: [acct("A1", 500), closed("A2")], txns: movedOut });

  it("is read once more before it is 停用: what was moved out of it last is in the books, paired", async () => {
    await runSync(env, { mercury: before(), ai: noAi });
    const m = after();
    await runSync(env, { mercury: m, ai: noAi });
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
    expect((await gone()).map((a) => a.message)).toEqual(["Mercury 已經沒有帳戶「Example A2」：系統把它停用，不再同步和核對餘額，也不會再擋關帳。帳上餘額停在 $0.00。"]);
    expect(await count("transactions WHERE linked_txn_id IS NOT NULL")).toBe(2);
    m.reads.length = 0;
    await runSync(env, { mercury: m, ai: noAi });
    expect(m.reads).toMatchObject([{ page: "A1" }]);
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
  });

  it("stays in use until that has been read", async () => {
    await runSync(env, { mercury: before(), ai: noAi });
    await runSync(env, { mercury: failing(after(), "A2"), ai: noAi });
    expect([await active(), await gone()]).toEqual([{ mercury_A1: 1, mercury_A2: 1 }, []]);
    await runSync(env, { mercury: after(), ai: noAi });
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
  });

  it("is read from its beginning then: a payment made long ago that came back the day it was closed is not left in the books", async () => {
    const old = { accountId: "A2", amount: -500, ...on(-40) };
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", 0), acct("A2", 0)], txns: [paidIn, mtx("old", old)] }), ai: noAi });
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", 500), closed("A2")], txns: [...movedOut, mtx("old", { ...old, status: "failed" })] }), ai: noAi });
    expect(await one("SELECT status FROM transactions WHERE external_id = 'old'")).toEqual({ status: "void" });
    expect((await gone())[0].message).toContain("帳上餘額停在 $0.00。");
  });

  it("also when it was being imported: from the beginning, not from where that stopped", async () => {
    const all = many("y", 150, "A2");
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", 0), acct("A2", -150)], txns: all }), ai: noAi });
    const now = all.map((t) => (t.id === "y000" ? { ...t, status: "failed" as const } : t));
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A1", 0), closed("A2")], txns: now }), ai: noAi });
    expect([await count("transactions WHERE status = 'posted'"), await active()]).toEqual([149, { mercury_A1: 1, mercury_A2: 0 }]);
  });

  // Still 處理中, or changed while their month was closed, when the account was closed (or no longer listed at all)
  for (const [how, listed] of [["closed", [acct("A1", 0), closed("A2")]], ["not listed any more", [acct("A1", 0)]]] as const) {
    it(`${how}: a 交易 the ledger still waits for is asked for until Mercury has an answer`, async () => {
      const [then, waiting] = [on(-1), { accountId: "A2", status: "pending", ...on(-1), postedAt: null } as const];
      const kept = mtx("kept", { accountId: "A2" });
      const at = (accounts: readonly MercuryAccount[], ...txns: MercuryTxn[]) => memoryMercury({ accounts: [...accounts], txns });
      const status = async () => Object.fromEntries((await db().prepare("SELECT external_id, status, amount_cents FROM transactions").all<{ external_id: string; status: string; amount_cents: number }>()).results.map((t) => [t.external_id, `${t.status} ${t.amount_cents}`]));
      await runSync(env, { mercury: at([acct("A1", 0), acct("A2", -1)], kept, mtx("p1", waiting), mtx("p2", waiting)), ai: noAi });
      await lock("2026-03");
      const changed = { ...kept, amount: -2 };
      expect(await ingestMercuryTxnById(db(), at([], changed), "kept")).toBe("blocked");
      await runSync(env, { mercury: at(listed, changed, mtx("p1", waiting), mtx("p2", waiting)), ai: noAi });
      expect([await active(), await status()]).toEqual([{ mercury_A1: 1, mercury_A2: 0 }, { kept: "posted -100", p1: "pending -100", p2: "pending -100" }]);
      await unlockPeriod(db(), "2026-03", "Example reason", bizDate());
      const answered = at(listed, changed, mtx("p1", { accountId: "A2", ...then }), mtx("p2", { ...waiting, status: "cancelled" }));
      expect((await runSync(env, { mercury: answered, ai: noAi })).round).toMatchObject({ error: null, updated: 3 });
      expect(await status()).toEqual({ kept: "posted -200", p1: "posted -100", p2: "void -100" });
      answered.reads.length = 0;
      await runSync(env, { mercury: answered, ai: noAi });
      expect(answered.reads).toMatchObject([{ page: "A1" }]);
    });
  }

  it("one the ledger waits for that cannot be read is a failure that names it, and stays so until it can", async () => {
    const waiting = { accountId: "A2", status: "pending", ...on(-1), postedAt: null } as const;
    const m = (a2: MercuryAccount) => memoryMercury({ accounts: [acct("A1", 0), a2], txns: [mtx("p1", waiting)] });
    await runSync(env, { mercury: m(acct("A2", 0)), ai: noAi });
    await runSync(env, { mercury: m(closed("A2")), ai: noAi });
    const r = await runSync(env, { mercury: { ...m(closed("A2")), txn: async () => { throw new Error("Mercury API 回應 500"); } }, ai: noAi });
    expect(say(r.round.error!)).toBe(`Mercury 同步失敗：讀 Example A2 的交易時，處理中的一筆（Example Hosting、-$1.00、${bizDate(waiting.createdAt)}）讀不到：Mercury API 回應 500`);
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
  });

  it("the only one there was does not keep every month from closing", async () => {
    await runSync(env, { mercury: memoryMercury({ accounts: [acct("A2", 500)], txns: [paidIn] }), ai: noAi });
    await runSync(env, { mercury: memoryMercury({ accounts: [closed("A2")], txns: movedOut }), ai: noAi });
    expect([await active(), await balances()]).toEqual([{ mercury_A2: 0 }, {}]);
  });

  it("one that was closed before the ledger had it is not made", async () => {
    await runSync(env, { mercury: after(), ai: noAi });
    expect(await active()).toEqual({ mercury_A1: 1 });
  });

  it("a closed card does not change what the one in its place is called", async () => {
    const card = (id: string, status: string) => ({ id, status, createdAt: "2025-07-01T12:00:00Z", currentBalance: 0, availableBalance: 0 });
    await runSync(env, { mercury: memoryMercury({ credit: [card("C1aaaa", "deleted"), card("C2bbbb", "active")] }), ai: noAi });
    expect(await one("SELECT group_concat(name) AS names FROM money_accounts WHERE source = 'mercury'")).toEqual({ names: "Mercury 信用卡" });
  });
});

describe("Mercury gave no list of a kind of account (404), or an empty one", () => {
  const card = { id: "C1", status: "active", createdAt: "2025-07-01T12:00:00Z", currentBalance: 0, availableBalance: 0 };
  const all = { accounts: [acct("A1", 0)], credit: [card], treasury: [{ ...card, id: "T1" }] };
  const reported = (days: number) => db().prepare("UPDATE money_accounts SET source_balance_at = ? WHERE source = 'mercury'").bind(new Date(Date.now() - days * 86_400_000).toISOString()).run();

  it("is a failure while the ledger has one in use, which is named and stays so; the others are read", async () => {
    await runSync(env, { mercury: memoryMercury(all), ai: noAi });
    const r = await runSync(env, { mercury: memoryMercury({ accounts: all.accounts, credit: all.credit }), ai: noAi });
    expect(r.sync).toMatchObject({ ok: false, stats: { accounts: 2 } });
    expect(say(r.sync.error as Message)).toBe("讀 Mercury Treasury 時，Mercury 沒有列出這種帳戶");
    const banks = await runSync(env, { mercury: memoryMercury({ accounts: [], credit: all.credit, treasury: all.treasury }), ai: noAi });
    expect(say(banks.sync.error as Message)).toBe("讀 Example A1 時，Mercury 沒有列出這種帳戶");
    expect([await active(), await gone()]).toEqual([{ mercury_A1: 1, mercury_C1: 1, mercury_T1: 1 }, []]);
  });

  it("for a week; after that it is gone", async () => {
    await runSync(env, { mercury: memoryMercury(all), ai: noAi });
    await reported(8);
    const r = await runSync(env, { mercury: memoryMercury({ accounts: all.accounts, credit: all.credit }), ai: noAi });
    expect(r.sync.ok).toBe(true);
    expect(await active()).toEqual({ mercury_A1: 1, mercury_C1: 1, mercury_T1: 0 });
    expect((await gone())[0].message).toContain("Mercury 已經沒有帳戶「Mercury Treasury」");
  });

  it("is nothing to the ledger when it has none", async () => {
    const r = await runSync(env, { mercury: memoryMercury({ accounts: all.accounts }), ai: noAi });
    expect(r.sync).toMatchObject({ ok: true, stats: { accounts: 1 } });
  });
});

describe("a run that ends after one that began later", () => {
  const txns = [mtx("a"), mtx("b", { accountId: "A2" })];
  /** Time passes: the clock of the Workers runtime stands still while a request only computes */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  /**
   * A run that asked for the list of accounts before `newer` ran from beginning to end, and read its pages after that.
   * `listLate`: the list itself came after `newer` too.
   */
  async function overtaken(newer: MercurySource, listLate = false) {
    const older = memoryMercury({ accounts: [acct("A1", -1), acct("A2", -1)], txns });
    let ran = false;
    const runNewer = async () => {
      if (ran) return;
      ran = true;
      await pause();
      await syncMercury(db(), newer);
      await pause();
    };
    await syncMercury(db(), {
      ...older,
      accounts: async () => { const list = await older.accounts(); if (listLate) await runNewer(); return list; },
      page: async (a, at) => { await runNewer(); return older.page(a, at); },
    });
  }

  it("does not put back a balance the source has corrected since, nor turn off an account opened since", async () => {
    await overtaken(memoryMercury({ accounts: [acct("A1", -1), acct("A2", -3), acct("A3", 0)], txns: [...txns, mtx("c", { accountId: "A2", amount: -2 })] }));
    expect(await balances()).toEqual({ mercury_A1: "matched", mercury_A2: "matched", mercury_A3: "matched" });
    expect(await gone()).toEqual([]);
  });

  it("nor when what it asked for before came after: an answer is as old as the question", async () => {
    await overtaken(memoryMercury({ accounts: [acct("A1", -1), acct("A2", -3), acct("A3", 0)], txns: [...txns, mtx("c", { accountId: "A2", amount: -2 })] }), true);
    expect(await balances()).toEqual({ mercury_A1: "matched", mercury_A2: "matched", mercury_A3: "matched" });
    expect(await gone()).toEqual([]);
    const at = (n: number) => memoryStripes({ rk_test_a: stripeAccount("acct_test1", fees(n)) });
    const older = at(1)({ name: "Example A", key: "rk_test_a" });
    await syncStripe(db(), CONFIG, () => ({ ...older, balance: async () => { const b = await older.balance(); await pause(); await syncStripe(db(), CONFIG, at(2)); await pause(); return b; } }));
    expect(await balances()).toMatchObject({ stripe_acct_test1: "matched" });
  });

  it("nor put one back in use that is no longer listed since", async () => {
    await syncMercury(db(), memoryMercury({ accounts: [acct("A1", -1), acct("A2", -1)], txns }));
    await pause();
    await overtaken(memoryMercury({ accounts: [acct("A1", -1)], txns }));
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
    expect(await gone()).toHaveLength(1);
    await pause();
    await syncMercury(db(), memoryMercury({ accounts: [acct("A1", -1), acct("A2", -1)], txns }));
    expect([await active(), await gone()]).toEqual([{ mercury_A1: 1, mercury_A2: 1 }, []]);
  });

  it("nor put one back in use that was closed since", async () => {
    await overtaken(memoryMercury({ accounts: [acct("A1", -1), { ...acct("A2", 0), status: "deleted" }], txns: [...txns, mtx("c", { accountId: "A2", amount: 1 })] }));
    await syncMercury(db(), memoryMercury({ accounts: [acct("A1", -1), acct("A2", -1)], txns }));
    await overtaken(memoryMercury({ accounts: [acct("A1", -1), { ...acct("A2", 0), status: "deleted" }], txns: [...txns, mtx("c", { accountId: "A2", amount: 1 })] }));
    expect(await active()).toEqual({ mercury_A1: 1, mercury_A2: 0 });
    expect(await gone()).toHaveLength(1);
  });
});

describe("a balance that does not agree has the account read again from its beginning, so what was missed is found", () => {
  it("an entry skipped because one above it disappeared between two runs of an import", async () => {
    const all = many("x", 250);
    // A purchase that was still pending and never came: Mercury takes it out of the list
    const pending = mtx("x050", { status: "pending", postedAt: null });
    const listed = (txns: MercuryTxn[]) => memoryMercury({ accounts: [acct("A1", -249)], txns });
    await runSync(env, { mercury: listed(all.map((t) => (t.id === "x050" ? pending : t))), ai: noAi });
    const without = listed(all.filter((t) => t.id !== "x050"));
    while ((await runSync(env, { mercury: without, ai: noAi })).more);
    expect(await balances()).toEqual({ mercury_A1: "mismatched" });
    await runSync(env, { mercury: without, ai: noAi });
    expect(await count("transactions WHERE external_id = 'x100'")).toBe(1);
    expect(await balances()).toEqual({ mercury_A1: "matched" });
    // Once it agrees, a daily run reads no more than before
    without.reads.length = 0;
    await runSync(env, { mercury: without, ai: noAi });
    expect(without.reads).toEqual([{ page: "A1", since: addDays(bizDate(), -7) }]);
  });

  it("Treasury: one that comes in below what is read each day, and a change further down", async () => {
    const records = interest(250);
    await runSync(env, { mercury: treasury(records), ai: noAi });
    while ((await runSync(env, { mercury: treasury(records), ai: noAi })).more);
    expect(await balances()).toEqual({ mercury_T1: "matched" });
    const late = { ...records[180], id: "late", amount: 5 };
    const now = [...records.slice(0, 180), late, ...records.slice(180)].map((t, i) => ({ ...t, balance: t.balance + (i <= 180 ? 5 : 0), ...(t.id === "i10" ? { amount: 3 } : {}) }));
    now.forEach((t, i) => { if (i < now.length - 11) t.balance += 2; });
    await runSync(env, { mercury: treasury(now), ai: noAi });
    expect(await balances()).toEqual({ mercury_T1: "mismatched" });
    await runSync(env, { mercury: treasury(now), ai: noAi });
    expect(await balances()).toEqual({ mercury_T1: "matched" });
  });

  it("a change a closed month kept out, once the month is open, also when its 警示 was marked 已處理", async () => {
    const at = (amount: number) => memoryMercury({ accounts: [acct("A1", amount)], txns: [mtx("old", { amount })] });
    await runSync(env, { mercury: at(-49), ai: noAi });
    await lock("2026-03");
    expect(await ingestMercuryTxnById(db(), at(-59), "old")).toBe("blocked");
    await runSync(env, { mercury: at(-59), ai: noAi });
    await resolveAlertById(db(), (await one<{ id: string }>("SELECT id FROM alerts WHERE kind = 'locked_change'"))!.id);
    await unlockPeriod(db(), "2026-03", "Example reason", bizDate());
    await runSync(env, { mercury: at(-59), ai: noAi });
    expect(await one("SELECT amount_cents FROM transactions WHERE external_id = 'old'")).toEqual({ amount_cents: -5900 });
    expect(await balances()).toEqual({ mercury_A1: "matched" });
  });
});

describe("a place the source no longer goes on from", () => {
  it("has the account read again from its beginning: the card's listing goes on after a 交易 that Mercury may no longer have", async () => {
    const card = { id: "C1", status: "active", createdAt: "2025-07-01T12:00:00Z", currentBalance: -249, availableBalance: 0 };
    const all = many("h", 250, "C1").map((t) => (t.id === "h099" ? { ...t, status: "pending" as const, postedAt: null } : t));
    await runSync(env, { mercury: memoryMercury({ credit: [card], txns: all }), ai: noAi });
    expect((await account("mercury_C1"))!.position).toContain("h099");
    const m = memoryMercury({ credit: [card], txns: all.filter((t) => t.id !== "h099") });
    const refusing: MercurySource = { ...m, page: async (a, at) => { if (at.after === "h099") throw new Error("Mercury API 回應 404"); return m.page(a, at); } };
    const rounds = [];
    for (let i = 0; i < 3; i++) rounds.push((await runSync(env, { mercury: refusing, ai: noAi })).round);
    expect(rounds.map((r) => [r.error, r.inserted])).toEqual([[null, 100], [null, 50], [null, 0]]);
    expect([await count("transactions WHERE status = 'posted'"), await balances()]).toEqual([249, { mercury_C1: "matched" }]);
  });
});

describe("where an import cut short goes on, saved by the version before (the page alone)", () => {
  const asBefore = () => db().prepare("UPDATE money_accounts SET sync_position = json_extract(sync_position, '$.page')").run();

  it("is read as that page, by Mercury's and Stripe's alike", async () => {
    const m = memoryMercury({ accounts: [acct("A1", -150)], txns: many("h", 150) });
    await runSync(env, { mercury: m, ai: noAi });
    await asBefore();
    m.reads.length = 0;
    expect((await runSync(env, { mercury: m, ai: noAi })).round).toMatchObject({ error: null, inserted: 50, more: false });
    expect(m.reads).toHaveLength(1);
    const connect = memoryStripes({ rk_test_a: stripeAccount("acct_test1", fees(5)) });
    await syncStripe(db(), CONFIG, connect, { budget: 3, pageSize: 2 });
    await asBefore();
    expect(await syncStripe(db(), CONFIG, connect, { pageSize: 2 })).toMatchObject({ inserted: 2, more: false });
    expect(await balances()).toEqual({ mercury_A1: "matched", stripe_acct_test1: "matched" });
  });
});

describe("one account that cannot be read does not stop the others, and what was done is counted", () => {
  it("a failing Mercury account: the one after it is imported, and the round counts it", async () => {
    const m = memoryMercury({ accounts: [acct("A1", 0), acct("A2", -1)], txns: [mtx("b1", { accountId: "A2" })] });
    const r = await runSync(env, { mercury: failing(m, "A1"), ai: noAi });
    expect(await count("transactions WHERE external_id = 'b1'")).toBe(1);
    expect(r.sync).toMatchObject({ ok: false, stats: { accounts: 2, inserted: 1, pending_accounts: 1 } });
    expect(say(r.sync.error as Message)).toBe("讀 Example A1 的交易時，Mercury API 回應 500");
    expect(r.round).toMatchObject({ inserted: 1, accounts: 2, pending_accounts: 1 });
    expect(await balances()).toEqual({ mercury_A1: "unread", mercury_A2: "matched" });
  });

  it("two failing accounts are both named", async () => {
    const m = memoryMercury({ accounts: [acct("A1", 0), acct("A2", 0)] });
    await expect(syncMercury(db(), failing(failing(m, "A1"), "A2"), "2026-03-20")).rejects.toThrow("讀 Example A1 的交易時，Mercury API 回應 500；讀 Example A2 的交易時，Mercury API 回應 500");
  });

  it("one Stripe account importing beside one whose key is refused: 立刻同步 goes on to the end, and does not say all is done", async () => {
    const connect = memoryStripes({ rk_test_a: stripeAccount("acct_test1", fees(250)) });
    await syncRequest("q", new Date().toISOString());
    const E = envWith({ STRIPE_ACCOUNTS: TWO });
    const deps = { stripe: connect, mercury: memoryMercury(), ai: noAi };
    let rounds = 1;
    while (await runSyncRound(E, { id: "q", attempt: "q" }, deps)) expect(rounds++).toBeLessThan(10);
    expect(await count("transactions WHERE source = 'stripe'")).toBe(250);
    const row = (await one<SyncRequest>("SELECT * FROM sync_requests WHERE id = 'q'"))!;
    expect(row).toMatchObject({ inserted: 250, status: "done", pending_accounts: 0 });
    const p = syncProgress(row, Date.now());
    expect(p.sync).toMatchObject({ done: 1, total: 1, error: "Stripe 同步失敗：讀 Stripe 帳戶「Example B」時，Stripe API 回應 401" });
    expect(p.finished).not.toContain("全部完成");
    expect(await mismatches()).toBe(0);
  });

  it("a job that fails in part is a failure on 紀錄, with what it did", async () => {
    const r = await runJob(db(), "transfer_pairing", async () => { throw new PartialFailure("匯出檔是空的", { paired: 2, unmatched: 0 }); });
    expect(r).toEqual({ ok: false, error: msg("匯出檔是空的"), stats: { paired: 2, unmatched: 0 } });
    expect(await one("SELECT status, error, stats_json FROM sync_runs")).toEqual({ status: "failed", error: "匯出檔是空的", stats_json: '{"paired":2,"unmatched":0}' });
    const page = await html("/activity?tab=jobs");
    expect(page).toContain("匯出檔是空的");
    expect(page).toContain("配對 2");
  });

  it("a source that failed in part leaves the next one only the writes it did not use", async () => {
    const budgets: number[] = [];
    const did = { accounts: 2, seen: 40, inserted: 40, updated: 0, blocked: 0, more: true, pending_accounts: 1 };
    const r = await syncRound(db(), [
      { job: "stripe_sync", run: async () => { throw new PartialFailure(msg("讀 Stripe 帳戶「{account}」時，{error}", { account: "Example B", error: "Stripe API 回應 401" }), did); } },
      { job: "mercury_sync", run: async (budget) => (budgets.push(budget), { ...did, inserted: 1, more: false, pending_accounts: 0, voided_missing: 0 }) },
    ]);
    expect(budgets).toEqual([MAX_WRITES_PER_RUN - 40]);
    expect(r).toMatchObject({ inserted: 41, accounts: 4, pending_accounts: 1, more: true });
    expect(say(r.error!)).toBe("Stripe 同步失敗：讀 Stripe 帳戶「Example B」時，Stripe API 回應 401");
  });
});

describe("the writes of one round", () => {
  it("a second account stops within a page when the round's writes are spent; nothing is left out or written twice", async () => {
    const m = memoryMercury({ accounts: [acct("A1", -99), acct("A2", -150)], txns: [...many("x", 99), ...many("y", 150, "A2")] });
    const first = await runSync(env, { mercury: m, ai: noAi });
    expect(first.round.inserted).toBe(MAX_WRITES_PER_RUN);
    let rounds = 1;
    while ((await runSync(env, { mercury: m, ai: noAi })).more) expect(rounds++).toBeLessThan(5);
    expect(await count("transactions")).toBe(249);
    expect(await balances()).toEqual({ mercury_A1: "matched", mercury_A2: "matched" });
  });

  it("pending 交易 asked for one by one count too, and are asked for again when the writes run out", async () => {
    const pending = many("p", 5).map((t) => ({ ...t, status: "pending" as const, postedAt: null, createdAt: "2026-02-01T18:00:00Z" }));
    await syncMercury(db(), memoryMercury({ accounts: [acct("A1", 0)], txns: pending }), "2026-02-03");
    const posted = memoryMercury({ accounts: [acct("A1", -5)], txns: pending.map((t) => ({ ...t, status: "sent" as const, postedAt: "2026-03-09T18:00:00Z" })) });
    // The listing starts 7 days before the last sync, so it no longer shows them
    await db().prepare("UPDATE money_accounts SET last_synced_at = '2026-03-10T10:00:00Z'").run();
    expect(await syncMercury(db(), posted, "2026-03-11", 3)).toMatchObject({ updated: 3, more: true, pending_accounts: 1 });
    expect(await syncMercury(db(), posted, "2026-03-11", 3)).toMatchObject({ updated: 2, more: false, pending_accounts: 0 });
    expect(await count("transactions WHERE status = 'posted'")).toBe(5);
  });
});

describe("a listing that gives the newest first (Stripe, Treasury)", () => {
  const OPTS = { today: "2026-03-20", pageSize: 2 };

  it("what arrives while an import is under way is read when it ends, so the balance agrees at once", async () => {
    const records = stripeAccount("acct_test1", fees(5));
    const connect = memoryStripes({ rk_test_a: records });
    expect(await syncStripe(db(), CONFIG, connect, { ...OPTS, budget: 3 })).toMatchObject({ inserted: 3, more: true });
    // A new one, above the page the import goes on at
    Object.assign(records, stripeAccount("acct_test1", [bt("txn_test_new"), ...fees(5)]));
    expect(await syncStripe(db(), CONFIG, connect, OPTS)).toMatchObject({ inserted: 3, more: false });
    expect(await count("transactions WHERE external_id = 'txn_test_new'")).toBe(1);
    expect(await balances()).toEqual({ stripe_acct_test1: "matched" });
  });

  it("a first import that failed halfway reads on to the oldest the next time, though the first page is in the ledger", async () => {
    const records = stripeAccount("acct_test1", fees(6));
    const good = memoryStripes({ rk_test_a: records });
    let pages = 0;
    const breaks: StripeConnect = (a) => {
      const s = good(a);
      return { ...s, page: async (at, limit) => { if (++pages > 1) throw new Error("Stripe API 回應 500"); return s.page(at, limit); } };
    };
    await expect(syncStripe(db(), CONFIG, breaks, OPTS)).rejects.toThrow("讀 Stripe 帳戶「Example A」時，Stripe API 回應 500");
    expect(await count("transactions")).toBe(2);
    expect(await syncStripe(db(), CONFIG, good, OPTS)).toMatchObject({ inserted: 4, more: false });
    expect(await count("transactions")).toBe(6);
  });

  it("once read to the end, a later run stops at the first page that writes nothing, also after a run cut short", async () => {
    const records = stripeAccount("acct_test1", fees(20));
    const connect = memoryStripes({ rk_test_a: records });
    await syncStripe(db(), CONFIG, connect, OPTS);
    const pagesRead = async (budget = 100) => {
      records.reads = [];
      const s = await syncStripe(db(), CONFIG, memoryStripes({ rk_test_a: records }), { ...OPTS, budget });
      return { pages: records.reads.length, inserted: s.inserted, more: s.more };
    };
    expect(await pagesRead()).toEqual({ pages: 1, inserted: 0, more: false });
    Object.assign(records, stripeAccount("acct_test1", fees(26)));
    expect(await pagesRead(3)).toMatchObject({ inserted: 3, more: true });
    // Goes on where it stopped until a page writes nothing, then looks at the top once
    expect(await pagesRead()).toEqual({ pages: 4, inserted: 3, more: false });
    expect(await count("transactions")).toBe(26);
  });

  /** The same Stripe: its listing fails from the nth page read on */
  const breaksAt = (good: StripeConnect, n: number): StripeConnect => {
    let pages = 0;
    return (a) => {
      const s = good(a);
      return { ...s, page: async (at, limit) => { if (++pages >= n) throw new Error("Stripe API 回應 500"); return s.page(at, limit); } };
    };
  };
  const untilDone = async (connect: StripeConnect, budget = 100) => {
    for (let runs = 1; (await syncStripe(db(), CONFIG, connect, { ...OPTS, budget })).more; runs++) expect(runs).toBeLessThan(50);
  };

  it("a run that fails just below what an earlier one was cut short in leaves nothing unread", async () => {
    const records = stripeAccount("acct_test1", fees(2));
    const connect = memoryStripes({ rk_test_a: records });
    await untilDone(connect);
    Object.assign(records, stripeAccount("acct_test1", fees(12)));
    // Cut short within the first page; the next run finishes that page and fails on the one below it
    expect(await syncStripe(db(), CONFIG, connect, { ...OPTS, budget: 1 })).toMatchObject({ inserted: 1, more: true });
    await expect(syncStripe(db(), CONFIG, breaksAt(connect, 2), OPTS)).rejects.toThrow("500");
    await untilDone(connect);
    expect(await count("transactions")).toBe(12);
    expect(await balances()).toEqual({ stripe_acct_test1: "matched" });
  });

  it("nor does a run that fails below a page it recorded whole", async () => {
    const records = stripeAccount("acct_test1", fees(2));
    const connect = memoryStripes({ rk_test_a: records });
    await untilDone(connect);
    Object.assign(records, stripeAccount("acct_test1", fees(12)));
    await expect(syncStripe(db(), CONFIG, breaksAt(connect, 2), OPTS)).rejects.toThrow("500");
    await untilDone(connect);
    expect(await count("transactions")).toBe(12);
  });

  it("a page with nothing for the books (another currency) is not taken for the end of what is new", async () => {
    const records = stripeAccount("acct_test1", fees(2));
    const connect = memoryStripes({ rk_test_a: records });
    await untilDone(connect);
    const euros = ["e2", "e1"].map((x) => ({ ...bt(`txn_test_${x}`), currency: "eur" }));
    Object.assign(records, stripeAccount("acct_test1", [...euros, ...fees(5)]));
    await untilDone(connect);
    expect(await count("transactions")).toBe(5);
  });

  it("a run that another one overlaps leaves nothing unread, whichever ends last", async () => {
    const records = stripeAccount("acct_test1", fees(2));
    const connect = memoryStripes({ rk_test_a: records });
    await untilDone(connect);
    Object.assign(records, stripeAccount("acct_test1", fees(14)));
    // While the daily run waits for its first page, a whole 立刻同步 round records that page and one more, and is cut short
    let first = true;
    const slow: StripeConnect = (a) => {
      const s = connect(a);
      return { ...s, page: async (at, limit) => { if (first) { first = false; await syncStripe(db(), CONFIG, connect, { ...OPTS, budget: 4 }); } return s.page(at, limit); } };
    };
    await syncStripe(db(), CONFIG, slow, OPTS);
    await untilDone(connect);
    expect(await count("transactions")).toBe(14);
    expect(await balances()).toEqual({ stripe_acct_test1: "matched" });
  });

  it("a run that ends after one that began later does not take back that the account was read up to the later balance", async () => {
    const connect = memoryStripes({ rk_test_a: stripeAccount("acct_test1", fees(3)) });
    let first = true;
    const slow: StripeConnect = (a) => {
      const s = connect(a);
      return { ...s, page: async (at, limit) => { if (first) { first = false; await syncStripe(db(), CONFIG, connect, OPTS); } return s.page(at, limit); } };
    };
    await syncStripe(db(), CONFIG, slow, OPTS);
    expect(await balances()).toEqual({ stripe_acct_test1: "matched" });
  });

  it("whatever cuts it short, once a run ends with nothing left every 交易 is in the ledger", async () => {
    // The same made-up histories every time
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let history = 0; history < 12; history++) {
      const [acct, ours] = [`acct_h${history}`, `account_id = 'stripe_acct_h${history}'`];
      const made = (n: number) => stripeAccount(acct, fees(n, `txn_h${history}_`));
      let n = 1 + random(8);
      const records = made(n);
      const connect = memoryStripes({ rk_test_a: records });
      for (let step = 0; step < 12; step++) {
        const run = (c: StripeConnect) => syncStripe(db(), CONFIG, c, { ...OPTS, budget: 1 + random(8) }).catch(() => null);
        const what = random(5);
        if (what === 0) Object.assign(records, made((n += 1 + random(9))));
        else if (what === 1) await run(breaksAt(connect, 2 + random(2)));
        else if (what === 2) await Promise.all([run(connect), run(connect)]);
        else if (what === 3 && (await count(`money_accounts WHERE id = 'stripe_${acct}'`))) {
          // The webhook records one from anywhere in the listing
          const b = records.balanceTransactions![random(n)];
          const known = await sourceTxnsByExternalId(db(), "stripe", [b.id]);
          await recordStripeBalanceTxn(db(), connect({ name: "Example A", key: "rk_test_a" }), b, { accountId: `stripe_${acct}`, livemode: false, known, ctx: await loadContext(db()), today: OPTS.today });
        } else await run(connect);
      }
      await untilDone(connect, 5);
      expect([history, await count(`transactions WHERE ${ours}`)]).toEqual([history, n]);
      expect((await balances())[`stripe_${acct}`]).toBe("matched");
    }
  });

  it("Treasury's too: one that arrives between two runs of its import is there at the end", async () => {
    expect(await syncMercury(db(), treasury(interest(150)), "2026-03-20", 100)).toMatchObject({ inserted: 100, more: true });
    // Its cursor counts from the newest, so one new 交易 shifts the pages by one
    expect(await syncMercury(db(), treasury(interest(151)), "2026-03-20", 100)).toMatchObject({ inserted: 51, more: false });
    expect(await count("transactions")).toBe(151);
    expect((await account("mercury_T1"))!.position).toBeNull();
    expect(await balances()).toEqual({ mercury_T1: "matched" });
  });
});
