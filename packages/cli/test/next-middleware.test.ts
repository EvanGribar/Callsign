import { afterEach, describe, expect, it } from "vitest";
import { codesIn, fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

async function generated(source: string) {
  fx = fixture({ "src/a.ts": source });
  await fx.cli("generate");
  return fx.read("src/a.ts");
}

describe("errors passed to a middleware's next()", () => {
  it("get codes, created in place or held in a const", async () => {
    const out = await generated(
      `export function a(req: any, res: any, next: (e?: unknown) => void) {\n  if (!req) return next(new Error("no request"));\n  const err = new TypeError("held");\n  next(err);\n}\n`,
    );
    expect(codesIn(out)).toHaveLength(2);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it.each([
    ["nothing or a route", `export function b(next: any) { next(); next("route"); }\n`],
    ["another value", `export function b(next: any, page: number) { next(new Date()); next(page + 1); next({ value: 1 }); }\n`],
    ["a member called next", `export function b(subscriber: any) { subscriber.next(new Error("x")); }\n`],
    ["a next that is not a parameter", `const next = (x: unknown) => x;\nexport function b() { next(new Error("x")); }\n`],
  ])("are not touched: %s", async (_name, source) => {
    expect(await generated(source)).toBe(source);
  });
});
