import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/lib/markdown";

describe("renderMarkdown", () => {
  it("常用格式", () => {
    expect(renderMarkdown("# 標題\n\n一行\n第二行\n\n- a\n- **b**\n\n1. x\n2. `y*z`")).toBe(
      "<h2>標題</h2>\n<p>一行<br>第二行</p>\n<ul><li>a</li><li><strong>b</strong></li></ul>\n<ol><li>x</li><li><code>y*z</code></li></ol>",
    );
    expect(renderMarkdown("```\n<b>x</b>\n```")).toBe("<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>");
    expect(renderMarkdown("> 引用\n\n---")).toBe("<blockquote><p>引用</p></blockquote>\n<hr>");
    expect(renderMarkdown("*斜體* 和 snake_case_name")).toBe("<p><em>斜體</em> 和 snake_case_name</p>");
  });

  it("表格", () => {
    expect(renderMarkdown("| 對象 | 金額 |\n|:--|--:|\n| AWS | $1.00 |\n| GitHub | $4.00 |")).toBe(
      '<div class="md-table"><table><thead><tr><th>對象</th><th style="text-align:right">金額</th></tr></thead>' +
        '<tbody><tr><td>AWS</td><td style="text-align:right">$1.00</td></tr><tr><td>GitHub</td><td style="text-align:right">$4.00</td></tr></tbody></table></div>',
    );
  });

  // An answer can be steered by text an outsider wrote; one that cannot be drawn would shut the owner out of the
  // conversation.
  it("引用最多 8 層；更深的「>」照文字顯示，疊幾千層也不會出錯", () => {
    expect(renderMarkdown("> a\n>> b")).toBe("<blockquote><p>a</p>\n<blockquote><p>b</p></blockquote></blockquote>");
    const eight = renderMarkdown(">".repeat(8) + " x");
    expect(eight).toBe("<blockquote>".repeat(8) + "<p>x</p>" + "</blockquote>".repeat(8));
    expect(renderMarkdown(">".repeat(10) + " x")).toBe("<blockquote>".repeat(8) + "<p>&gt;&gt; x</p>" + "</blockquote>".repeat(8));
    expect(renderMarkdown(">".repeat(20000) + " x").match(/<blockquote>/g)).toHaveLength(8);
  });

  it("HTML 一律跳脫；只有站內路徑變連結；交易 id 變連結", () => {
    expect(renderMarkdown('<img src=x onerror="alert(1)">')).toBe("<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p>");
    expect(renderMarkdown("[x](javascript:alert(1))")).not.toContain("<a");
    expect(renderMarkdown("[報表](/reports?from=2026-01-01#top)")).toBe('<p><a href="/reports?from=2026-01-01#top">報表</a></p>');
    expect(renderMarkdown("交易 01JABCDEFGHJKMNPQRSTVWXYZ0")).toBe('<p>交易 <a href="/transactions/01JABCDEFGHJKMNPQRSTVWXYZ0">01JABCDEFGHJKMNPQRSTVWXYZ0</a></p>');
  });

  // A payee name or an invoice can carry instructions; a link out of the site would let one click send ledger data away.
  it("站外連結只顯示成文字，看得到完整網址、點不了", () => {
    expect(renderMarkdown("[查看明細](https://evil.example/x?d=1&e=2)")).toBe("<p>查看明細（https://evil.example/x?d=1&amp;e=2）</p>");
    expect(renderMarkdown("[Mercury](http://mercury.example)")).not.toContain("<a");
  });

  it("看起來像站內、其實會離開網站的路徑不變成連結", () => {
    for (const url of ["//evil.example", "/\\evil.example", "/\\/evil.example", "/\\\\evil.example/x"]) {
      expect(renderMarkdown(`[x](${url})`), url).not.toContain("<a");
    }
    // A percent-encoded backslash stays a path inside the site.
    expect(renderMarkdown("[x](/%5Cevil.example)")).toBe('<p><a href="/%5Cevil.example">x</a></p>');
  });
});
