import { describe, expect, it } from "vitest";
import { say } from "../src/i18n";
import { checkUploads, fileKind, MAX_UPLOAD_BYTES, storedUpload, UPLOAD_ACCEPT, UPLOAD_EXTENSIONS, UPLOAD_HINT } from "../src/lib/upload";

const text = (s: string) => new TextEncoder().encode(s);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const WEBP = text("RIFF\0\0\0\0WEBPVP8 ");
const HEIC = text("\0\0\0\x18ftypheic\0\0\0\0");
const PDF = text("%PDF-1.7\n1 0 obj\n");
const file = (bytes: Uint8Array, name: string, type = "") => new File([bytes], name, { type });

describe("the accepted file types, and what each allows", () => {
  // What the browser sends (content, name, the type it claims), then what the module makes of it
  const accepted = [
    { what: "JPEG", bytes: JPEG, name: "a.jpg", claims: "image/jpeg", kind: { type: "image/jpeg", ext: "jpg", label: "JPEG", preview: true, ai: "image" } },
    { what: "PNG", bytes: PNG, name: "a.png", claims: "image/png", kind: { type: "image/png", ext: "png", label: "PNG", preview: true, ai: "image" } },
    { what: "WebP", bytes: WEBP, name: "a.webp", claims: "image/webp", kind: { type: "image/webp", ext: "webp", label: "WebP", preview: true, ai: "image" } },
    { what: "HEIC", bytes: HEIC, name: "IMG.heic", claims: "image/heic", kind: { type: "image/heic", ext: "heic", label: "HEIC", preview: false, ai: null } },
    { what: "PDF", bytes: PDF, name: "發票.pdf", claims: "application/pdf", kind: { type: "application/pdf", ext: "pdf", label: "PDF", preview: false, ai: "document" } },
    // The content decides, not the name or the type the browser claims
    { what: "a JPEG called a PDF", bytes: JPEG, name: "x.pdf", claims: "application/pdf", kind: { type: "image/jpeg", ext: "jpg", label: "JPEG", preview: true, ai: "image" } },
  ] as const;

  it.each(accepted)("$what: accepted as $kind.type, stored as .$kind.ext, preview $kind.preview, the AI reads it as $kind.ai", async ({ bytes, name, claims, kind }) => {
    const [up] = await checkUploads([file(bytes, name, claims)]);
    expect(up.kind).toEqual(kind);
    expect(up.name).toBe(name);
    expect(new Uint8Array(await up.data.arrayBuffer())).toEqual(bytes);
    // A stored file's recorded type gives the same answers
    expect(fileKind(kind.type)).toEqual(kind);
    expect(UPLOAD_ACCEPT.split(",")).toContain(kind.type);
    expect(UPLOAD_EXTENSIONS).toContain(kind.ext);
    expect(say(UPLOAD_HINT)).toContain(kind.label);
  });

  const refused = [
    { what: "HTML", bytes: text("<html><script>alert(1)</script></html>"), name: "a.html", claims: "text/html" },
    { what: "HTML named as a JPEG", bytes: text("<html><script>alert(1)</script></html>"), name: "x.jpg", claims: "image/jpeg" },
    { what: "SVG", bytes: text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), name: "a.svg", claims: "image/svg+xml" },
    { what: "GIF", bytes: text("GIF89a\x01\0\x01\0\0\0\0"), name: "a.gif", claims: "image/gif" },
    { what: "plain text", bytes: text("total: $96.00"), name: "a.txt", claims: "text/plain" },
  ];

  it.each(refused)("$what: refused", async ({ bytes, name, claims }) => {
    await expect(checkUploads([file(bytes, name, claims)])).rejects.toMatchObject({ status: 400, message: `${name}：只能上傳 JPEG、PNG、WebP、HEIC 或 PDF` });
  });

  it("the browser is offered the accepted types and nothing else", () => {
    expect(UPLOAD_ACCEPT.split(",").sort()).toEqual(accepted.slice(0, 5).map((a) => a.kind.type).sort());
    expect([...UPLOAD_EXTENSIONS].sort()).toEqual(accepted.slice(0, 5).map((a) => a.kind.ext).sort());
    expect(say(UPLOAD_HINT)).toBe("JPEG、PNG、WebP、HEIC 或 PDF，每個檔案最大 10 MB");
  });

  it("a type that is not accepted allows nothing", () => {
    expect(fileKind("text/html")).toMatchObject({ preview: false, ai: null });
    expect(fileKind("image/svg+xml")).toMatchObject({ preview: false, ai: null });
  });
});

describe("checking an upload", () => {
  it("an empty file and one over the size limit are refused; one at the limit is accepted", async () => {
    await expect(checkUploads([file(new Uint8Array(), "e.jpg")])).rejects.toMatchObject({ status: 400, message: "e.jpg 是空的" });
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    big.set(JPEG);
    await expect(checkUploads([file(big, "big.jpg")])).rejects.toMatchObject({ status: 400, message: "big.jpg 太大，上限 10 MB" });
    const [atLimit] = await checkUploads([file(big.subarray(0, MAX_UPLOAD_BYTES), "max.jpg")]);
    expect(atLimit.data.size).toBe(MAX_UPLOAD_BYTES);
  });

  it.each([
    ["C:\\Users\\me\\收據.pdf", "收據.pdf"],
    ["../../etc/passwd", "passwd"],
    ["a\nb\u0000.pdf", "ab.pdf"],
    ["  invoice.pdf  ", "invoice.pdf"],
    ["", "receipt"],
    [`${"x".repeat(300)}.pdf`, "x".repeat(200)],
  ])("the name %j is kept as %j", async (given, kept) => {
    const [up] = await checkUploads([file(PDF, given)]);
    expect(up.name).toBe(kept);
  });

  it("a batch is checked whole: one refused file refuses them all, named", async () => {
    await expect(checkUploads([file(PDF, "ok.pdf"), file(text("<html>"), "notes.html"), file(JPEG, "ok.jpg")])).rejects.toThrow("notes.html：只能上傳");
    const ups = await checkUploads([file(PDF, "a.pdf"), file(JPEG, "b.jpg")]);
    expect(ups.map((u) => [u.name, u.kind.type])).toEqual([["a.pdf", "application/pdf"], ["b.jpg", "image/jpeg"]]);
  });

  it("a file this system stored after checking it is taken by its recorded type, without detecting it again", () => {
    const data = new Blob([PDF]);
    expect(storedUpload({ name: "notion.pdf", type: "application/pdf" }, data)).toEqual({ name: "notion.pdf", kind: fileKind("application/pdf"), data });
    // A recorded type that is not accepted is not taken
    expect(() => storedUpload({ name: "a.html", type: "text/html" }, data)).toThrow("a.html 的類型不能上傳");
  });
});
