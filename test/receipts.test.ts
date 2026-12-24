import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app";
import { upsertSourceTxn, updateTxnByUser } from "../src/ledger/write";
import { addReceipts, deleteReceipt, deletedKey, MAX_RECEIPTS_PER_TXN, sameReceipt, tooManyReceipts } from "../src/receipts";
import { envWith, noSignIn } from "./env";
import { count, db, freshDb, get, lock, one, post, src } from "./helpers";

beforeEach(freshDb);

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");
const HTML = new TextEncoder().encode("<html><script>alert(1)</script></html>");
const file = (bytes: Uint8Array, name: string, type = "image/jpeg") => new File([bytes], name, { type });
/** Adds one 收據 the way the site does. */
const addReceipt = async (txnId: string, f: File) => (await addReceipts(db(), env.BUCKET, txnId, [f]))[0];
const storedReceipts = async () => (await env.BUCKET.list({ prefix: "receipts/" })).objects.length;

function upload(txnId: string, files: File[]) {
  const fd = new FormData();
  for (const f of files) fd.append("file", f);
  return app.request(`http://localhost/transactions/${txnId}/receipts`, { method: "POST", body: fd, headers: { Origin: "http://localhost" } }, envWith(noSignIn));
}

describe("收據的規則", () => {
  it("數量上限和同一個檔案：上傳和 AI 指令的提案卡片讀同一個答案", () => {
    expect(tooManyReceipts(MAX_RECEIPTS_PER_TXN - 1, 1)).toBeNull();
    expect(tooManyReceipts(MAX_RECEIPTS_PER_TXN, 1)?.message).toBe(`一筆交易最多 ${MAX_RECEIPTS_PER_TXN} 個收據`);
    expect(tooManyReceipts(MAX_RECEIPTS_PER_TXN - 1, 2)).not.toBeNull();
    const has = [{ sha256: "aa", filename: "a.pdf" }, { sha256: "bb", filename: "b.pdf" }];
    expect(sameReceipt(has, "bb")).toEqual({ sha256: "bb", filename: "b.pdf" });
    expect(sameReceipt(has, "cc")).toBeNull();
  });
});

