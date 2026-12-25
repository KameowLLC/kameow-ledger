// Every text the owner reads is said through src/i18n.ts, so that it is in the language of whoever reads it. The types see
// to it that such a text is in every language's file. What they cannot see is a Chinese text that goes to a page without
// it, and a text in a language's file that nothing says any more: this reads the code for both. It runs in Node, because
// the parser does not run in the Workers runtime: node --test test/texts.test.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SyntaxKind as K } from "typescript/ast";
import { API } from "typescript/sync";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHINESE = /[\p{Script=Han}（）「」、，。；：？！]/u;

/** What is written for an AI, not for the owner: its instructions and its tools' descriptions stay in Chinese */
const FOR_AN_AI = new Set([
  "src/ai/classifier.ts", "src/ai-view.ts", "src/reminders-ai.ts", "src/rule-conditions.ts",
  "src/command/agent.ts", "src/command/proposals.ts", "src/command/run.ts", "src/command/tools.ts",
]);

const files = (dir) =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : []));

const api = new API({ cwd: ROOT });
/** What a value goes into, past what only chooses it: a ? b : c, a ?? b, (a) */
const holder = (n) => ([K.ConditionalExpression, K.BinaryExpression, K.ParenthesizedExpression].includes(n.parent.kind) ? holder(n.parent) : n.parent);
/** The function a call names; "" for anything else */
const called = (n) => (n?.kind === K.CallExpression && n.expression.kind === K.Identifier ? n.expression.text : "");
/** Whether a literal is a value put into a text: { name: "…" } of say, msg or rich, an item of listOf, a fact of dots */
function isValue(n) {
  const at = holder(n);
  if (at.kind === K.PropertyAssignment) return ["say", "msg", "rich"].includes(called(at.parent.parent));
  return ["dots", "sentences"].includes(called(at)) || (at.kind === K.ArrayLiteralExpression && called(at.parent) === "listOf");
}
/** Every literal of a file: its text, what it goes into (a kind of node), whether that is another text, and its line */
function literals(file) {
  const src = readFileSync(join(ROOT, file), "utf8");
  const found = [];
  const visit = (n) => {
    const text =
      n.kind === K.StringLiteral || n.kind === K.NoSubstitutionTemplateLiteral ? n.text
      : n.kind === K.TemplateExpression ? [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join("${…}")
      : n.kind === K.JsxText ? src.slice(n.pos, n.end).trim()
      : null;
    if (text) found.push({ text, kind: n.kind, in: holder(n).kind, value: isValue(n), at: `${file}:${src.slice(0, n.end).split("\n").length}` });
    n.forEachChild((x) => { visit(x); });
  };
  visit(api.createSourceFile(file, src).sourceFile);
  return found;
}

/** Each language by its own name (LANGS in src/i18n.ts), the same whatever language the page is in */
const OWN_NAMES = new Set(readFileSync(join(ROOT, "src/i18n.ts"), "utf8").match(/ LANGS = \{(.*?)\}/s)[1].match(/[^":,\s]+/g));

const CATALOGUE = "src/i18n/en.ts";
/** The texts there are: every key of the catalogue. Each line of it is a key and its translation */
const texts = new Set(literals(CATALOGUE).filter((l, i) => i % 2 === 0).map((l) => l.text));
const code = files("src").filter((f) => !f.startsWith("src/i18n/")).map((f) => [f, literals(f)]);

test("a Chinese text gets to a page only through src/i18n.ts", () => {
  const bare = code
    .filter(([f]) => !FOR_AN_AI.has(f))
    .flatMap(([, ls]) => ls)
    .filter((l) => CHINESE.test(l.text) && !OWN_NAMES.has(l.text) && !(l.kind === K.StringLiteral && texts.has(l.text) && l.in !== K.JsxAttribute && l.in !== K.JsxExpression))
    .map((l) => `${l.at} ${l.text}`);
  assert.deepEqual(bare, []);
});

test("a text calls the owner 你: 負責人 is only what an AI is told of them", () => {
  const theirs = code.filter(([f]) => !FOR_AN_AI.has(f)).flatMap(([, ls]) => ls).filter((l) => l.text.includes("負責人")).map((l) => `${l.at} ${l.text}`);
  assert.deepEqual(theirs, []);
});

test("a word in Latin letters gets to a page that way too, where it is a text: AI is KI in German", () => {
  const bare = code.flatMap(([, ls]) => ls).filter((l) => l.kind === K.JsxText && texts.has(l.text)).map((l) => `${l.at} ${l.text}`);
  assert.deepEqual(bare, []);
});

test("a Chinese text that is a value in another one is said, or a Message", () => {
  const bare = code.flatMap(([, ls]) => ls).filter((l) => l.value && CHINESE.test(l.text)).map((l) => `${l.at} ${l.text}`);
  assert.deepEqual(bare, []);
});

test("every text in a language's file is one the pages, the mails or the ledger's first data say", () => {
  const said = new Set(code.flatMap(([, ls]) => ls.map((l) => l.text)));
  const seeds = readdirSync(join(ROOT, "migrations")).map((f) => readFileSync(join(ROOT, "migrations", f), "utf8")).join("\n");
  assert.deepEqual([...texts].filter((t) => !said.has(t) && !seeds.includes(`'${t}'`)), []);
});
