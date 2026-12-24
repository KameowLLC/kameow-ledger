// 收據: files on a 交易, stored in R2. A 交易 in a closed month can still get one (it changes no amount or 分類).
// Which files are accepted is src/lib/upload.ts; a 收據 adds the count limit, the duplicate check and the audit entry.
// Deleting one only takes it off the 交易: the file moves to receipts-deleted/ and is kept.
import { msg } from "./i18n";
import { LedgerError } from "./lib/errors";
import { auditEntry, type Actor } from "./lib/audit";
import { getTxn, type Txn } from "./ledger/write";
import { checkUploads, type Upload } from "./lib/upload";
import { nowIso, sha256Hex, ulid } from "./lib/util";

export const MAX_RECEIPTS_PER_TXN = 20;

export interface Receipt {
  id: string;
  txn_id: string;
  r2_key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  uploaded_at: string;
  uploaded_by: string;
}

/** Uploads taken as a 交易's new 收據, with the rows they will have. Nothing is stored yet. */
export interface NewReceipts {
  files: { receipt: Receipt; data: Blob }[];
  actor: Actor;
}

/** Why a 交易 with `has` 收據 cannot take `adding` more: the count limit. Null when it can. */
export const tooManyReceipts = (has: number, adding: number): LedgerError | null =>
  has + adding > MAX_RECEIPTS_PER_TXN ? new LedgerError(msg("一筆交易最多 {max} 個收據", { max: MAX_RECEIPTS_PER_TXN })) : null;

/** The 收據 of `has` that already is the file with this sha256 (a 交易 never takes the same file twice); null when none. */
export const sameReceipt = <R extends Pick<Receipt, "sha256">>(has: R[], sha256: string): R | null => has.find((r) => r.sha256 === sha256) ?? null;

/**
 * Takes checked uploads as the 交易's new 收據, all or none (`tooManyReceipts`, `sameReceipt`; the AI 指令's 收據
 * 提案 reads the same two): within the count limit, and none a file the 交易 already
 * has or one that is twice in the batch (by sha256). Builds each row and its R2 key; stores nothing.
 */
export async function newReceipts(db: D1Database, txn: Pick<Txn, "id" | "txn_date">, uploads: Upload[], actor: Actor = "user"): Promise<NewReceipts> {
  const { results: has } = await db.prepare("SELECT sha256 FROM receipts WHERE txn_id = ?").bind(txn.id).all<{ sha256: string }>();
  const full = tooManyReceipts(has.length, uploads.length);
  if (full) throw full;
  const files: NewReceipts["files"] = [];
  for (const up of uploads) {
    const sha256 = await sha256Hex(await up.data.arrayBuffer());
    if (sameReceipt(has, sha256)) throw new LedgerError(msg("{file} 已經上傳過了", { file: up.name }), 409);
    const twin = files.find((f) => f.receipt.sha256 === sha256);
    if (twin) throw new LedgerError(msg("{file} 和 {other} 是同一個檔案", { file: up.name, other: twin.receipt.filename }), 409);
    const id = ulid();
    const receipt: Receipt = {
      id, txn_id: txn.id, r2_key: `receipts/${txn.txn_date.slice(0, 4)}/${txn.id}/${id}.${up.kind.ext}`, filename: up.name,
      content_type: up.kind.type, size_bytes: up.data.size, sha256, uploaded_at: nowIso(), uploaded_by: actor,
    };
    files.push({ receipt, data: up.data });
  }
  return { files, actor };
}

