/** 使用者可以理解、可以直接顯示的錯誤。status 是回給網頁的 HTTP 狀態碼。 */
export class LedgerError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 = 400) {
    super(message);
  }
}

/** One refusal that says all of `problems`, with the status of the first; null when there is none. */
export function allOf(problems: (LedgerError | null | undefined)[]): LedgerError | null {
  const all = problems.filter((p) => p != null);
  return all.length > 1 ? new LedgerError(all.map((p) => p.message).join("；"), all[0].status) : (all[0] ?? null);
}

/**
 * A write decided on a state that changed before it landed (another tab, the sync, the AI): nothing was written, and
 * the owner looks again. `what`: the thing, as the sentence starts (這筆交易, 規則…). `changes`: what changed, where the
 * caller knows it.
 */
export const changedMeanwhile = (what: string, changes: string[] = []) =>
  new LedgerError(`${what}剛剛有變動${changes.length ? `（${changes.join("；")}）` : ""}，沒有寫入，請重新整理再看一次`, 409);

/** How many causes `forLog` follows. */
const MAX_CAUSES = 3;

/**
 * A caught error as the Cloudflare logs get it: its kind and the code's own lines from its stack, then the same for what
 * caused it. Never its message, which can name a payee, an amount or a day (a 交易 the sync cannot record, say): the
 * logs are outside the ledger. Whoever needs the message reads it where it is kept (the 紀錄 page, the 警示, the message
 * of the AI 指令 that failed).
 */
export function forLog(e: unknown, causes = MAX_CAUSES): string {
  if (!(e instanceof Error)) return typeof e;
  const kind = e.name === "Error" ? e.constructor.name : e.name;
  // A stack begins with the message the error was made with, which can have lines like the code's own: only what comes
  // after it counts, and nothing when it is not there (the message was changed since)
  const stack = e.stack ?? "";
  const at = stack.indexOf(e.message);
  const lines = at < 0 ? [] : stack.slice(at + e.message.length).split("\n").filter((l) => /^\s+at /.test(l));
  const cause = e.cause !== undefined && causes > 0 ? [`caused by ${forLog(e.cause, causes - 1)}`] : [];
  return [kind, ...lines, ...cause].join("\n");
}
