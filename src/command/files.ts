// The files attached in an AI 指令 conversation. They are numbered from 1 in the order they were attached (the AI and a
// 提案 name one by its number), stored in R2 under command-uploads/<conversation>/<file>.<ext>, listed with the turn
// that brought them (command_turns.files_json), served back at /command/files/<conversation>/<file>.<ext>, and deleted
// with their conversation. Only this module knows that layout. It is the conversation's (src/command/conversation.ts),
// kept apart so a 提案 (src/command/proposals.ts) can ask for "file n" while the conversation reads its 提案.
// The files themselves were checked when attached (src/lib/upload.ts); the R2 key is always built here.
import { LedgerError } from "../lib/errors";
import { UPLOAD_EXTENSIONS, type Upload } from "../lib/upload";
import { sha256Hex, ulid } from "../lib/util";

/** A file of the conversation. `index`: its number in the conversation, from 1. */
export interface StoredFile {
  index: number;
  name: string;
  type: string;
  size: number;
  key: string;
  /**
   * Its content's sha256, recorded when it was attached: a 收據 提案 tells by it whether the 交易 already has the file.
   * None on files attached before it was recorded.
   */
  sha256?: string;
}

/** Where a conversation's files are in R2: command-uploads/<conversation id>/<file id>.<ext>. */
export const UPLOAD_PREFIX = "command-uploads/";
const ID = "[0-9A-HJKMNP-TV-Z]{26}";
const CONVERSATION = new RegExp(`^${ID}$`);
const NAME = new RegExp(`^${ID}\\.(${UPLOAD_EXTENSIONS.join("|")})$`);

/** A conversation's files, by number. */
export interface ConversationFiles {
  /** Every file, number 1 first */
  readonly all: readonly StoredFile[];
  /** File number `index`; null when the conversation has none by that number */
  at(index: number): StoredFile | null;
}

export function conversationFiles(all: readonly StoredFile[]): ConversationFiles {
  return { all, at: (index) => all.find((f) => f.index === index) ?? null };
}

/**
 * Stores a batch of uploads (already checked, `checkUploads`) in the conversation's folder, numbered on from its files
 * so far. Returns the batch, to be listed with its turn.
 */
export async function storeFiles(bucket: R2Bucket, conversationId: string, uploads: Upload[], after: ConversationFiles): Promise<StoredFile[]> {
  const stored: StoredFile[] = [];
  for (const [i, f] of uploads.entries()) {
    const key = `${UPLOAD_PREFIX}${conversationId}/${ulid()}.${f.kind.ext}`;
    await bucket.put(key, f.data, { httpMetadata: { contentType: f.kind.type }, customMetadata: { filename: f.name } });
    const sha256 = await sha256Hex(await f.data.arrayBuffer());
    stored.push({ index: after.all.length + i + 1, name: f.name, type: f.kind.type, size: f.data.size, key, sha256 });
  }
  return stored;
}

/** Where the page serves a file: /command/files/<conversation>/<file>.<ext>, the two parts `openFile` takes. */
export const fileUrl = (f: Pick<StoredFile, "key">) => "/command/files/" + f.key.slice(UPLOAD_PREFIX.length);

/** The file a `fileUrl` names, while its conversation exists; 404 for any other name. */
export async function openFile(db: D1Database, bucket: R2Bucket, conversationId: string, name: string): Promise<R2ObjectBody> {
  if (!CONVERSATION.test(conversationId) || !NAME.test(name)) throw new LedgerError("找不到這個檔案", 404);
  const conv = await db.prepare("SELECT 1 FROM command_conversations WHERE id = ?").bind(conversationId).first();
  const obj = conv ? await bucket.get(`${UPLOAD_PREFIX}${conversationId}/${name}`) : null;
  if (!obj) throw new LedgerError("檔案已經過期或不存在", 404);
  return obj;
}

/** A conversation's files, as listed with the turns they came with: one read. */
export async function filesOf(db: D1Database, conversationId: string): Promise<ConversationFiles> {
  const { results } = await db.prepare("SELECT files_json FROM command_turns WHERE conversation_id = ? ORDER BY seq").bind(conversationId).all<{ files_json: string }>();
  return conversationFiles(results.flatMap((r) => JSON.parse(r.files_json) as StoredFile[]));
}

/** Deletes every file of a conversation from R2; how many there were. */
export async function deleteFiles(bucket: R2Bucket, conversationId: string): Promise<number> {
  let n = 0;
  let cursor: string | undefined;
  do {
    const list = await bucket.list({ prefix: `${UPLOAD_PREFIX}${conversationId}/`, cursor });
    if (list.objects.length) await bucket.delete(list.objects.map((o) => o.key));
    n += list.objects.length;
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  return n;
}