/** The 收據's rows and their audit entries, for the commit that records them. */
export const receiptStatements = (db: D1Database, { files, actor }: NewReceipts): D1PreparedStatement[] =>
  files.flatMap(({ receipt: r }) => [
    db.prepare("INSERT INTO receipts (id, txn_id, r2_key, filename, content_type, size_bytes, sha256, uploaded_at, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(r.id, r.txn_id, r.r2_key, r.filename, r.content_type, r.size_bytes, r.sha256, r.uploaded_at, r.uploaded_by),
    auditEntry(db, { actor, action: "receipt_add", entity: "transaction", id: r.txn_id, after: { receipt: r.id, filename: r.filename, sha256: r.sha256 } }),
  ]);

/**
 * Records new 收據: their files go to R2 first, then `commit` writes their rows (`receiptStatements`, with whatever else
 * it records). So a failure leaves no row without its file, and the files stored for it are removed again. If R2 fails
 * then too, they stay behind belonging to no 收據: harmless, and the error worth showing is the first one.
 */
export async function recordReceipts<T>(bucket: R2Bucket, r: NewReceipts, commit: () => Promise<T>): Promise<T> {
  const stored: string[] = [];
  try {
    for (const { receipt: x, data } of r.files) {
      await bucket.put(x.r2_key, data, { httpMetadata: { contentType: x.content_type }, customMetadata: { sha256: x.sha256, txn_id: x.txn_id } });
      stored.push(x.r2_key);
    }
    return await commit();
  } catch (e) {
    if (stored.length) await bucket.delete(stored).catch(() => undefined);
    throw e;
  }
}

/** Uploads files as 收據 on a 交易: all are checked before any is stored, and they are recorded together or not at all. */
export async function addReceipts(db: D1Database, bucket: R2Bucket, txnId: string, files: File[], actor: Actor = "user"): Promise<Receipt[]> {
  const txn = await getTxn(db, txnId);
  if (!txn) throw new LedgerError("找不到這筆交易", 404);
  if (!files.length) throw new LedgerError("請選擇檔案");
  const r = await newReceipts(db, txn, await checkUploads(files), actor);
  await recordReceipts(bucket, r, () => db.batch(receiptStatements(db, r)));
  return r.files.map((f) => f.receipt);
}

/** A 交易's 收據, the first uploaded first (those uploaded together in the order they were chosen). */
export async function listReceipts(db: D1Database, txnId: string): Promise<Receipt[]> {
  return (await db.prepare("SELECT * FROM receipts WHERE txn_id = ? ORDER BY uploaded_at, rowid").bind(txnId).all<Receipt>()).results;
}

/** 收據和它的檔案內容。收據不存在或 R2 裡的檔案不見了都回 404。 */
export async function openReceipt(db: D1Database, bucket: R2Bucket, id: string): Promise<{ receipt: Receipt; body: ReadableStream }> {
  const receipt = await getReceipt(db, id);
  if (!receipt) throw new LedgerError("找不到這個收據", 404);
  const obj = await bucket.get(receipt.r2_key);
  if (!obj) throw new LedgerError("收據檔案不見了", 404);
  return { receipt, body: obj.body };
}

export const getReceipt = (db: D1Database, id: string) => db.prepare("SELECT * FROM receipts WHERE id = ?").bind(id).first<Receipt>();

/** 刪掉的收據檔案搬到這裡，不真的刪（收據是報稅憑證）。部署時對這個前綴設 bucket lock。 */
export const DELETED_PREFIX = "receipts-deleted/";
export const deletedKey = (r2Key: string) => DELETED_PREFIX + r2Key.replace(/^receipts\//, "");

/**
 * 刪除收據：交易上不再顯示，但檔案搬到 receipts-deleted/ 保留，操作紀錄記下搬到哪裡。
 * 先複製成功才刪紀錄和原檔；複製失敗就什麼都不動。
 */
export async function deleteReceipt(db: D1Database, bucket: R2Bucket, id: string, actor: Actor = "user"): Promise<string> {
  const r = await getReceipt(db, id);
  if (!r) throw new LedgerError("找不到這個收據", 404);
  const kept = deletedKey(r.r2_key);
  const obj = await bucket.get(r.r2_key);
  if (obj) {
    await bucket.put(kept, await obj.arrayBuffer(), {
      httpMetadata: { contentType: r.content_type },
      customMetadata: { sha256: r.sha256, txn_id: r.txn_id, filename: r.filename, deleted_at: nowIso(), deleted_by: actor },
    });
  }
  await db.batch([
    db.prepare("DELETE FROM receipts WHERE id = ?").bind(id),
    auditEntry(db, { actor, action: "receipt_delete", entity: "transaction", id: r.txn_id, before: { receipt: id, filename: r.filename, sha256: r.sha256, kept_at: obj ? kept : null } }),
  ]);
  if (obj) await bucket.delete(r.r2_key);
  return r.txn_id;
}
