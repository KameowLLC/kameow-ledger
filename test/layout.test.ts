// The pages' layout after the redesign: the figures a page is about come first, as tiles; a 交易 row ends with its
// amount; 設定 is grouped; the AI 指令's start page lists the recent conversations under the 常用指令. Made-up payees.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { addCustomDeadline, completeDeadline } from "../src/deadlines";
import { upsertSourceTxn } from "../src/ledger/write";
import { addDays, bizDate } from "../src/lib/util";
import { bankReports, categorise, db, freshDb, html, lock, post, scripted, sendMessage, src } from "./helpers";

beforeEach(freshDb);

/** What is between the tags. */
const words = (html: string) => [...html.matchAll(/(?:^|>)([^<]*)/g)].map((m) => m[1]).join("");
/** The tiles of a page: [label, value] in order. */
const tiles = (page: string) => [...page.matchAll(/<div class="tile"><div class="k">(.*?)<\/div><div class="v">(.*?)<\/div>/g)].map((m) => [m[1], words(m[2])]);
const spend = async (payee: string, date: string, cents: number, code: string, ai?: Parameters<typeof categorise>[2]) => {
  const t = await upsertSourceTxn(db(), src({ payee_raw: payee, description: payee, date, amount_cents: cents }));
  await categorise(t.id, code, ai);
  return t.id;
};

describe("the redesigned pages", () => {
  it("總覽 opens with the month's four figures, before its sections", async () => {
    const page = await html("/");
    expect(tiles(page).map((t) => t[0])).toEqual(["現金合計", "本月淨現金流", "本月費用", "本月收入"]);
    expect(page.indexOf('class="tiles"')).toBeLessThan(page.indexOf('class="cols3"'));
  });

  it("a 交易 row names its account under the payee and ends with the amount", async () => {
    await spend("Example Cloud", "2026-03-10", -4200, "6200");
    const page = await html("/transactions");
    expect(page).toContain('<thead><tr><th>日期</th><th>對象</th><th>分類</th><th>狀態</th><th class="num">金額</th></tr></thead>');
    expect(page).toMatch(/Example Cloud<\/a><div class="muted small">Checking・Example Cloud<\/div>/);
    expect(page).toMatch(/<td class="num amt"><span class="neg">-\$42\.00<\/span><\/td><\/tr>/);
  });

  it("a 待確認 card draws the AI's confidence as a bar", async () => {
    await spend("Example Hosting", "2026-03-10", -2900, "6200", { review: "needs_review", confidence: 0.4 });
    const page = await html("/review");
    expect(page).toContain('<div class="conf" role="img" aria-label="信心度 0.40"><span class="small muted">信心度</span><div class="track"><div style="width:40%"></div></div><span class="small">0.40</span></div>');
  });

  it("報表 opens with 收入, 費用 and 淨利", async () => {
    await spend("Example Client", "2026-03-05", 350000, "4000");
    await spend("Example Cloud", "2026-03-10", -4200, "6200");
    expect(tiles(await html("/reports?from=2026-03-01&to=2026-03-31"))).toEqual([["收入", "$3,500.00"], ["費用", "$42.00"], ["淨利", "$3,458.00"]]);
  });

  it("對帳 opens with how many accounts agree, the difference and the open problems", async () => {
    await spend("Example Cloud", "2026-03-10", -4200, "6200");
    await bankReports("chk", -4200);
    await bankReports("sav", 500);
    expect(tiles(await html("/reconciliation"))).toEqual([["餘額一致的帳戶", "1 / 2"], ["差額合計", "-$5.00"], ["待處理", "0 件"]]);
  });

  it("關帳 opens with how many months can be closed, are open and are closed", async () => {
    await spend("Example Cloud", "2026-01-10", -4200, "6200");
    await spend("Example Cloud", "2026-02-10", -4200, "6200");
    await lock("2026-01");
    const t = tiles(await html("/periods"));
    expect(t.map((x) => x[0])).toEqual(["可以關帳", "還沒關帳", "已關帳"]);
    expect(t[2][1]).toBe("1 個月");
  });

  it("帳戶 shows each account as a card with its balance", async () => {
    await spend("Example Cloud", "2026-03-10", -4200, "6200");
    const page = await html("/accounts");
    expect(page).toMatch(/<article class="panel acct-card"[^>]*><div class="hd"><a href="\/transactions\?account=chk">Checking<\/a>/);
    expect(page).toContain('<div class="v"><span class="">-$42.00</span></div>');
  });

  it("設定 is grouped, each setting a short label with its explanation beside it", async () => {
    const page = await html("/settings");
    expect([...page.matchAll(/<section class="panel settings-group" id="[a-z-]+"><h2>(.*?)<\/h2>/g)].map((m) => m[1])).toEqual(["公司", "AI", "待確認", "提醒與寄信"]);
    expect(page).toContain('<label for="settings-large_amount">大額門檻（美元）</label><div class="small muted" id="settings-large_amount-help">達到這個金額一律送待確認</div>');
    expect(page).toContain('aria-describedby="settings-large_amount-help"');
  });

  it("the AI 指令's start page lists the recent conversations under the 常用指令; a conversation keeps them at its side, and names its AI", async () => {
    expect(await html("/command")).not.toContain("最近的對話");
    const r = await sendMessage(db(), env.BUCKET, scripted().agent, { text: "三月花了多少", files: [] }, "2026-03-20");
    const start = await html("/command");
    expect(start).not.toContain('class="chat-list"');
    expect(start.indexOf('aria-label="常用指令"')).toBeLessThan(start.indexOf('<section class="recents" aria-label="最近的對話">'));
    expect(start).toContain(`<a href="/command/${r.conversationId}"><span class="t">三月花了多少</span>`);
    const conv = await html(`/command/${r.conversationId}`);
    expect(conv).toContain('<nav class="chat-list" aria-label="最近的對話">');
    expect(conv).toContain('<span class="chip" title="這個對話用的 AI">Claude</span>');
  });
});

