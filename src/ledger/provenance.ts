// Who filed a 交易's 分類, as transactions.classified_by stores it. The encoding is built, read and shown here only.
import { said, say } from "../i18n";

/**
 * "fixed" (a 固定對應), "rule:<id>" (a 規則), "ai:<model>" (the AI's suggestion), "user" (the owner filed it); NULL in
 * the column: nobody has.
 */
export type ClassifiedBy = "fixed" | "user" | `rule:${string}` | `ai:${string}`;

export const classifiedBy = {
  fixed: "fixed",
  user: "user",
  rule: (id: string): ClassifiedBy => `rule:${id}`,
  ai: (model: string): ClassifiedBy => `ai:${model}`,
} as const;

/** The 分類 is the AI's suggestion. */
export const isAi = (by: string | null | undefined): boolean => !!by?.startsWith("ai:");

/** SQL condition: the 分類 in column `col` is the AI's (`isAi`). */
export const isAiSql = (col: string) => `${col} LIKE 'ai:%'`;

/** The 規則 that filed it, or null when no 規則 did. */
export const ruleIdOf = (by: string | null | undefined): string | null => (by?.startsWith("rule:") ? by.slice("rule:".length) : null);

type Reason = { ai_reason: string | null; ai_confidence: number | null };
/**
 * Why a 交易 has its 分類: the AI's reason, as the AI wrote it, or the system's own (a deposit that is a Stripe payout), in
 * the language of now. The AI's always comes with a confidence, the system's never does.
 */
export const reasonOf = (t: Reason): string | null => (t.ai_reason && t.ai_confidence == null ? said(t.ai_reason) : t.ai_reason);

/** The same in one line for the owner, which says when it is the AI's. `before`: it is read before the AI is asked for another. */
export const reasonInWords = (t: Reason, { before = false } = {}): string | null =>
  t.ai_reason && t.ai_confidence != null ? say(before ? "目前 AI：{reason}" : "AI：{reason}", { reason: t.ai_reason }) : reasonOf(t);

/** What the owner reads as 分類來源 on a 交易's page. */
export function provenanceLabel(by: string | null | undefined): string {
  if (!by) return say("還沒分類");
  if (by === classifiedBy.fixed) return say("固定對應");
  if (by === classifiedBy.user) return say("負責人##分類來源");
  if (ruleIdOf(by) != null) return say("規則##來源");
  if (isAi(by)) return say("AI（{model}）", { model: by.slice("ai:".length) });
  return by;
}
