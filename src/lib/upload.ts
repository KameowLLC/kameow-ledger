// A file the owner uploads (a 收據 on a 交易, or a file attached to an AI 指令), and what each accepted type allows.
// The type is detected from the content, never taken from the name or the type the browser claims. A batch is checked
// whole before anything is stored: a caller gets every file back checked, or an error naming the first refused one.
// What belongs to where a file goes stays with the caller: 收據 keep the count limit, the duplicate check and the audit
// entry; the AI 指令 keeps the file index and its R2 folder.
import { listOf, msg, say } from "../i18n";
import { LedgerError } from "./errors";

/** What a file of one accepted type allows. */
export interface FileKind {
  /** The type detected from the content: the type the file is stored and served with */
  type: string;
  /** The extension of its R2 key */
  ext: string;
  /** What a page calls it where it is not previewed, in the language of now */
  label: string;
  /** Shown as a picture on a page */
  preview: boolean;
  /** How the AI reads it: as an image, as a PDF document, or not at all (it is told the file's name only) */
  ai: "image" | "document" | null;
}

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** The accepted types, each with the test of its first bytes. Adding a type, or letting the AI read one, is one line. */
const KINDS: (FileKind & { is: (head: Uint8Array) => boolean })[] = [
  { type: "image/jpeg", ext: "jpg", label: "JPEG", preview: true, ai: "image", is: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/png", ext: "png", label: "PNG", preview: true, ai: "image", is: (b) => b[0] === 0x89 && ascii(b, 1, 4) === "PNG" },
  { type: "image/webp", ext: "webp", label: "WebP", preview: true, ai: "image", is: (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP" },
  // Browsers other than Safari cannot show a HEIC, and Claude cannot read one
  {
    type: "image/heic", ext: "heic", label: "HEIC", preview: false, ai: null,
    is: (b) => ascii(b, 4, 8) === "ftyp" && ["heic", "heix", "mif1", "msf1", "heim", "heis"].includes(ascii(b, 8, 12)),
  },
  { type: "application/pdf", ext: "pdf", label: "PDF", preview: false, ai: "document", is: (b) => ascii(b, 0, 5) === "%PDF-" },
];

const kinds: FileKind[] = KINDS.map(({ is: _is, ...k }) => k);

/** What a file of this type allows. A type that is not accepted allows nothing. */
export const fileKind = (type: string): FileKind =>
  kinds.find((k) => k.type === type) ?? { type, ext: "", label: say("檔案"), preview: false, ai: null };

/** The largest file accepted. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** The types a file input offers (`accept=`). */
export const UPLOAD_ACCEPT = kinds.map((k) => k.type).join(",");
/** The extensions a stored file's key can end with. */
export const UPLOAD_EXTENSIONS: readonly string[] = kinds.map((k) => k.ext);
const TYPE_NAMES = listOf(kinds.map((k) => k.label), "或");
const MAX_MB = MAX_UPLOAD_BYTES / 1024 / 1024;
/** What an upload form says it accepts. */
export const UPLOAD_HINT = msg("{types}，每個檔案最大 {max} MB", { types: TYPE_NAMES, max: MAX_MB });

/** A file that passed the checks. Nothing is stored yet. */
export interface Upload {
  /** The name, kept for display and download only: no path, no control characters */
  name: string;
  kind: FileKind;
  /** The content as uploaded, not read into a copy: a batch is held whole until it is stored */
  data: Blob;
}

/** The name without a path or control characters; a file with none is called "receipt". */
function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  // oxlint-disable-next-line no-control-regex -- removing control characters from an uploaded file name is the point
  const s = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  return s || "receipt";
}

async function checkUpload(file: File): Promise<Upload> {
  const name = cleanName(file.name);
  if (file.size === 0) throw new LedgerError(msg("{file} 是空的", { file: name }));
  if (file.size > MAX_UPLOAD_BYTES) throw new LedgerError(msg("{file} 太大，上限 {max} MB", { file: name, max: MAX_MB }));
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const kind = KINDS.find((k) => k.is(head));
  if (!kind) throw new LedgerError(msg("{file}：只能上傳 {types}", { file: name, types: TYPE_NAMES }));
  return { name, kind: fileKind(kind.type), data: file };
}

/**
 * Checks a batch of uploaded files whole: each not empty, within the size limit, of an accepted type by its content.
 * Returns them all, in order, or throws for the first refused one, so a caller stores either every file or none.
 */
export async function checkUploads(files: File[]): Promise<Upload[]> {
  const checked: Upload[] = [];
  for (const f of files) checked.push(await checkUpload(f));
  return checked;
}

/**
 * A file this system stored after `checkUploads` passed it, read back: taken by the type recorded then, not detected
 * again. A recorded type that is not accepted is refused.
 */
export function storedUpload(file: { name: string; type: string }, data: Blob): Upload {
  const kind = kinds.find((k) => k.type === file.type);
  if (!kind) throw new LedgerError(msg("{file} 的類型不能上傳", { file: file.name }));
  return { name: file.name, kind, data };
}
