// The settings: what each one is and its default, reading them, the settings page's form, and the only way to save
// them (its rules, its audit entry, and what a change sets off).
import { z } from "zod";
import { checkDeadlines } from "./deadlines";
import { DAY, checkbox, str, type Form } from "./lib/form";
import { LedgerError } from "./lib/errors";
import { AI_PROVIDERS, type AiProvider } from "./ai/providers";
import { nowIso, parseDollars } from "./lib/util";
import { CHANGED_SQL, auditEntry, commitChange, type Actor } from "./lib/audit";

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

/** At most this many owner names (the 分類 uses them to recognise 股東往來) */
export const MAX_OWNER_NAMES = 20;

/** The settings page's form. A checkbox not sent leaves its setting alone. A bad value throws LedgerError or ZodError (400). */
export function settingsFromForm(b: Form): Partial<Settings> {
  const large = parseDollars(str(b.large_amount));
  if (large == null || large <= 0) throw new LedgerError("大額門檻格式不對");
  const v = z
    .object({
      confidence_threshold: z.coerce.number().min(0).max(1), ai_trust_min_confirmed: z.coerce.number().int().min(0).max(20),
      formation_date: z.union([z.literal(""), DAY]), reminder_days: z.coerce.number().int().min(7).max(120),
      email_mode: z.enum(["attention", "daily", "off"]), theme: z.enum(["system", "light", "dark"]),
      company_name: z.string().max(100),
    })
    .parse({
      theme: str(b.theme) || "system", company_name: str(b.company_name), confidence_threshold: str(b.confidence_threshold),
      ai_trust_min_confirmed: str(b.ai_trust_min_confirmed), formation_date: str(b.formation_date), reminder_days: str(b.reminder_days) || "30",
      email_mode: str(b.email_mode) || "attention",
    });
  return {
    ...v,
    owner_names: str(b.owner_names).split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    large_amount_cents: large,
    reminder_email: checkbox(b.reminder_email),
    archive_email: checkbox(b.archive_email),
    // Like a checkbox: a form without the field leaves the choice alone
    ai_provider: str(b.ai_provider) ? z.enum(AI_PROVIDERS).parse(str(b.ai_provider)) : undefined,
    backup_email: checkbox(b.backup_email),
  };
}

/**
 * Saves the settings: the only way they are written. The formation date cannot be in the future, and at most 20 owner
 * names are kept. Only the fields that changed are written (a field left undefined is not touched; an array changes
 * when its contents do), in one batch with an audit entry that lists just those fields; nothing changed, nothing is
 * written. Written only if those fields are still as they were read: one saved meanwhile (another tab) is refused
 * (409) with nothing written. The formation date and the reminder days decide the 提醒事項 and their 警示, so a change
 * brings them in line as of today. Returns the fields that changed.
 */
export async function saveSettings(db: D1Database, patch: Partial<Settings>, { today, actor = "user" }: { today: string; actor?: Actor }): Promise<(keyof Settings)[]> {
  if (patch.formation_date && patch.formation_date > today) throw new LedgerError("成立日不能是未來");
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
  await commitChange(db, { entity: "settings", statements, changed: (results) => (results[statements.length - 1]?.meta.changes ?? 0) > 0 }, { refuseMeanwhile: true });
  await checkDeadlines(db, today);
  return changed;
}
