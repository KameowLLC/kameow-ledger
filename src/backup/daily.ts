// The daily backup: the whole database through D1's export API, gzipped and written to R2 under backups/daily/.
// Staging without CF_API_TOKEN does not back up (`stagingSkipsBackup`); anywhere else a missing setting makes it fail.
import type { Env } from "../env";
import { listOf, msg } from "../i18n";
import { Failure } from "../lib/errors";
import { bizDate, sha256Hex } from "../lib/util";

interface ExportResult {
  at_bookmark?: string;
  status?: "active" | "complete" | "error";
  error?: string;
  result?: { signed_url?: string; filename?: string };
}

export interface BackupStats {
  key: string;
  size_bytes: number;
  sha256: string;
}

/** Where the backup of a day (YYYY-MM-DD) is kept in R2. Keys sort by date. */
export const BACKUP_PREFIX = "backups/daily/";
export const backupKey = (date: string) => `${BACKUP_PREFIX}${date}.sql.gz`;

/** What the backup needs: a token allowed to export the database, and which account and database to export. */
const BACKUP_SETTINGS = ["CF_API_TOKEN", "CF_ACCOUNT_ID", "D1_DATABASE_ID"] as const;

/**
 * Whether this is a staging that does not back up: CF_API_TOKEN is its switch (docs/deployment.md, Staging). With the
 * token its owner asked for backups, so another setting missing makes the backup fail, as in production.
 */
export const stagingSkipsBackup = (env: Pick<Env, "ENV_NAME" | "CF_API_TOKEN">): boolean => env.ENV_NAME === "staging" && !env.CF_API_TOKEN;

export async function runDailyBackup(env: Env, f: typeof fetch = fetch, today = bizDate(), pollMs = 2000): Promise<BackupStats> {
  const missing = BACKUP_SETTINGS.filter((k) => !env[k]);
  if (missing.length) throw new Failure(msg("沒有設定 {name}", { name: listOf(missing) }));
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${env.D1_DATABASE_ID}/export`;
  const call = async (body: Record<string, unknown>): Promise<ExportResult> => {
    const res = await f(url, { method: "POST", headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as { success: boolean; errors?: { message: string }[]; result?: ExportResult };
    if (!res.ok || !json.success || !json.result) throw new Failure(msg("D1 匯出 API 失敗：{error}", { error: json.errors?.map((e) => e.message).join("; ") || res.status }));
    return json.result;
  };

  // 開始匯出，然後輪詢到完成（最多約 2 分鐘）。
  let r = await call({ output_format: "polling" });
  for (let i = 0; i < 60 && r.status !== "complete"; i++) {
    if (r.status === "error") throw new Failure(msg("D1 匯出失敗：{error}", { error: r.error ?? "unknown" }));
    await new Promise((ok) => setTimeout(ok, pollMs));
    r = await call({ output_format: "polling", current_bookmark: r.at_bookmark });
  }
  const signed = r.result?.signed_url;
  if (r.status !== "complete" || !signed) throw new Failure("D1 匯出逾時");

  const dump = await f(signed);
  if (!dump.ok || !dump.body) throw new Failure(msg("下載匯出檔失敗：{error}", { error: dump.status }));
  // R2 寫入需要知道長度，所以先壓縮到記憶體。一人公司的帳本壓縮後遠小於 Worker 的記憶體上限。
  const gz = await new Response(dump.body.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  // 空內容壓縮後只有約 20 bytes 的檔頭
  if (gz.byteLength <= 24) throw new Failure("匯出檔是空的");
  const sha256 = await sha256Hex(gz);
  const key = backupKey(today);
  await env.BUCKET.put(key, gz, { httpMetadata: { contentType: "application/gzip" }, customMetadata: { sha256 } });
  return { key, size_bytes: gz.byteLength, sha256 };
}
