// An AI 指令 conversation: the AI it started with, its turns (a message and its answer), their 提案 and its files, as
// stored, and deleted 7 days after its last use. It answers "this turn in its conversation" (`turnInConversation`) for
// the answer (run.ts) and the page, so neither stitches a conversation together itself. Its files are
// src/command/files.ts. The turn lifecycle (start, retry, run) is run.ts's; how a turn's answer reads at a given moment
// (`TURN_RUN`) is here, since every read of a turn needs it.
import { backgroundRun } from "../background-run";
import { getSettings } from "../settings";
import { conversationFiles, deleteFiles, type ConversationFiles, type StoredFile } from "./files";
import { proposalsOf, type ProposalRow } from "./proposals";

/** How many days a conversation is kept after its last use. */
export const RETENTION_DAYS = 7;

export interface Conversation {
  id: string;
  title: string;
  /** The AI it started with, which answers every turn of it (ADR 0008): a provider of src/ai/providers.ts */
  provider: string;
  created_at: string;
  updated_at: string;
}

export interface Turn {
  id: string;
  seq: number;
  user_text: string;
  /** The files attached to this message */
  files: StoredFile[];
  answer: string;
  model: string;
  created_at: string;
  /** running: being answered; done; failed (also an answer that went quiet for too long) */
  status: "running" | "done" | "failed";
  /** How far the answer has got, e.g. 「查交易 → 建立提案」 */
  progress: string | null;
  error: string | null;
  /** The 提案 its answer made, P1 first */
  proposals: ProposalRow[];
}

/**
 * An answer that has not reported (its start, or a tool call) for this long has stopped: its Workflow is gone. The
 * answer runs in one step of at most 15 minutes, so a working one never goes quieter than this; when that step runs
 * out of time just past it, the Workflow still records the real reason (an attempt's failure lands on a quiet row).
 */
export const STALE_TURN_MS = 15 * 60_000;

/** The liveness rule of an answer (background-run.ts): a retry is a new attempt, and the old one's writes miss. */
export const TURN_RUN = backgroundRun("command_turns", {
  quietMs: STALE_TURN_MS,
  quietError: "回答太久沒有結束（背景工作可能中斷了）",
  onEnd: () => ({ set: "progress = NULL" }),
});

const TURN_COLS = "id, seq, user_text, files_json, answer, model, created_at, status, progress, error, attempt, alive_at";
type TurnDb = Omit<Turn, "files" | "proposals"> & { files_json: string; attempt: string | null; alive_at: string | null; conversation_id?: string; api_json?: string; provider?: string };

/** A turn as the owner sees it at `now`: one whose answer has gone quiet has failed (TURN_RUN). */
function toTurn(row: TurnDb, proposals: ProposalRow[], now: number): Turn {
  const { files_json, attempt: _attempt, alive_at: _alive, conversation_id: _conv, api_json: _api, provider: _provider, ...t } = TURN_RUN.seen(row, now);
  return { ...t, files: JSON.parse(files_json), proposals };
}

/** Turns with their 提案. */
const withProposals = (rows: TurnDb[], proposals: ProposalRow[], now: number) => rows.map((t) => toTurn(t, proposals.filter((p) => p.turn_id === t.id), now));

/**
 * The statement that starts a conversation, answered by the primary AI 設定 names now for as long as it lasts: changing
 * the setting affects new conversations only, and nothing is converted (ADR 0008).
 */
export async function newConversation(db: D1Database, c: { id: string; title: string; now: string }): Promise<D1PreparedStatement> {
  const { ai_provider } = await getSettings(db);
  return db.prepare("INSERT INTO command_conversations (id, title, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").bind(c.id, c.title, ai_provider, c.now, c.now);
}

/** The recent conversations, the latest first. */
export async function listConversations(db: D1Database, limit = 30): Promise<Conversation[]> {
  return (await db.prepare("SELECT * FROM command_conversations ORDER BY updated_at DESC LIMIT ?").bind(limit).all<Conversation>()).results;
}

/** A conversation with its turns (and their 提案) and its files. */
export interface LoadedConversation {
  conversation: Conversation;
  turns: Turn[];
  files: ConversationFiles;
}

/** A conversation, its turns and its files, as seen at `now`; null when there is none (or it expired and was deleted). */
export async function loadConversation(db: D1Database, id: string, now = Date.now()): Promise<LoadedConversation | null> {
  const [conversation, rows, proposals] = await Promise.all([
    db.prepare("SELECT * FROM command_conversations WHERE id = ?").bind(id).first<Conversation>(),
    db.prepare(`SELECT ${TURN_COLS} FROM command_turns WHERE conversation_id = ? ORDER BY seq`).bind(id).all<TurnDb>(),
    proposalsOf(db, { conversation: id }),
  ]);
  if (!conversation) return null;
  const turns = withProposals(rows.results, proposals, now);
  return { conversation, turns, files: conversationFiles(turns.flatMap((t) => t.files)) };
}