describe("上傳和刪除", () => {
  it("存到 R2、記修改紀錄；同一個檔案不能重複上傳；不認得的類型、空檔都擋下", async () => {
    const t = await upsertSourceTxn(db(), src());
    const r = await addReceipt(t.id, file(JPEG, "aws.jpg"));
    expect(r.r2_key).toBe(`receipts/2026/${t.id}/${r.id}.jpg`);
    const obj = await env.BUCKET.get(r.r2_key);
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(JPEG);
    expect(obj!.httpMetadata?.contentType).toBe("image/jpeg");
    expect(await count("audit_log WHERE entity_id = ? AND action = 'receipt_add'", t.id)).toBe(1);

    await expect(addReceipt(t.id, file(JPEG, "again.jpg"))).rejects.toMatchObject({ status: 409, message: "again.jpg 已經上傳過了" });
    await expect(addReceipt(t.id, file(HTML, "x.jpg"))).rejects.toThrow("只能上傳");
    await expect(addReceipt(t.id, file(new Uint8Array(), "e.jpg"))).rejects.toThrow("空的");
    await expect(addReceipt("nope", file(PDF, "x.pdf"))).rejects.toThrow("找不到");
    expect(await count("receipts")).toBe(1);
  });

  it("一次上傳的檔案全部檢查過才存：有一個不行（類型、重複、超過數量），整批都不存", async () => {
    const t = await upsertSourceTxn(db(), src());
    const refused = async (files: File[], status: number, message: string) => {
      await expect(addReceipts(db(), env.BUCKET, t.id, files)).rejects.toMatchObject({ status, message });
      expect(await count("receipts")).toBe(0);
      expect(await count("audit_log WHERE action = 'receipt_add'")).toBe(0);
      expect(await storedReceipts()).toBe(0);
    };
    await refused([file(PDF, "發票.pdf", "application/pdf"), file(HTML, "notes.html", "text/html")], 400, "notes.html：只能上傳 JPEG、PNG、WebP、HEIC 或 PDF");
    await refused([file(PDF, "a.pdf"), file(PDF, "b.pdf")], 409, "b.pdf 和 a.pdf 是同一個檔案");
    const many = Array.from({ length: MAX_RECEIPTS_PER_TXN + 1 }, (_, i) => file(new Uint8Array([...JPEG, i]), `${i}.jpg`));
    await refused(many, 400, `一筆交易最多 ${MAX_RECEIPTS_PER_TXN} 個收據`);

    const added = await addReceipts(db(), env.BUCKET, t.id, many.slice(0, MAX_RECEIPTS_PER_TXN));
    expect(added.map((r) => r.filename)).toEqual(many.slice(0, MAX_RECEIPTS_PER_TXN).map((f) => f.name));
    await expect(addReceipt(t.id, file(PDF, "one-more.pdf"))).rejects.toThrow(`一筆交易最多 ${MAX_RECEIPTS_PER_TXN} 個收據`);
    expect(await count("receipts")).toBe(MAX_RECEIPTS_PER_TXN);
  });

  it("存檔案失敗時：沒有收據紀錄，已經存進 R2 的檔案拿掉", async () => {
    const t = await upsertSourceTxn(db(), src());
    let puts = 0;
    const failsSecond = new Proxy(env.BUCKET, {
      get(target, key) {
        if (key === "put") return async (...a: Parameters<R2Bucket["put"]>) => (++puts === 2 ? Promise.reject(new Error("R2 寫入失敗")) : target.put(...a));
        const v: unknown = Reflect.get(target, key);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await expect(addReceipts(db(), failsSecond, t.id, [file(PDF, "a.pdf"), file(JPEG, "b.jpg")])).rejects.toThrow("R2 寫入失敗");
    expect(await count("receipts")).toBe(0);
    expect(await storedReceipts()).toBe(0);
  });

  it("已關帳月份的交易也可以補收據", async () => {
    const t = await upsertSourceTxn(db(), src());
    await updateTxnByUser(db(), t.id, { category_code: "6200" });
    await lock("2026-03");
    await addReceipt(t.id, file(PDF, "invoice.pdf", "application/pdf"));
    expect(await count("receipts WHERE txn_id = ?", t.id)).toBe(1);
  });
});

describe("網頁", () => {
  it("上傳多個檔案 → 明細頁顯示 → 下載內容正確 → 刪除後 R2 也刪掉", async () => {
    const t = await upsertSourceTxn(db(), src());
    const res = await upload(t.id, [file(JPEG, "a.jpg"), file(PDF, "發票.pdf", "application/pdf")]);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(`/transactions/${t.id}#receipts`);
    const page = await (await get(`/transactions/${t.id}`)).text();
    expect(page).toContain("發票.pdf");

    const pdf = (await one<{ id: string; r2_key: string }>("SELECT id, r2_key FROM receipts WHERE content_type = 'application/pdf'"))!;
    const dl = await get(`/receipts/${pdf.id}`);
    expect(dl.headers.get("Content-Type")).toBe("application/pdf");
    expect(dl.headers.get("Content-Disposition")).toBe(`inline; filename*=UTF-8''${encodeURIComponent("發票.pdf")}`);
    expect(dl.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PDF);

    const del = await post(`/receipts/${pdf.id}/delete`);
    expect(del.status).toBe(303);
    expect(await env.BUCKET.get(pdf.r2_key)).toBeNull();
    const kept = await env.BUCKET.get(deletedKey(pdf.r2_key));
    expect(kept!.key).toMatch(/^receipts-deleted\/\d{4}\//);
    expect(new Uint8Array(await kept!.arrayBuffer())).toEqual(PDF);
    expect(kept!.customMetadata).toMatchObject({ filename: "發票.pdf", txn_id: t.id });
    const audit = (await one<{ before_json: string }>("SELECT before_json FROM audit_log WHERE entity_id = ? AND action = 'receipt_delete'", t.id))!;
    expect(JSON.parse(audit.before_json)).toMatchObject({ kept_at: deletedKey(pdf.r2_key) });
    expect(await (await get("/activity")).text()).toContain(`檔案保留在：${deletedKey(pdf.r2_key)}`);
    expect(await count("receipts")).toBe(1);
    expect(await count("audit_log WHERE entity_id = ? AND action = 'receipt_delete'", t.id)).toBe(1);
    expect((await get(`/receipts/${pdf.id}`)).status).toBe(404);
  });

  it("刪除收據時檔案搬不過去，就什麼都不刪", async () => {
    const t = await upsertSourceTxn(db(), src());
    const r = await addReceipt(t.id, file(PDF, "發票.pdf"));
    const failing = { get: (k: string) => env.BUCKET.get(k), put: async () => { throw new Error("R2 寫入失敗"); }, delete: (k: string) => env.BUCKET.delete(k) } as unknown as R2Bucket;
    await expect(deleteReceipt(db(), failing, r.id)).rejects.toThrow("R2 寫入失敗");
    expect(await count("receipts")).toBe(1);
    expect(await env.BUCKET.get(r.r2_key)).not.toBeNull();
    expect(await count("audit_log WHERE action = 'receipt_delete'")).toBe(0);
  });

  it("交易列表：有收據的顯示標記，可以篩出沒有收據的；CSV 有收據數", async () => {
    const a = await upsertSourceTxn(db(), src({ payee_raw: "WithReceipt" }));
    await upsertSourceTxn(db(), src({ payee_raw: "NoReceipt" }));
    await addReceipt(a.id, file(JPEG, "a.jpg"));
    const missing = await (await get("/transactions?receipt=missing")).text();
    expect(missing).toContain("NoReceipt");
    expect(missing).not.toContain("WithReceipt");
    const has = await (await get("/transactions?receipt=has")).text();
    expect(has).toContain("收據 1");
    expect(has).not.toContain("NoReceipt");
    const csv = await (await get("/transactions/export.csv")).text();
    expect(csv.split("\r\n")[0]).toContain(",receipts");
  });

  it("沒選檔案或檔案類型不對時回 400", async () => {
    const t = await upsertSourceTxn(db(), src());
    expect((await upload(t.id, [])).status).toBe(400);
    expect((await upload(t.id, [file(HTML, "x.html", "text/html")])).status).toBe(400);
  });

  it("上傳兩個檔案、第二個不行：一個都不存，說是哪一個", async () => {
    const t = await upsertSourceTxn(db(), src());
    const res = await upload(t.id, [file(PDF, "發票.pdf", "application/pdf"), file(HTML, "notes.html", "text/html")]);
    expect(res.status).toBe(400);
    expect(await count("receipts")).toBe(0);
    expect(await count("audit_log WHERE action = 'receipt_add'")).toBe(0);
    expect(await storedReceipts()).toBe(0);
    expect(await res.text()).toBe("notes.html：只能上傳 JPEG、PNG、WebP、HEIC 或 PDF");
    expect(await (await get(`/transactions/${t.id}`)).text()).toContain("還沒有收據。");
  });

  it("明細頁：圖片顯示縮圖，PDF 和 HEIC 顯示成連結；上傳欄位只給接受的類型", async () => {
    const t = await upsertSourceTxn(db(), src());
    const HEIC = new TextEncoder().encode("\0\0\0\x18ftypheic\0\0\0\0");
    const [jpg, pdf, heic] = await addReceipts(db(), env.BUCKET, t.id, [file(JPEG, "a.jpg"), file(PDF, "b.pdf"), file(HEIC, "IMG.heic")]);
    const page = await (await get(`/transactions/${t.id}`)).text();
    expect(page).toContain(`<img src="/receipts/${jpg.id}"`);
    expect(page).toContain(`<a class="file" href="/receipts/${pdf.id}" target="_blank" rel="noopener">PDF</a>`);
    expect(page).toContain(`<a class="file" href="/receipts/${heic.id}" target="_blank" rel="noopener">HEIC</a>`);
    expect(page).toContain('accept="image/jpeg,image/png,image/webp,image/heic,application/pdf"');
    expect(page).toContain("JPEG、PNG、WebP、HEIC 或 PDF，每個檔案最大 10 MB");
  });
});