describe("on a phone, where a row of a table is a card and the table's head is not there", () => {
  /** What the cells of a page's tables are named on their card, row by row; each has the name its column has in the head. */
  const named = async (path: string) =>
    [...(await html(path)).matchAll(/<table class="cards">(.*?)<\/table>/gs)].flatMap(([, table]) => {
      const [head, body] = table.split("<tbody>");
      const columns = [...head.matchAll(/<th(?: [^>]*)?>(.*?)<\/th>/g)].map((m) => m[1]);
      return [...body.matchAll(/<tr(?: [^>]*)?>(.*?)<\/tr>/gs)].map(([, row]) =>
        [...row.matchAll(/<td(?: [^>]*)?>/g)].flatMap(([td], i) => {
          const name = td.match(/ data-col="([^"]*)"/)?.[1];
          if (name !== undefined) expect(name).toBe(columns[i]);
          return name ?? [];
        }),
      );
    });

  it("對帳: the three amounts of an account, and the day of the bank's", async () => {
    await bankReports("chk", 0);
    const names = ["帳上餘額", "銀行餘額", "差額", "銀行餘額日期"];
    // Savings has no 銀行餘額 yet: its "—" have names too
    expect(await named("/reconciliation")).toEqual([names, names]);
  });

  it("提醒事項: the two days of one that is done; what a 訂閱 last cost, when, and how many payments there were", async () => {
    const today = bizDate();
    const id = await addCustomDeadline(db(), { title: "Example renewal", due_date: addDays(today, 20), note: null, repeat_months: 0 }, today);
    await completeDeadline(db(), id, today);
    expect((await named("/deadlines")).at(-1)).toEqual(["到期日", "完成日"]);
    for (const days of [62, 31, 1]) await spend("Example Hosting", addDays(today, -days), -2900, "6200");
    expect(await named("/deadlines?category=subscription")).toEqual([["最近一次扣款", "金額", "近 13 個月"]]);
  });

  it("規則 and 會計科目: a number that stands alone", async () => {
    await upsertSourceTxn(db(), src({ raw_json: JSON.stringify({ kind: "outgoingPayment", generalLedgerCodeName: "500 - Office Supplies" }) }));
    await post("/rules", { payee_type: "equals", payee_value: "github", category_code: "6200", priority: "100" });
    expect(await named("/rules")).toEqual([["優先順序", "命中"], ["交易"]]);
    expect(new Set((await named("/categories")).map(String))).toEqual(new Set(["交易"]));
  });
});