/** One turn with its 提案, as seen at `now`. */
export async function getTurn(db: D1Database, id: string, now = Date.now()): Promise<(Turn & { conversation_id: string }) | null> {
  const [t, proposals] = await Promise.all([
    db.prepare(`SELECT ${TURN_COLS}, conversation_id FROM command_turns WHERE id = ?`).bind(id).first<TurnDb & { conversation_id: string }>(),
    proposalsOf(db, { turn: id }),
  ]);
  return t ? { ...toTurn(t, proposals, now), conversation_id: t.conversation_id } : null;
}

/** A turn as its conversation has it, at a moment: what answering it, retrying it or showing it needs. */
export interface TurnInConversation {
  conversationId: string;
  /** The AI the conversation started with, which answers this turn too */
  provider: string;
  turn: Turn;
  /** The turns before it, the first one first */
  earlier: Turn[];
  /** It is the conversation's last turn (only the last one can be retried) */
  last: boolean;
  /** The 提案 so far: those of the earlier turns, P1 first */
  proposals: ProposalRow[];
  /** The conversation's files up to this turn's own, by number */
  files: ConversationFiles;
  /**
   * With `history`: the messages of the earlier turns that were answered, as they were, to send again (a failed turn has
   * no answer, and sending its question alone would break the conversation). Otherwise empty.
   */
  history: unknown[];
}

/**
 * Turn `id` in its conversation, as seen at `now`: two reads, the conversation's turns and its 提案, whatever its
 * length. `history` also reads the messages to send again, which only the answer needs.
 */
export async function turnInConversation(db: D1Database, id: string, opts: { now?: number; history?: boolean } = {}): Promise<TurnInConversation | null> {
  const ofTurn = "(SELECT conversation_id FROM command_turns WHERE id = ?)";
  const provider = "(SELECT c.provider FROM command_conversations c WHERE c.id = command_turns.conversation_id) AS provider";
  const [rows, proposals] = await Promise.all([
    db
      .prepare(`SELECT ${TURN_COLS}, conversation_id, ${provider}${opts.history ? ", api_json" : ""} FROM command_turns WHERE conversation_id = ${ofTurn} ORDER BY seq`)
      .bind(id)
      .all<TurnDb & { conversation_id: string; provider: string }>(),
    proposalsOf(db, { conversationOfTurn: id }),
  ]);
  const at = rows.results.findIndex((t) => t.id === id);
  if (at < 0) return null;
  const turns = withProposals(rows.results, proposals, opts.now ?? Date.now());
  const earlier = turns.slice(0, at);
  return {
    conversationId: rows.results[at].conversation_id,
    provider: rows.results[at].provider,
    turn: turns[at],
    earlier,
    last: at === turns.length - 1,
    proposals: earlier.flatMap((t) => t.proposals),
    files: conversationFiles(turns.slice(0, at + 1).flatMap((t) => t.files)),
    history: opts.history ? rows.results.slice(0, at).flatMap((t) => (t.status === "done" ? JSON.parse(t.api_json ?? "[]") : [])) : [],
  };
}

// ---- Deleting ----

async function deleteConversations(db: D1Database, bucket: R2Bucket, ids: string[]): Promise<number> {
  let files = 0;
  for (const id of ids) {
    await db.batch([
      db.prepare("DELETE FROM command_proposals WHERE conversation_id = ?").bind(id),
      db.prepare("DELETE FROM command_turns WHERE conversation_id = ?").bind(id),
      db.prepare("DELETE FROM command_conversations WHERE id = ?").bind(id),
    ]);
    files += await deleteFiles(bucket, id);
  }
  return files;
}

/** The owner deletes a conversation on the page (what was recorded, and the files kept as 收據, stay). */
export async function deleteConversation(db: D1Database, bucket: R2Bucket, id: string): Promise<void> {
  await deleteConversations(db, bucket, [id]);
}

/** The daily job: deletes the conversations last used more than RETENTION_DAYS ago, with their files. */
export async function purgeConversations(db: D1Database, bucket: R2Bucket, now = new Date()): Promise<{ deleted: number; files: number }> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86400_000).toISOString();
  const { results } = await db.prepare("SELECT id FROM command_conversations WHERE updated_at < ?").bind(cutoff).all<{ id: string }>();
  const files = await deleteConversations(db, bucket, results.map((r) => r.id));
  return { deleted: results.length, files };
}
