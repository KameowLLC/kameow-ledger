// The 設定 page: the settings form in four groups (公司, AI, 待確認, 提醒與寄信), each setting a short label with its
// explanation under it, which AI keys are missing, and the status email's test send.
import type { Child, FC } from "hono/jsx";
import { aiReadiness, type AiReadiness } from "../ai";
import { URGENT_DAYS } from "../deadlines";
import { emailConfigured, mailResultText } from "../email";
import type { Env } from "../env";
import { bizDate, fmtDollars } from "../lib/util";
import { SETTING_FIELDS as F, getSettings, saveSettings, settingsFromForm, type Settings } from "../settings";
import { sendStatusEmail } from "../status-email";
import { Reason, Send } from "../views/send";
import { PageHead, Tabs } from "../views/ui";
import { page, pageRoutes } from "./page";

export interface SettingsPage {
  settings: Settings;
  /** The providers offered as the primary AI, their models and the key that is missing, as src/ai.ts answers */
  ai: AiReadiness;
  /** Where the status email goes, when email is set up */
  mail: { to?: string; from?: string } | null;
}

export async function loadSettingsPage(env: Env): Promise<SettingsPage> {
  const s = await getSettings(env.DB);
  return {
    settings: s,
    ai: aiReadiness(env, s.ai_provider),
    mail: emailConfigured(env) ? { to: env.STATUS_EMAIL_TO, from: env.STATUS_EMAIL_FROM } : null,
  };
}

/** The groups of the form, in order: [id, name]. The row of links under the page head jumps to each. */
const SECTIONS = [["settings-company", "公司"], ["settings-ai", "AI"], ["settings-review", "待確認"], ["settings-mail", "提醒與寄信"]] as const;

/**
 * One setting: its short label and, under it, what it does (the control names that text with aria-describedby); the
 * control beside them. The label's text alone is the control's name, as with Field.
 */
const Setting: FC<{ label: string; id: string; help?: string; children?: Child }> = ({ label, id, help, children }) => (
  <div class="setting">
    <div class="setting-text"><label for={id}>{label}</label>{help && <div class="small muted" id={`${id}-help`}>{help}</div>}</div>
    <div class="setting-control">{children}</div>
  </div>
);

