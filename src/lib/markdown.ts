// Turns the Markdown of an AI answer into HTML. Only a small common subset is supported, and all text is escaped first,
// so HTML the AI writes is never run: headings, paragraphs, bold, italics, inline code, code blocks, lists, quotes,
// rules, tables and links. A transaction id (a 26-character ULID) becomes a link to its detail page.
//
// Only a path inside the site becomes a link. An answer can be steered by text an outsider wrote (a payee name, a bank
// description, an uploaded invoice), so a link out of the site could carry ledger data away in one click. An
// outside URL is shown as text after the link text, in full and not clickable.

import { say } from "../i18n";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const ULID = /\b([0-9A-HJKMNP-TV-Z]{26})\b/g;

const SITE = "https://site.invalid";
/**
 * A path inside the site: starts with a single slash, has no backslash anywhere (browsers read a backslash as a slash,
 * so slash-backslash-host leaves the site), and resolves to the site itself.
 */
function isSitePath(url: string): boolean {
  if (!/^\/(?!\/)[^\\]*$/.test(url)) return false;
  try {
    return new URL(url, SITE).origin === SITE;
  } catch {
    return false;
  }
}

function inline(src: string): string {
  // Inline code and links are taken out first, with a marker in their place, so nothing in them is read as formatting
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;
  let s = src.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${esc(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, text: string, url: string) => {
    if (isSitePath(url)) return hold(`<a href="${esc(url)}">${esc(text)}</a>`);
    if (/^https?:\/\//i.test(url)) return hold(esc(say("{name}（{note}）", { name: text, note: url })));
    return m;
  });
  s = esc(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(ULID, '<a href="/transactions/$1">$1</a>');
  // oxlint-disable-next-line no-control-regex -- NUL marks the held code spans; no input text can contain the marker
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)]);
}

const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const isRule = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/**
 * How many quotes deep a quote is drawn; a deeper `>` is shown as text. Each depth is a call inside the last, so an
 * answer that nests one thousands deep would otherwise end in an error, and its conversation could not be opened.
 */
const MAX_QUOTES = 8;

export const renderMarkdown = (md: string): string => render(md, 0);

/** `quotes`: how many quotes this text is already inside */
function render(md: string, quotes: number): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```/);
    if (fence) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flush(); const n = Math.min(h[1].length + 1, 6); out.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push("<hr>"); continue; }
    if (line.includes("|") && i + 1 < lines.length && isRule(lines[i + 1])) {
      flush();
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : ""));
      const td = (tag: string, c: string, k: number) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ""}>${inline(c)}</${tag}>`;
      const rows: string[] = [];
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) rows.push(`<tr>${cells(lines[i]).map((c, k) => td("td", c, k)).join("")}</tr>`);
      i--;
      out.push(`<div class="md-table"><table><thead><tr>${head.map((c, k) => td("th", c, k)).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`);
      continue;
    }
    const list = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    if (list) {
      flush();
      const ordered = /\d/.test(list[1]);
      const items: string[] = [];
      for (; i < lines.length; i++) {
        const m = lines[i].match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
        if (m && /\d/.test(m[1]) === ordered) items.push(inline(m[2]));
        else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) items[items.length - 1] += "<br>" + inline(lines[i].trim());
        else break;
      }
      i--;
      out.push(`<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${x}</li>`).join("")}</${ordered ? "ol" : "ul"}>`);
      continue;
    }
    if (quotes < MAX_QUOTES && /^\s*>/.test(line)) {
      flush();
      const quote: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ""));
      i--;
      out.push(`<blockquote>${render(quote.join("\n"), quotes + 1)}</blockquote>`);
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return out.join("\n");
}
