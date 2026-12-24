// The settings: what each one is and its default, reading them, the settings page's form, and the only way to save
// them (its rules, its audit entry, and what a change sets off).
import { checkDeadlines } from "./deadlines";
import { checkbox, choiceField, dayField, moneyField, numberField, readSent, str, textField, type Form, type FormField } from "./lib/form";
import { AI_PROVIDERS, type AiProvider } from "./ai/providers";
import { LANGS, inLang, msg, type Lang } from "./i18n";
import { EMAIL_MODE_LABEL, THEME_LABEL } from "./labels";
import { nowIso } from "./lib/util";
import { CHANGED_SQL, auditEntry, commitChange, type Actor, type DecidedOn } from "./lib/audit";

export interface Settings {
  /**
   * On 待確認, an AI 分類 whose confidence is below this (0–1) is marked 「AI 沒把握」 and listed first. No AI 分類
   * passes on its own, however sure (docs/adr/0009-ai-suggests-owner-confirms.md).
   */
  confidence_threshold: number;
  large_amount_cents: number;
  /**
   * On 待確認, 「這個對象以後都這樣分」 starts checked when the owner confirmed the card's 分類 for its payee at least
   * this many times. The name is from when it let an AI 分類 pass on its own.
   */
  ai_trust_min_confirmed: number;
  owner_names: string[];
  /** The company's formation date (YYYY-MM-DD), from which the Form 5472 and Wyoming annual report deadlines follow; "" = not filled in */
  formation_date: string;
  /** How many days before a deadline the reminders start */
  reminder_days: number;
  /** The daily status email: attention = only with 警示 (always on Mondays), daily = every day, off = never */
  email_mode: "attention" | "daily" | "off";
  /** The company name, at the top of the sidebar; "" = Ledger Book */
  company_name: string;
  /** Appearance: system = follow the system, light, dark */
  theme: Theme;
  /** The language of the pages, the mails and what an AI writes for the owner (src/i18n.ts); the switch in the sidebar */
  language: Lang;
  /** Send a separate email when a 提醒事項 is coming due */
  reminder_email: boolean;
  /** Send the archive email (the month's profit and loss and 交易 CSV) on closing a month */
  archive_email: boolean;
  /** The primary AI: who answers 分類 and each new AI 指令 conversation, 偵測續約 included (ADR 0002, ADR 0008) */
  ai_provider: AiProvider;
  /** Mail the week's latest daily backup (the whole database) once a week */
  backup_email: boolean;
}

export type Theme = "system" | "light" | "dark";

export const APP_NAME = "Ledger Book";
/** The name on pages and in emails: the company name, or Ledger Book when it is empty. */
export const orgName = (s: Pick<Settings, "company_name">) => s.company_name.trim() || APP_NAME;

export const DEFAULT_SETTINGS: Settings = {
  confidence_threshold: 0.85,
  large_amount_cents: 500000,
  ai_trust_min_confirmed: 2,
  owner_names: [],
  formation_date: "",
  reminder_days: 30,
  email_mode: "attention",
  company_name: "",
  theme: "system",
  language: "zh-Hant",
  reminder_email: true,
  archive_email: true,
  ai_provider: "claude",
  backup_email: true,
};

/** The saved settings as stored, by key (a setting never saved has no row). */
async function storedSettings(db: D1Database): Promise<Map<string, string>> {
  const { results } = await db.prepare("SELECT key, value_json FROM settings").all<{ key: string; value_json: string }>();
  return new Map(results.map((r) => [r.key, r.value_json]));
}

/** Every setting, from its stored value: the saved value, or the default for one never saved. */
const settingsOf = (stored: Map<string, string>): Settings => {
  const s: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const [k, v] of stored) if (k in DEFAULT_SETTINGS) s[k] = JSON.parse(v);
  return s as unknown as Settings;
};

/** Every setting: the saved value, or the default for one never saved. */
export const getSettings = async (db: D1Database): Promise<Settings> => settingsOf(await storedSettings(db));

/**
 * Runs `fn` in the owner's language, for what no request of theirs starts: the daily schedule, a step of a Workflow, a
 * webhook. What the program writes into the books (a 調整's description) and what it asks an AI for are in it.
 */
export const inOwnersLang = async <T>(db: D1Database, fn: () => Promise<T>): Promise<T> => inLang((await getSettings(db)).language, fn);

/** What the 設定 page's form decides on (`shown`): every setting it has. The language is switched beside it, not in it. */
export const settingsShown = ({ language: _, ...s }: Settings) => s;