// The rest of the design canvas: what each page gained after the first pass.
describe("the pages as the design canvas draws them", () => {
  /** The labels of a row of tabs, by its aria-label. */
  const tabs = (page: string, name: string) => {
    const nav = page.match(new RegExp(`<nav class="tabs[^"]*" aria-label="${name}">(.*?)</nav>`, "s"))?.[1] ?? "";
    return [...nav.matchAll(/<a href="([^"]*)" class="(on)?"[^>]*>(.*?)<\/a>/g)].map((m) => ({ href: m[1], on: !!m[2], label: m[3] }));
  };

  it("總覽 lists what waits for the owner in a 要處理的事 card, each line a link to its page", async () => {
    expect(await html("/")).toContain('<section class="panel todo" aria-label="要處理的事"><div class="col-hd"><h2>要處理的事</h2></div><div class="empty">沒有要處理的事。</div>');
    await upsertSourceTxn(db(), src({ payee_raw: "Example Unknown", date: bizDate(), amount_cents: -1500 }));
    const page = await html("/");
    expect(page).toContain('<a class="todo-item" href="/review"><span class="t">1 筆交易等你確認</span>');
    // The link opens the same 交易 the line counts: this month's, 已入帳, 待分類
    const [from, to] = [`${bizDate().slice(0, 7)}-01`, bizDate()];
    expect(page).toContain(`<a class="todo-item" href="/transactions?from=${from}&amp;to=${to}&amp;category=9999&amp;status=posted"><span class="t">本月 1 筆還沒分類</span><span class="small muted">$15.00，沒算進損益</span>`);
    expect(page.indexOf('class="panel todo"')).toBeLessThan(page.indexOf('class="cols3"'));
  });

  it("交易 counts each tab, and ?month= narrows the list to one month", async () => {
    await spend("Example Cloud", "2026-03-10", -4200, "6200");
    await spend("Example Hosting", "2026-04-02", -2900, "6200", { review: "needs_review", confidence: 0.4 });
    const page = await html("/transactions");
    expect(tabs(page, "交易的範圍").map((t) => t.label)).toEqual(["全部 2", "待確認 1", "沒有收據 2"]);
    const march = await html("/transactions?month=2026-03");
    expect(march).toContain("Example Cloud");
    expect(march).not.toContain("Example Hosting");
    expect(march).toContain('<input type="month" name="month" value="2026-03" aria-label="月份" data-autosubmit="true"/>');
    expect(await html("/transactions?month=nope")).toContain("Example Hosting");
  });

  it("交易 marks the tab whose list is shown, and counts the other conditions as 篩選", async () => {
    const at = async (query: string) => {
      const page = await html(`/transactions${query}`);
      return [tabs(page, "交易的範圍").filter((t) => t.on).map((t) => t.label.split(" ")[0]).join(), page.match(/>篩選(?:（(\d)）)?</)?.[1] ?? "0"];
    };
    expect(await at("")).toEqual(["全部", "0"]);
    expect(await at("?review=needs_review")).toEqual(["待確認", "0"]);
    expect(await at("?receipt=missing&direction=out")).toEqual(["沒有收據", "0"]);
    expect(await at("?receipt=missing&direction=out&month=2026-03")).toEqual(["沒有收據", "2"]);
    // The tab is the payments without one. Any other list of 沒有收據 is all the 交易, filtered
    expect(await at("?receipt=missing")).toEqual(["全部", "1"]);
    expect(await at("?receipt=missing&direction=in")).toEqual(["全部", "2"]);
    expect(await at("?review=needs_review&receipt=missing&direction=out")).toEqual(["待確認", "2"]);
  });

  it("待確認 sums what waits", async () => {
    await spend("Example Hosting", "2026-03-10", -2900, "6200", { review: "needs_review", confidence: 0.4 });
    await spend("Example Notes", "2026-03-11", -9600, "6200", { review: "needs_review", confidence: 0.9 });
    await spend("Example Client", "2026-03-12", 12500, "4000", { review: "needs_review", confidence: 0.9 });
    // Money in and out both count: a deposit does not cancel a payment
    expect(await html("/review")).toContain('<div class="ph-sub">3 筆等你確認分類・合計 $250.00</div>');
  });

  it("待確認 counts and sums the whole queue, past the cards it shows", async () => {
    for (let i = 0; i < 101; i++) await spend(`Example Payee ${i}`, "2026-03-10", -100, "6200", { review: "needs_review", confidence: 0.4 });
    const page = await html("/review");
    expect(page).toContain('<div class="ph-sub">101 筆等你確認分類・合計 $101.00</div>');
    expect([...page.matchAll(/hx-post="\/transactions\/[^"]+\/confirm"/g)]).toHaveLength(100);
  });

  it("報表 offers its usual periods as one row of buttons, and counts the 交易 on each 股東往來 line", async () => {
    await spend("Example Client", bizDate(), 350000, "4000");
    await spend("Example Owner", bizDate(), 100000, "3000");
    const page = await html("/reports?preset=this_month");
    expect(tabs(page, "期間").map((t) => [t.label, t.on])).toEqual([["今年至今", false], ["本月", true], ["上個月", false], ["全年", false]]);
    expect(tabs(await html("/reports"), "期間").find((t) => t.on)?.label).toBe("今年至今");
    expect(page).toContain('<thead><tr><th>科目</th><th class="num">筆數</th><th class="num">金額</th></tr></thead><tbody><tr><td>股東注資（3000）</td><td class="num muted small">1 筆</td><td class="num">$1,000.00</td></tr>');
    expect(page).toContain("匯出股東往來 CSV</a>");
    expect(page).toContain('<div class="s">淨利率 100%</div>');
  });

  it("關帳 is a card for each month: its state, its counts, what stands in the way, and its action", async () => {
    await spend("Example Cloud", "2026-01-10", -4200, "6200");
    await spend("Example Cloud", "2026-02-10", -4200, "6200", { review: "needs_review", confidence: 0.4 });
    await lock("2026-01");
    const page = await html("/periods");
    expect(page).not.toContain("<table");
    expect([...page.matchAll(/<article class="panel period-card" id="p-(.*?)">/g)].map((m) => m[1])).toEqual(["2026-02", "2026-01"]);
    const [feb, jan] = page.split('<article class="panel period-card"').slice(1);
    expect(jan).toContain('<span class="chip ok">已關帳</span>');
    expect(jan).toContain('<button class="ghost" type="submit">解除</button>');
    expect(feb).toContain('<span class="chip warn">未關帳</span>');
    expect(feb).toContain("<dt>待處理</dt><dd><a href=\"/review\">1 筆</a></dd>");
    expect(feb).toMatch(/<button type="submit" disabled="" title="[^"]+">關帳<\/button>/);
  });

  it("會計科目 hides the 停用 ones until 顯示停用的科目 is ticked, and gives the IRS 對應 its own column", async () => {
    await db().prepare("UPDATE categories SET active = 0 WHERE code = '6200'").run();
    const page = await html("/categories");
    expect(page).toContain('<thead><tr><th>科目</th><th>類型</th>');
    expect(page).toContain("<th>IRS 對應</th>");
    expect(page).not.toContain('id="cat-6200"');
    expect(page).toMatch(/<input type="checkbox" name="inactive" value="1" data-autosubmit="true"\/> 顯示停用的科目（\d+）/);
    const all = await html("/categories?inactive=1");
    expect(all).toContain('id="cat-6200"');
    expect(all).toContain('name="inactive" value="1" checked="" data-autosubmit="true"');
  });

  it("規則 says in its own column whether each 規則 is on, and 帳戶 links each card to its 交易", async () => {
    expect(await html("/rules")).toContain('<thead><tr><th>優先順序</th><th>條件</th><th>分類</th><th class="num">命中</th><th>狀態</th><th></th></tr></thead>');
    expect(await html("/accounts")).toContain('<a class="small" href="/transactions?account=chk">看這個帳戶的交易</a>');
  });

  it("設定 has a row of links to its four groups, and a line under each group's title", async () => {
    const page = await html("/settings");
    expect(tabs(page, "設定的段落").map((t) => [t.href, t.label])).toEqual([["#settings-company", "公司"], ["#settings-ai", "AI"], ["#settings-review", "待確認"], ["#settings-mail", "提醒與寄信"]]);
    expect(page).toContain('<section class="panel settings-group" id="settings-review"><h2>待確認</h2><p class="small muted">哪些交易要特別標出來，哪些可以預先勾選。</p>');
  });

  it("a conversation's side list groups the conversations by day, and the message box sends with a round button named 送出", async () => {
    const r = await sendMessage(db(), env.BUCKET, scripted().agent, { text: "三月花了多少", files: [] }, "2026-03-20");
    const conv = await html(`/command/${r.conversationId}`);
    expect(conv).toMatch(/<div class="chat-list-hd small muted">今天<\/div><a href="\/command\/[^"]+" class="on"/);
    expect(conv).toContain('<button type="submit" class="send" aria-label="送出" title="送出">');
  });
});
