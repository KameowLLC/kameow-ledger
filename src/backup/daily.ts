// The daily backup: the whole database through D1's export API, gzipped and written to R2 under backups/daily/.
// Staging without its backup settings does not back up (`stagingSkipsBackup`); production with one missing fails.
import type { Env } from "../env";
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
type BackupEnv = Pick<Env, (typeof BACKUP_SETTINGS)[number] | "ENV_NAME">;

/** The backup settings this environment has not set, by name. */
export const missingBackupSettings = (env: BackupEnv): string[] => BACKUP_SETTINGS.filter((k) => !env[k]);

/**
 * Staging does not back up unless every backup setting is set (docs/deployment.md, Staging): the settings it lacks, or null when
 * this environment backs up. Only staging skips: production with a setting missing still runs, and its backup fails.
 */
export function stagingSkipsBackup(env: BackupEnv): string[] | null {
  if (env.ENV_NAME !== "staging") return null;
  const missing = missingBackupSettings(env);
  return missing.length ? missing : null;
}

export async function runDailyBackup(env: Env, f: typeof fetch = fetch, today = bizDate(), pollMs = 2000): Promise<BackupStats> {
  const missing = missingBackupSettings(env);
  if (missing.length) throw new Error(`沒有設定 ${missing.join("、")}`);
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${env.D1_DATABASE_ID}/export`;
  const call = async (body: Record<string, unknown>): Promise<ExportResult> => {
    const res = await f(url, { method: "POST", headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as { success: boolean; errors?: { message: string }[]; result?: ExportResult };
    if (!res.ok || !json.success || !json.result) throw new Error(`D1 匯出 API 失敗：${json.errors?.map((e) => e.message).join("; ") || res.status}`);
    return json.result;
  };

  // 開始匯出，然後輪詢到完成（最多約 2 分鐘）。
  let r = await call({ output_format: "polling" });
  for (let i = 0; i < 60 && r.status !== "complete"; i++) {
    if (r.status === "error") throw new Error(`D1 匯出失敗：${r.error ?? "unknown"}`);
    await new Promise((ok) => setTimeout(ok, pollMs));
    r = await call({ output_format: "polling", current_bookmark: r.at_bookmark });
  }
  const signed = r.result?.signed_url;
  if (r.status !== "complete" || !signed) throw new Error("D1 匯出逾時");

  const dump = await f(signed);
  if (!dump.ok || !dump.body) throw new Error(`下載匯出檔失敗：${dump.status}`);
  // R2 寫入需要知道長度，所以先壓縮到記憶體。一人公司的帳本壓縮後遠小於 Worker 的記憶體上限。
  const gz = await new Response(dump.body.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  // 空內容壓縮後只有約 20 bytes 的檔頭
  if (gz.byteLength <= 24) throw new Error("匯出檔是空的");
  const sha256 = await sha256Hex(gz);
  const key = backupKey(today);
  await env.BUCKET.put(key, gz, { httpMetadata: { contentType: "application/gzip" }, customMetadata: { sha256 } });
  return { key, size_bytes: gz.byteLength, sha256 };
}