export const SettingsView: FC<SettingsPage> = ({ settings: s, ai, mail }) => (
  <>
    <PageHead title="設定" sub="改完按「儲存」；每一項改動都會記在紀錄頁。" />
    <Tabs label="設定的段落" items={SECTIONS.map(([id, name]): [string, string, boolean] => [`#${id}`, name, false])} />
    <Send to="/settings" class="settings">
      <section class="panel settings-group" id="settings-company"><h2>公司</h2><p class="small muted">顯示在畫面上的名稱，和算報稅期限用的日期。</p>
        <Setting label={F.company_name.label} id="settings-company_name" help="顯示在側邊欄左上角，空白就顯示 Ledger Book"><input id="settings-company_name" type="text" name="company_name" value={s.company_name} {...F.company_name.input} placeholder="例如 Example LLC" aria-describedby="settings-company_name-help" /></Setting>
        <Setting label={F.theme.label} id="settings-theme">
          <select id="settings-theme" name="theme">
            <option value="system" selected={s.theme === "system"}>跟著系統</option>
            <option value="light" selected={s.theme === "light"}>淺色</option>
            <option value="dark" selected={s.theme === "dark"}>深色</option>
          </select>
        </Setting>
        <Setting label={F.formation_date.label} id="settings-formation_date" help="州政府核准設立的日期，用來算 Form 5472 和懷俄明州年報的期限"><input id="settings-formation_date" type="date" name="formation_date" value={s.formation_date} aria-describedby="settings-formation_date-help" /></Setting>
        <Setting label={F.owner_names.label} id="settings-owner_names" help="一行一個。對象符合的交易一律送待確認，因為很可能是注資或提領">
          <textarea id="settings-owner_names" name="owner_names" rows={3} aria-describedby="settings-owner_names-help">{s.owner_names.join("\n")}</textarea>
        </Setting>
      </section>
      <section class="panel settings-group" id="settings-ai"><h2>AI</h2><p class="small muted">AI 分類、偵測續約和 AI 指令用哪一家。</p>
        <Setting label={F.ai_provider.label} id="settings-ai_provider" help="已經開始的 AI 指令對話繼續用原本那一家">
          <select id="settings-ai_provider" name="ai_provider" aria-describedby="settings-ai_provider-help">
            {ai.providers.map((p) => <option value={p.id} selected={s.ai_provider === p.id}>{p.label}</option>)}
          </select>
        </Setting>
        {ai.primaryKeyMissing && (
          <div class="alert error"><span>沒有設定 {ai.primaryKeyMissing}：AI 分類、偵測續約和 AI 指令會失敗（分類失敗時交易留在待確認，並記一筆警示）。設定方式見 docs/usage.md 的「AI settings」。</span></div>
        )}
      </section>
      <section class="panel settings-group" id="settings-review"><h2>待確認</h2><p class="small muted">哪些交易要特別標出來，哪些可以預先勾選。</p>
        <Setting label={`${F.large_amount.label}（美元）`} id="settings-large_amount" help="達到這個金額一律送待確認"><input id="settings-large_amount" type="text" name="large_amount" value={fmtDollars(s.large_amount_cents)} inputmode="decimal" required aria-describedby="settings-large_amount-help" /></Setting>
        <Setting label={`${F.confidence_threshold.label}（${F.confidence_threshold.min} 到 ${F.confidence_threshold.max}）`} id="settings-confidence_threshold" help="AI 的分類一律等你確認；信心度低於這個的，待確認頁標成「AI 沒把握」，排在最前面"><input id="settings-confidence_threshold" name="confidence_threshold" value={String(s.confidence_threshold)} {...F.confidence_threshold.input} aria-describedby="settings-confidence_threshold-help" /></Setting>
        <Setting label={F.ai_trust_min_confirmed.label} id="settings-ai_trust_min_confirmed" help="同一個對象有這麼多筆你確認過、分類相同的交易時，待確認頁預先勾選（0 表示不預先勾選）"><input id="settings-ai_trust_min_confirmed" name="ai_trust_min_confirmed" value={String(s.ai_trust_min_confirmed)} {...F.ai_trust_min_confirmed.input} aria-describedby="settings-ai_trust_min_confirmed-help" /></Setting>
      </section>
      <section class="panel settings-group" id="settings-mail"><h2>提醒與寄信</h2><p class="small muted">什麼時候提醒，寄哪些信。</p>
        <Setting label={F.reminder_days.label} id="settings-reminder_days" help="每月重複的事項固定只在最後 7 天提醒"><input id="settings-reminder_days" name="reminder_days" value={String(s.reminder_days)} {...F.reminder_days.input} aria-describedby="settings-reminder_days-help" /></Setting>
        <Setting label={F.email_mode.label} id="settings-email_mode">
          <select id="settings-email_mode" name="email_mode">
            <option value="attention" selected={s.email_mode === "attention"}>有事要處理才寄（每週一一定寄一封）</option>
            <option value="daily" selected={s.email_mode === "daily"}>每天寄</option>
            <option value="off" selected={s.email_mode === "off"}>不寄</option>
          </select>
        </Setting>
        <div class="setting check">
          <input type="hidden" name="reminder_email" value="0" />
          <label><input type="checkbox" name="reminder_email" value="1" checked={s.reminder_email} /> 提醒事項快到期時另外寄通知信（進入提醒期、剩 {URGENT_DAYS} 天、逾期時各寄一次，逾期沒處理每週再寄）</label>
        </div>
        <div class="setting check">
          <input type="hidden" name="archive_email" value="0" />
          <label><input type="checkbox" name="archive_email" value="1" checked={s.archive_email} /> 關帳時寄封存信（當月損益和交易 CSV；關 12 月時附整年的損益和股東往來）</label>
        </div>
        <div class="setting check">
          <input type="hidden" name="backup_email" value="0" />
          <label><input type="checkbox" name="backup_email" value="1" checked={s.backup_email} /> 每週寄一次資料庫備份（這週最新的每日備份，整個帳本的壓縮檔；太大寄不出去時改寄說明，檔案留在 R2）</label>
        </div>
      </section>
      <div class="settings-save"><Reason /><button type="submit">儲存</button></div>
    </Send>
    <h2>狀態信</h2>
    <div class="panel">
      {mail ? (
        <div class="row">
          <span class="grow small">寄給 {mail.to}（寄件人 {mail.from}），每天排程跑完後寄。</span>
          <Send to="/settings/test-email" into="#test-email"><button class="ghost" type="submit">寄一封測試信</button></Send>
        </div>
      ) : (
        <p class="small muted">還沒設定寄信，設定方式見 docs/deployment.md 的「Mail」。</p>
      )}
      <div id="test-email" class="small"></div>
    </div>

    <p class="small muted">帳戶列表在<a href="/accounts">帳戶</a>頁，餘額核對在<a href="/reconciliation">對帳</a>頁。</p>
    <p class="small muted">AI 模型：{ai.providers.map((p) => `${p.name} 用 ${p.model}`).join("、")}（在 wrangler.jsonc 的 {ai.providers.map((p) => p.modelVar).join("、")} 修改）。畫面上的日期一律是懷俄明州時間（MT）。</p>
  </>
);

export const settingsRoutes = pageRoutes();

settingsRoutes.get("/settings", async (c) => page(c, "設定", <SettingsView {...await loadSettingsPage(c.env)} />));

settingsRoutes.post("/settings", async (c) => {
  await saveSettings(c.env.DB, settingsFromForm(await c.req.parseBody()), { today: bizDate() });
  return c.redirect("/settings", 303);
});

settingsRoutes.post("/settings/test-email", async (c) => {
  try {
    const r = await sendStatusEmail(c.env, bizDate(), true);
    return c.html(<span class={r.sent ? "" : "neg"}>{mailResultText(r)}</span>);
  } catch (e) {
    return c.html(<span class="neg">寄信失敗：{e instanceof Error ? e.message : String(e)}</span>);
  }
});
