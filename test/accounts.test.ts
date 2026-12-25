import { beforeEach, describe, expect, it } from "vitest";
import { buildArchiveMail } from "../src/archive-email";
import { acceptsManualTxns, accountTypeLabel, accountTypeName, getAccount, listAccounts } from "../src/ledger/accounts";
import { bookBalances } from "../src/ledger/reconcile";
import { createManualTxn, upsertSourceTxn } from "../src/ledger/write";
import { bankReports, categorise, db, freshDb, lock, src } from "./helpers";

beforeEach(freshDb);

describe("帳戶", () => {
  it("帳上餘額 = 期初 + 已入帳交易；可以只算到某一天；停用的排在後面", async () => {
    await db().prepare("UPDATE money_accounts SET opening_balance_cents = 100000 WHERE id = 'chk'").run();
    await bankReports("chk", 95100, "2026-03-11T00:00:00Z");
    await db().prepare("UPDATE money_accounts SET active = 0 WHERE id = 'sav'").run();
    await upsertSourceTxn(db(), src({ date: "2026-02-10", amount_cents: -4000 }));
    await upsertSourceTxn(db(), src({ date: "2026-03-10", amount_cents: -900 }));
    await upsertSourceTxn(db(), src({ date: "2026-03-11", amount_cents: -700, status: "pending" }));
    const voided = await upsertSourceTxn(db(), src({ date: "2026-03-12", amount_cents: -50 }));
    await db().prepare("UPDATE transactions SET status = 'void' WHERE id = ?").bind(voided.id).run();
    await createManualTxn(db(), { account_id: "owner_paid", txn_date: "2026-03-05", amount_cents: -2500, payee: "Apple", category_code: "6200" });

    const all = await listAccounts(db());
    expect(all.map((a) => a.id)).toEqual(["chk", "owner_paid", "sav"]);
    const chk = all[0];
    expect(chk).toMatchObject({ book_cents: 95100, txn_count: 3, kind: "bank", source: "mercury", source_balance_cents: 95100, source_balance_at: "2026-03-11T00:00:00Z", active: 1 });
    expect(all[1]).toMatchObject({ id: "owner_paid", book_cents: -2500, txn_count: 1, kind: "owner" });
    expect(all[2]).toMatchObject({ id: "sav", active: 0, book_cents: 0 });

    const feb = Object.fromEntries((await listAccounts(db(), { asOf: "2026-02-28" })).map((a) => [a.id, a.book_cents]));
    expect(feb).toEqual({ chk: 96000, owner_paid: 0, sav: 0 });
    const day = Object.fromEntries((await listAccounts(db(), { asOf: "2026-03-10" })).map((a) => [a.id, a.book_cents]));
    expect(day).toEqual({ chk: 95100, owner_paid: -2500, sav: 0 }); // 含當天

    expect((await getAccount(db(), "chk"))?.book_cents).toBe(95100);
    expect(await getAccount(db(), "nope")).toBeNull();
    // 對帳用的餘額是同一個算法，並帶著銀行餘額的時間
    expect(await bookBalances(db())).toMatchObject([{ account_id: "chk", book_cents: 95100, result: "matched", source_balance_at: "2026-03-11T00:00:00Z" }]);
  });

  it("封存信的月底餘額只算到月底，不列停用的帳戶", async () => {
    for (const t of [src({ date: "2026-02-10", amount_cents: -4000 }), src({ date: "2026-03-10", amount_cents: -900 })]) {
      await categorise((await upsertSourceTxn(db(), t)).id, "6200");
    }
    await db().prepare("UPDATE money_accounts SET active = 0 WHERE id = 'sav'").run();
    await lock("2026-02");
    const m = await buildArchiveMail(db(), "2026-02");
    expect(m.text).toContain("Checking：-$40.00");
    expect(m.text).toContain("股東代墊：$0.00");
    expect(m.text).not.toContain("Savings");
    // Unless there was still something in it at the month's end
    await upsertSourceTxn(db(), src({ account_id: "sav", date: "2026-03-01", amount_cents: 700 }));
    expect((await buildArchiveMail(db(), "2026-02")).text).not.toContain("Savings");
    expect((await buildArchiveMail(db(), "2026-03")).text).toContain("Savings：$7.00");
  });

  it("帳戶類型的名稱", () => {
    expect(accountTypeName({ kind: "owner", subtype: "deposit" })).toBe("股東代墊");
    expect(accountTypeName({ kind: "bank", subtype: "deposit" })).toBe("銀行");
    expect(accountTypeName({ kind: "bank", subtype: "credit" })).toBe("信用卡");
    expect(accountTypeName({ kind: "bank", subtype: "treasury" })).toBe("Treasury");
    expect(accountTypeLabel({ kind: "owner", subtype: "deposit" })).toBe("負責人用個人的錢替公司付款");
    expect(accountTypeLabel({ kind: "bank", subtype: "credit" })).toBe("公司信用卡");
    expect(accountTypeLabel({ kind: "bank", subtype: "treasury" })).toContain("Treasury");
    expect(accountTypeLabel({ kind: "bank", subtype: "deposit" })).toBe("公司銀行存款帳戶");
  });

  it("只有啟用中的手動帳戶可以記手動交易", async () => {
    const all = await listAccounts(db());
    expect(all.filter(acceptsManualTxns).map((a) => a.id)).toEqual(["owner_paid"]);
    const input = { txn_date: "2026-03-05", amount_cents: -100, payee: "x", category_code: "6200" };
    await expect(createManualTxn(db(), { ...input, account_id: "chk" })).rejects.toThrow("不能手動新增");
    await expect(createManualTxn(db(), { ...input, account_id: "nope" })).rejects.toThrow("帳戶不存在");
    await db().prepare("UPDATE money_accounts SET active = 0 WHERE id = 'owner_paid'").run();
    await expect(createManualTxn(db(), { ...input, account_id: "owner_paid" })).rejects.toThrow("帳戶不存在");
    expect((await listAccounts(db())).filter(acceptsManualTxns)).toEqual([]);
  });
});
