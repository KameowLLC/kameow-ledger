// Who filed a 交易's 分類, as transactions.classified_by stores it. The encoding is built, read and shown here only.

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

/** What the owner reads as 分類來源 on a 交易's page. */
export function provenanceLabel(by: string | null | undefined): string {
  if (!by) return "還沒分類";
  if (by === classifiedBy.fixed) return "固定對應";
  if (by === classifiedBy.user) return "負責人";
  if (ruleIdOf(by) != null) return "規則";
  if (isAi(by)) return `AI（${by.slice("ai:".length)}）`;
  return by;
}
