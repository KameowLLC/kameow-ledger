export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  /** 「立刻同步」的背景工作（src/sync-workflow.ts） */
  SYNC: Workflow<{ id: string }>;
  COMMAND: Workflow<{ turnId: string; today: string }>;
  BUSINESS_TZ: string;
  AI_MODEL: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  CF_ACCOUNT_ID: string;
  /** The database the daily backup exports. deploy/deploy.mjs fills it in from database_id; not set in development */
  D1_DATABASE_ID?: string;
  MERCURY_API_TOKEN?: string;
  /** 選用：Mercury API 位址，沒設就是正式環境。staging 設成 https://api-sandbox.mercury.com/api/v1 */
  MERCURY_API_BASE?: string;
  /** 選用：環境名稱。設了（例如 "staging"）就在側邊欄顯示標籤，避免和正式環境搞混 */
  ENV_NAME?: string;
  ANTHROPIC_API_KEY?: string;
  /** 選用：改走 Cloudflare AI Gateway 時填它的 Anthropic 端點 */
  ANTHROPIC_BASE_URL?: string;
  /** Optional: needed only when 設定 names OpenAI as the primary AI (分類, 偵測續約, the AI 指令), or a conversation started on it */
  OPENAI_API_KEY?: string;
  /** The OpenAI model; the default is in src/ai/openai.ts */
  OPENAI_MODEL?: string;
  /** Optional: a Cloudflare AI Gateway's OpenAI endpoint, in place of https://api.openai.com/v1 */
  OPENAI_BASE_URL?: string;
  CF_API_TOKEN?: string;
  /**
   * Optional: the Stripe accounts to sync, a JSON list of { name, key, webhookSecret? } with restricted read-only keys
   * (docs/deployment.md, Stripe). Not set: no Stripe.
   */
  STRIPE_ACCOUNTS?: string;
  /** 選用：Mercury webhook 的簽章密鑰（建立 webhook 時 Mercury 回傳一次）。沒設就不收 webhook */
  MERCURY_WEBHOOK_SECRET?: string;
  /** 選用：每日狀態信。send_email 綁定、寄件人（要在已啟用 Email Service 的網域）、收件人 */
  EMAIL?: SendEmail;
  STATUS_EMAIL_FROM?: string;
  STATUS_EMAIL_TO?: string;
  /** The site's address, for the links in mails. deploy/deploy.mjs fills it in from routes; not set in development */
  SITE_URL?: string;
  /** 只給本機開發用（.dev.vars）：設成 "1" 會跳過 Access 驗證 */
  DEV_NO_AUTH?: string;
}
