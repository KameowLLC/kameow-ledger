import { jsx } from "hono/jsx";
import { describe, expect, it } from "vitest";
import { browserLang, cut, dots, inLang, kept, labels, lang, listOf, msg, monthName, named, rich, said, say, sentences, stored, wordsIn, type Lang, type Text } from "../src/i18n";
import { en } from "../src/i18n/en";

const inEnglish = <T>(fn: () => T): T => inLang("en", fn);

describe("the catalogue", () => {
  const names = (s: string) => new Set([...s.matchAll(/\{(\w+)(?:\|[^}]*)?\}/g)].map((m) => m[1]));
  const tags = (s: string) => new Set([...s.matchAll(/<(\w+)>/g)].map((m) => m[1]));
  const TEXTS: Record<Exclude<Lang, "zh-Hant">, Record<Text, string>> = { en };

  it.each(Object.entries(TEXTS))("%s has the placeholders and the tags of each text", (_, texts) => {
    for (const [text, translated] of Object.entries(texts)) {
      expect(names(translated), text).toEqual(names(text));
      expect(tags(translated), text).toEqual(tags(text));
      for (const tag of tags(translated)) expect(translated.split(`<${tag}>`).length, text).toBe(translated.split(`</${tag}>`).length);
    }
  });

  it.each(Object.entries(TEXTS))("%s gives as many forms as the language has plurals", (l, texts) => {
    const forms = new Intl.PluralRules(l).resolvedOptions().pluralCategories.length;
    for (const [text, translated] of Object.entries(texts)) {
      for (const m of translated.matchAll(/\{\w+\|([^}]*)\}/g)) expect(m[1].split("|").length, text).toBe(forms);
    }
  });

  it("the English has no Chinese left in it", () => {
    for (const [text, translated] of Object.entries(en)) expect(translated, text).not.toMatch(/[\p{Script=Han}（）「」、，。；：・？！]/u);
  });
});

describe("the language a text is in", () => {
  it("is Traditional Chinese unless something says another", () => {
    expect(lang()).toBe("zh-Hant");
    expect(say("交易")).toBe("交易");
  });

  it("is the one its caller runs in, across awaits, and each request has its own", async () => {
    const read = (l: Lang, ms: number) =>
      inLang(l, async () => {
        const first = say("交易");
        await new Promise((r) => setTimeout(r, ms));
        return [first, lang(), say("交易")];
      });
    expect(await Promise.all([read("en", 10), read("zh-Hant", 1), read("en", 0)])).toEqual([
      ["Transactions", "en", "Transactions"],
      ["交易", "zh-Hant", "交易"],
      ["Transactions", "en", "Transactions"],
    ]);
    expect(lang()).toBe("zh-Hant");
  });

  it("is the default when a stored one is not there any more", () => {
    expect(inLang("tlh" as Lang, () => lang())).toBe("zh-Hant");
  });

  it("follows the browser's first language there is, where no setting can be read yet", () => {
    expect(browserLang(undefined)).toBe("zh-Hant");
    expect(browserLang("en-US,en;q=0.9,zh-TW;q=0.8")).toBe("en");
    expect(browserLang("zh-TW,zh;q=0.9,en;q=0.8")).toBe("zh-Hant");
    expect(browserLang("tlh;q=0.9,en-GB;q=0.5,zh;q=0.7")).toBe("zh-Hant");
    expect(browserLang("tlh-US, tlh")).toBe("zh-Hant");
    expect(browserLang("*;q=;,,;q=x")).toBe("zh-Hant");
  });
});

