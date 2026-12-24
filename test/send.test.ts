// What becomes of a form once it is sent, on the server's side (src/views/send.tsx). What the owner then sees is in
// e2e/send.e2e.ts.
import { raw } from "hono/html";
import { beforeEach, describe, expect, it } from "vitest";
import { Send, SendButton } from "../src/views/send";
import { freshDb, post } from "./helpers";

beforeEach(freshDb);

describe("a form that is sent", () => {
  it("leads to a # on the page that is open by another address of that page: the browser would only scroll to it", async () => {
    const send = async (path: string, fields: Record<string, string>, from: string) => {
      const res = await post(path, fields, { headers: { "HX-Request": "true", "HX-Current-URL": `http://localhost${from}` } });
      expect(res.status).toBe(200);
      return res.headers.get("HX-Redirect");
    };
    const NEW = { kind: "expense", name: "Example", description: "Example", irs_ref: "", sort_order: "" };
    expect(await send("/categories", { ...NEW, code: "7990" }, "/categories")).toBe("/categories?#cat-7990");
    // From that address, the plain one is another
    expect(await send("/categories", { ...NEW, code: "7991" }, "/categories?#cat-7990")).toBe("/categories#cat-7991");
    expect(await send("/categories", { ...NEW, code: "7992" }, "/categories#cat-7991")).toBe("/categories?#cat-7992");
    // One switched off shows on the list with the 停用 ones, which may be open already
    expect(await send("/categories/7992", NEW, "/categories")).toBe("/categories?inactive=1#cat-7992");
    expect(await send("/categories/7992", NEW, "/categories?inactive=1")).toBe("/categories?inactive=1&#cat-7992");
    // Another page, or none said: as the route answered
    expect(await send("/categories", { ...NEW, code: "7993" }, "/categories?new=1")).toBe("/categories#cat-7993");
    expect((await post("/categories", { ...NEW, code: "7994" }, { headers: { "HX-Request": "true" } })).headers.get("HX-Redirect")).toBe("/categories#cat-7994");
  });

  it("is redirected as any other when the browser itself sent it", async () => {
    const res = await post("/deadlines", { title: "Example renewal", due_date: "2030-06-01" });
    expect([res.status, res.headers.get("Location"), res.headers.get("HX-Redirect")]).toEqual([303, "/deadlines?category=other", null]);
  });

  it("goes to one address with the script and without it, and locks its buttons meanwhile", async () => {
    const text = async (node: unknown) => ((await node) as { toString(): string }).toString();
    const other = raw(await text(SendButton({ to: "/x/other", confirm: "Sure?", children: "Other" })));
    const html = await text(Send({ to: "/x", replace: "#a", children: other }));
    expect(html).toContain('method="post" action="/x"');
    expect(html).toContain('hx-post="/x"');
    expect(html).toContain('hx-sync="this:drop" hx-target="#a" hx-swap="outerHTML"');
    expect(html).toContain('hx-disabled-elt="form[action=&#39;/x&#39;] button[type=submit]"');
    expect(html).toContain('<button type="submit" formaction="/x/other" formnovalidate="" data-confirm="Sure?">Other</button>');
  });
});

it("no page sends a form another way", () => {
  const sources = import.meta.glob("../src/**/*.tsx", { query: "?raw", import: "default", eager: true });
  const own = Object.entries(sources).filter(([, code]) => /method="post"|hx-(post|put|patch|delete)/.test(code)).map(([path]) => path);
  expect(Object.keys(sources).length).toBeGreaterThan(10);
  expect(own).toEqual(["../src/views/send.tsx"]);
});