/** At most this many owner names (the 分類 uses them to recognise 股東往來) */
export const MAX_OWNER_NAMES = 20;

/** Each field of the settings page's form but its checkboxes, by name. A number has no meaning for "left empty", so that is refused. */
export const SETTING_FIELDS = {
  company_name: textField("公司名稱", 100),
  theme: choiceField("外觀", Object.keys(THEME_LABEL) as Theme[]),
  language: choiceField<Lang>("語言", Object.keys(LANGS) as Lang[]),
  formation_date: dayField("公司成立日", { empty: "", past: true }),
  owner_names: { label: msg("你的姓名和個人帳戶名稱"), read: (v) => str(v).split(/\r?\n/).map((s) => s.trim()).filter(Boolean) } as FormField<string[]>,
  ai_provider: choiceField<AiProvider>("AI 分類、偵測續約和 AI 指令用哪一家的 AI", AI_PROVIDERS),
  large_amount: moneyField("大額門檻"),
  confidence_threshold: numberField("AI 信心度門檻", { min: 0, max: 1, integer: false }),
  ai_trust_min_confirmed: numberField("確認幾筆後預先勾選「這個對象以後都這樣分」", { min: 0, max: 20 }),
  reminder_days: numberField("到期前幾天開始提醒", { min: 7, max: 120 }),
  email_mode: choiceField("每日狀態信", Object.keys(EMAIL_MODE_LABEL) as Settings["email_mode"][]),
};

/** The settings page's form. A field not sent leaves its setting alone; a value a field cannot take throws LedgerError. */
export function settingsFromForm(b: Form): Partial<Settings> {
  const { large_amount, ...v } = readSent(b, SETTING_FIELDS);
  return { ...v, large_amount_cents: large_amount, reminder_email: checkbox(b.reminder_email), archive_email: checkbox(b.archive_email), backup_email: checkbox(b.backup_email) };
}

/**
 * Saves the settings: the only way they are written. The formation date cannot be in the future, and at most 20 owner
 * names are kept. Only the fields that changed are written (a field left undefined is not touched; an array changes
 * when its contents do), in one batch with an audit entry that lists just those fields; nothing changed, nothing is
 * written. Written only if those fields are still as they were read: one saved meanwhile (another tab) is refused
 * (409) with nothing written, and so is a page that showed other settings than there are now (`decidedOn`). The
 * formation date and the reminder days decide the 提醒事項 and their 警示, so a change brings them in line as of today.
 * Returns the fields that changed.
 */
export async function saveSettings(db: D1Database, patch: Partial<Settings>, { today, actor = "user", decidedOn }: { today: string; actor?: Actor; decidedOn?: DecidedOn }): Promise<(keyof Settings)[]> {
  const problem = SETTING_FIELDS.formation_date.problem(patch.formation_date ?? "", today);
  if (problem) throw problem;
  const clean = patch.owner_names ? { ...patch, owner_names: patch.owner_names.slice(0, MAX_OWNER_NAMES) } : patch;
  const stored = await storedSettings(db);
  const before = settingsOf(stored);
  const changed = (Object.keys(clean) as (keyof Settings)[]).filter((k) => k in DEFAULT_SETTINGS && clean[k] !== undefined && JSON.stringify(clean[k]) !== JSON.stringify(before[k]));
  if (!changed.length) return [];
  const now = nowIso();
  const pick = (s: Partial<Settings>) => Object.fromEntries(changed.map((k) => [k, s[k]]));
  // The audit entry holds the fields as read (each stored value, or no row); each field's write follows only the
  // statement before it (CHANGED_SQL), so all are written or none
  const asRead = changed.map(() => "(SELECT value_json FROM settings WHERE key = ?) IS ?").join(" AND ");
  const statements = [
    auditEntry(db, { actor, action: "update", entity: "settings", id: "settings", before: pick(before), after: pick(clean) }, { sql: asRead, binds: changed.flatMap((k) => [k, stored.get(k) ?? null]) }),
    ...changed.map((k) =>
      db
        .prepare(
          `INSERT INTO settings (key, value_json, updated_at) SELECT ?, ?, ? WHERE ${CHANGED_SQL}
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .bind(k, JSON.stringify(clean[k]), now),
    ),
  ];
  await commitChange(db, { entity: "settings", statements, changed: (results) => (results[statements.length - 1]?.meta.changes ?? 0) > 0, now: { ...before } }, { refuseMeanwhile: true, decidedOn });
  await checkDeadlines(db, today);
  return changed;
}