describe("a text with values in it", () => {
  it("takes them in both languages", () => {
    expect(say("第 {n} 頁", { n: 2 })).toBe("第 2 頁");
    expect(inEnglish(() => say("第 {n} 頁", { n: 2 }))).toBe("Page 2");
  });

  it("has the plural the number asks for", () => {
    expect(inEnglish(() => [0, 1, 2].map((n) => say("{n} 筆交易", { n })))).toEqual(["0 transactions", "1 transaction", "2 transactions"]);
    // As it is written: one month, but 1.0 months
    expect(inEnglish(() => [1, "1.0", "0.5"].map((n) => say("{n} 個月", { n })))).toEqual(["1 month", "1.0 months", "0.5 months"]);
    expect(say("{n} 筆交易", { n: 1 })).toBe("1 筆交易");
  });

  it("says a text given as a value in the same language, and leaves what is data alone", () => {
    const m = msg("{what}執行失敗：{error}", { what: msg("Mercury 同步"), error: "交易" });
    expect(say(m)).toBe("Mercury 同步執行失敗：交易");
    expect(inEnglish(() => say(m))).toBe("Mercury sync failed: 交易");
  });

  it("does not read a value as a text with placeholders", () => {
    expect(say("第 {n} 頁", { n: "{n}" })).toBe("第 {n} 頁");
  });

  it("joins a list the way the language does", () => {
    const l = listOf([msg("交易"), "A&B", 3]);
    expect(say(l)).toBe("交易、A&B、3");
    expect(inEnglish(() => say(l))).toBe("Transactions, A&B, 3");
    expect(inEnglish(() => say(listOf(["a", "b"], "；")))).toBe("a; b");
  });

  it("says and or or before the last of a list", () => {
    expect(say(listOf([msg("交易"), msg("報表"), msg("規則")], "和"))).toBe("交易、報表和規則");
    // Beside a Latin letter or a figure 和 has a space, as our own texts write it
    expect(say(listOf(["a", "b", "c"], "和"))).toBe("a、b 和 c");
    expect(say(listOf([msg("交易"), "GL code"], "或"))).toBe("交易或 GL code");
    expect(say(listOf(["a"], "或"))).toBe("a");
    expect(inEnglish(() => say(listOf(["a", "b", "c"], "和")))).toBe("a, b, and c");
    expect(inEnglish(() => say(listOf([msg("交易"), msg("規則")], "或")))).toBe("Transactions or Rules");
  });

  it("puts facts in a row, without the empty ones", () => {
    expect(dots("Checking", null, "", false, "GITHUB.COM")).toBe("Checking・GITHUB.COM");
    expect(inEnglish(() => dots("Checking", "GITHUB.COM"))).toBe("Checking · GITHUB.COM");
    expect(dots("Checking", undefined)).toBe("Checking");
  });

  it("puts sentences one after the other, with a space where the language has one", () => {
    const two = () => sentences(say("還沒有收據。"), null, say("沒有修改紀錄。"));
    expect(two()).toBe("還沒有收據。沒有修改紀錄。");
    expect(inEnglish(two)).toBe("No receipts yet. No changes yet.");
  });

  it("has a short name for each month", () => {
    const months = () => Array.from({ length: 12 }, (_, i) => monthName(i + 1)).join(" ");
    expect(months()).toBe("1 月 2 月 3 月 4 月 5 月 6 月 7 月 8 月 9 月 10 月 11 月 12 月");
    expect(inEnglish(months)).toBe("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec");
  });
});

describe("one word that is two in another language", () => {
  it("has a note after ##, which is never shown", () => {
    expect(say("帳戶##一個")).toBe("帳戶");
    expect(inEnglish(() => [say("帳戶"), say("帳戶##一個")])).toEqual(["Accounts", "Account"]);
  });
});

describe("names of a list", () => {
  it("are said when they are shown, not when the list is made", () => {
    const NAMES = labels({ a: "交易", b: "規則" });
    expect(say(NAMES.a)).toBe("交易");
    expect(inEnglish(() => say(NAMES.b))).toBe("Rules");
  });

  it("are looked up by a key from outside: one not in the list is shown as it is", () => {
    const NAMES = { ...labels({ a: "交易" }), nameless: null };
    expect(["a", "nameless", "toString", "old", null, undefined].map((k) => named(NAMES, k))).toEqual(["交易", "", "toString", "old", "", ""]);
    expect(inEnglish(() => named(NAMES, "a"))).toBe("Transactions");
  });
});

describe("the words of the pages, for an AI whose instructions are in Chinese", () => {
  it("are given for each label in a text while the owner reads another language, and not in Chinese", () => {
    const text = "分類沒把握的交易留在待確認頁";
    expect(wordsIn(text)).toEqual([]);
    // 待確認 is a page's name and a status, each with its words
    expect(Object.fromEntries(inEnglish(() => wordsIn(text)))).toEqual({ 交易: "Transactions", 分類: "Category", "分類##數字": "Classified", 待確認: "Review", "待確認##狀態": "Needs review", 待確認頁: "Review page", 確認: "Confirm" });
    // What 紀錄 says was done (上傳收據 is "Uploaded a receipt" there) is no name on a page
    expect(Object.fromEntries(inEnglish(() => wordsIn("在關帳頁按關帳，再上傳收據")))).toEqual({ 關帳: "Closing", "關帳##按鈕": "Close month", 上傳: "Upload", 收據: "Receipts", "收據##一個": "Receipt" });
  });

  it("are given without what a page puts into them", () => {
    const words = Object.fromEntries(inEnglish(() => wordsIn("按「確認全部有把握的」；勾「之後同一個對象都用這個分類」；每月訂閱；按「確認調整為 8000」")));
    expect(words).toMatchObject({ 確認全部有把握的: "Confirm all that are sure", 之後同一個對象都用這個分類: "Use this category for this payee from now on", 訂閱: "Subscriptions", 確認調整為: "Confirm adjustment to" });
    expect(Object.entries(words).flat().filter((x) => /[{}]/.test(x))).toEqual([]);
  });
});

