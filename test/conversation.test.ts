// The AI 指令 conversation module (src/command/conversation.ts) and its files (src/command/files.ts): numbering, the
// lookup of file n with its bounds, the URL a file is served at, and a turn as its conversation has it.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { turnInConversation } from "../src/command/conversation";
import { conversationFiles, fileUrl, filesOf, openFile, storeFiles, UPLOAD_PREFIX } from "../src/command/files";
import type { CommandAgent } from "../src/command/run";
import { checkUploads } from "../src/lib/upload";
import { db, freshDb, scripted, sendMessage } from "./helpers";

beforeEach(freshDb);

const TODAY = "2026-03-20";
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const CONV = "01J00000000000000000000000";

/** `d`, counting the statements prepared on it. */
function counting(d: D1Database) {
  const sql: string[] = [];
  const db = new Proxy(d, {
    get(target, key) {
      if (key === "prepare") return (q: string) => (sql.push(q), target.prepare(q));
      const v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db, sql };
}

describe("a conversation's files", () => {
  it("a batch is numbered on from the files so far, and file n is found by its number", async () => {
    const first = await storeFiles(env.BUCKET, CONV, await checkUploads([new File([PDF], "invoice.pdf")]), conversationFiles([]));
    const second = await storeFiles(env.BUCKET, CONV, await checkUploads([new File([PNG], "a.png"), new File([PDF], "b.pdf")]), conversationFiles(first));
    expect(second.map((f) => [f.index, f.name, f.type])).toEqual([[2, "a.png", "image/png"], [3, "b.pdf", "application/pdf"]]);
    expect(second.every((f) => f.key.startsWith(`${UPLOAD_PREFIX}${CONV}/`))).toBe(true);

    const files = conversationFiles([...first, ...second]);
    expect(files.at(1)).toMatchObject({ index: 1, name: "invoice.pdf" });
    expect(files.at(3)).toMatchObject({ index: 3, name: "b.pdf" });
    // Out of bounds: there is no file 0, and none past the last
    expect(files.at(0)).toBeNull();
    expect(files.at(4)).toBeNull();
    expect(await (await env.BUCKET.get(files.at(2)!.key))!.arrayBuffer()).toEqual(PNG.buffer);
  });

  it("a conversation's files are read back by number from the turns they came with", async () => {
    const { agent } = scripted();
    const r1 = await sendMessage(db(), env.BUCKET, agent, { text: "記帳", files: [new File([PDF], "a.pdf")] }, TODAY);
    await sendMessage(db(), env.BUCKET, agent, { conversationId: r1.conversationId, text: "還有", files: [new File([PNG], "b.png")] }, TODAY);
    const files = await filesOf(db(), r1.conversationId);
    expect(files.all.map((f) => [f.index, f.name])).toEqual([[1, "a.pdf"], [2, "b.png"]]);
    expect(files.at(2)?.name).toBe("b.png");
    expect(files.at(3)).toBeNull();
    expect((await filesOf(db(), CONV)).all).toEqual([]);
  });

  it("a file is served at its URL while its conversation exists; any other name is not found", async () => {
    const { agent } = scripted();
    const r = await sendMessage(db(), env.BUCKET, agent, { text: "記帳", files: [new File([PDF], "a.pdf")] }, TODAY);
    const url = fileUrl(r.turn.files[0]);
    const [conv, name] = url.replace("/command/files/", "").split("/");
    expect(url).toMatch(/^\/command\/files\/[0-9A-Z]{26}\/[0-9A-Z]{26}\.pdf$/);
    expect(conv).toBe(r.conversationId);
    expect(await (await openFile(db(), env.BUCKET, conv, name)).text()).toBe(new TextDecoder().decode(PDF));
    // A name that is not a file id, a path out of the folder, a conversation that is not there
    await expect(openFile(db(), env.BUCKET, conv, "a.pdf")).rejects.toMatchObject({ status: 404 });
    await expect(openFile(db(), env.BUCKET, conv, `../${name}`)).rejects.toMatchObject({ status: 404 });
    await expect(openFile(db(), env.BUCKET, CONV, name)).rejects.toMatchObject({ status: 404 });
  });
});

describe("a turn in its conversation", () => {
  it("has the turns before it, the 提案 so far, the files up to its own, whether it is the last, and the answered messages", async () => {
    // Three turns: the first answered with a 提案, the second failed, the third answered
    const { agent: first } = scripted({ steps: [["propose_owner_paid_expense", { txn_date: "2026-03-15", amount_cents: 9600, payee: "Example Paper Co", category_code: "6200", file: 1 }]] });
    const r1 = await sendMessage(db(), env.BUCKET, first, { text: "記帳", files: [new File([PDF], "a.pdf")] }, TODAY);
    const r2 = await sendMessage(db(), env.BUCKET, async () => { throw new Error("x"); }, { conversationId: r1.conversationId, text: "第二則", files: [new File([PNG], "b.png")] }, TODAY);
    const third: CommandAgent = async () => ({ model: "fake", answer: "好", messages: [{ third: true }] });
    const r3 = await sendMessage(db(), env.BUCKET, third, { conversationId: r1.conversationId, text: "第三則", files: [new File([PDF], "c.pdf")] }, TODAY);

    const second = (await turnInConversation(db(), r2.turn.id, { history: true }))!;
    expect(second.conversationId).toBe(r1.conversationId);
    expect(second.turn).toMatchObject({ id: r2.turn.id, seq: 2, status: "failed" });
    expect(second.earlier.map((t) => t.id)).toEqual([r1.turn.id]);
    expect(second.last).toBe(false);
    expect(second.proposals.map((p) => p.label)).toEqual(["P1"]);
    expect(second.files.all.map((f) => f.name)).toEqual(["a.pdf", "b.png"]);
    expect(second.history).toEqual([{ turn: 1, text: expect.stringContaining("記帳") }]);

    const last = (await turnInConversation(db(), r3.turn.id, { history: true }))!;
    expect(last.last).toBe(true);
    expect(last.files.at(3)?.name).toBe("c.pdf");
    // The failed turn has no answer, so only the first one's messages go back
    expect(last.history).toEqual(second.history);
    expect((await turnInConversation(db(), r3.turn.id))!.history).toEqual([]);
    expect(await turnInConversation(db(), "01J00000000000000000000001")).toBeNull();
  });

  it("is two reads however long the conversation is; a single turn is two as well", async () => {
    const { agent } = scripted();
    let r = await sendMessage(db(), env.BUCKET, agent, { text: "一", files: [] }, TODAY);
    const c = counting(db());
    expect((await turnInConversation(c.db, r.turn.id, { history: true }))!.turn.seq).toBe(1);
    expect(c.sql).toHaveLength(2);
    for (const text of ["二", "三", "四"]) r = await sendMessage(db(), env.BUCKET, agent, { conversationId: r.conversationId, text, files: [] }, TODAY);
    c.sql.length = 0;
    const t = (await turnInConversation(c.db, r.turn.id, { history: true }))!;
    expect([t.turn.seq, t.earlier.length, t.history.length]).toEqual([4, 3, 3]);
    expect(c.sql).toHaveLength(2);
  });
});
