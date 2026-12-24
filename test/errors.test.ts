// What an unexpected error leaves in the Cloudflare logs (src/lib/errors.ts): what kind it is and where it was thrown,
// never its message, which can name a payee, an amount or a day.
import { describe, expect, it } from "vitest";
import { msg } from "../src/i18n";
import { LedgerError, forLog } from "../src/lib/errors";

const SECRET = "Example Vendor -$49.00";

describe("forLog", () => {
  it("names the kind and the code's own lines, not the message", () => {
    const s = forLog(new TypeError(SECRET));
    expect(s).toMatch(/^TypeError\n +at .*errors\.test\.ts/);
    expect(s).not.toContain("Example Vendor");
    // A subclass by its class, a DOMException by its name
    expect(forLog(new LedgerError(msg("{name}：{value}", { name: "x", value: SECRET })))).toMatch(/^LedgerError\n +at [^]*(?<!Example Vendor[^]*)$/);
    expect(forLog(new DOMException(SECRET, "TimeoutError"))).toMatch(/^TimeoutError/);
  });

  it("a message with lines like the code's own is left out whole", () => {
    const s = forLog(new Error(`first\n    at ${SECRET} (x.js:1:2)\nlast`));
    expect(s).toMatch(/^Error\n +at .*errors\.test\.ts/);
    expect(s).not.toContain("Example Vendor");
  });

  it("a message changed after the error was made leaves no lines, rather than the old message", () => {
    const e = new Error(SECRET);
    expect(e.stack).toContain(SECRET); // here a stack is made when it is first read
    e.message = "changed";
    expect(forLog(e)).toBe("Error");
  });

  it("goes on to the cause; a cause that leads back to itself ends", () => {
    const e = new Error(SECRET, { cause: new RangeError(SECRET) });
    expect(forLog(e)).toMatch(/^Error\n +at [^]*\ncaused by RangeError\n +at /);
    const loop = new Error(SECRET);
    loop.cause = loop;
    expect(forLog(loop).match(/caused by/g)!.length).toBeLessThan(10);
    expect(forLog(loop)).not.toContain("Example Vendor");
  });

  it("something thrown that is not an error is named by its type alone", () => {
    expect(forLog(SECRET)).toBe("string");
    expect(forLog({ payee: SECRET })).toBe("object");
    expect(forLog(undefined)).toBe("undefined");
  });
});