describe("rich", () => {
  const shown = (l: Lang) => inLang(l, () => jsx("p", {}, rich("<a>規則</a> 目前：{rule}", { rule: "<b>", a: (x) => jsx("a", { href: "/x" }, x) })).toString());

  it("puts its elements where the language wants them, and escapes the values", () => {
    expect(shown("zh-Hant")).toBe('<p><a href="/x">規則</a> 目前：&lt;b&gt;</p>');
    expect(shown("en")).toBe('<p><a href="/x">Rule</a> now: &lt;b&gt;</p>');
  });
});

describe("a message that is kept", () => {
  const m = msg("{what}執行失敗：{error}", { what: msg("Mercury 同步"), error: 'a "quoted" {n} reason' });

  it("reads in the language of whoever opens it later", () => {
    const kept = inEnglish(() => stored(m));
    expect(said(kept)).toBe('Mercury 同步執行失敗：a "quoted" {n} reason');
    expect(inEnglish(() => said(kept))).toBe('Mercury sync failed: a "quoted" {n} reason');
  });

  it("without values is kept as the text itself", () => {
    expect(stored(msg("交易"))).toBe("交易");
    expect(inEnglish(() => said("交易"))).toBe("Transactions");
  });

  it("can be put into another text", () => {
    const other = msg("{what}執行失敗：{error}", { what: "x", error: kept(stored(m)) });
    expect(inEnglish(() => say(other))).toBe('x failed: Mercury sync failed: a "quoted" {n} reason');
    expect(kept("GITHUB")).toBe("GITHUB");
  });

  it("a list is kept too", () => {
    const kept = stored(listOf([msg("交易"), msg("規則")], "；"));
    expect(inEnglish(() => said(kept))).toBe("Transactions; Rules");
  });

  it("data is read back as it was written, also when it looks like a text of ours or like a Message", () => {
    for (const data of ["收據", "帳戶##一個", "Example", "", '{"text":"收據"}', '{"text":"a","of":1}', '{"text":"constructor"}', '{"text":"、","of":["a"]}', '{"text":']) {
      expect(said(stored(data))).toBe(data);
      expect(inEnglish(() => said(stored(data)))).toBe(data);
    }
  });

  it("only what has the shape of a Message is read as one", () => {
    for (const column of ['{"text":"a","of":1}', '{"text":"a","of":[true]}', '{"text":"a","with":[1]}', '{"text":"a","with":{"x":[1]}}', '{"text":"INVOICE 77","amount":5}']) {
      expect(kept(column)).toBe(column);
    }
    expect(inEnglish(() => said('{"text":"constructor"}'))).toBe("constructor");
  });

  it("a value the source left out reads as nothing", () => {
    const left = stored(msg("{what}執行失敗：{error}", { what: null as unknown as string, error: "x" }));
    expect(inEnglish(() => said(left))).toBe(" failed: x");
  });

  it("what is not a text of ours is kept and read as it is", () => {
    // The last two are texts with a value or an element in them, which nothing keeps without its values
    for (const raw of ["E_SENDER_NOT_VERIFIED", '{"error":"bad"}', '{"text":', '{"text":5}', "", "辦公室租金（自訂）", "第 {n} 頁", "<a>規則</a> 目前：{rule}"]) {
      expect(stored(raw)).toBe(raw);
      expect(inEnglish(() => said(raw))).toBe(raw);
    }
  });

  it("whose text a later version no longer has reads in the words it was written in", () => {
    const old = JSON.stringify({ text: "以前的說法：{error}", with: { error: "x" } });
    expect(inEnglish(() => said(old))).toBe("以前的說法：x");
  });

  it("is cut in what came from outside, never in its own text", () => {
    const long = msg("{what}執行失敗：{error}", { what: msg("Mercury 同步"), error: "x".repeat(50) });
    expect(say(cut(long, 10))).toBe(`Mercury 同步執行失敗：${"x".repeat(10)}…`);
    expect(say(cut(listOf(["y".repeat(12), 5]), 10))).toBe(`${"y".repeat(10)}…、5`);
    expect(cut("short", 10)).toBe("short");
  });
});
