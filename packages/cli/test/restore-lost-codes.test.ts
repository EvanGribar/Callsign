import { afterEach, describe, expect, it } from "vitest";
import { codesIn, fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const registry = () => JSON.parse(fx.read(".callsign/errors.json"));
/** Drop every identify() wrapper, as a rewrite of the function would. */
const unwrap = (text: string) => text.replace(/identify\((new [A-Za-z]+\([^()]*\)), "APP-[0-9A-F]{8}"\)/g, "$1");

async function project(source: string) {
  fx = fixture({ "src/a.ts": source });
  await fx.cli("generate");
  return { code: codesIn(fx.read("src/a.ts"))[0]!, before: fx.read(".callsign/errors.json") };
}

const SOURCE = `export function f() { throw new Error("card declined"); }\n`;

describe("an error that lost its identify() wrapper", () => {
  it("gets the same code back, and the registry does not change", async () => {
    const { code, before } = await project(SOURCE);
    fx.write("src/a.ts", unwrap(fx.read("src/a.ts")));

    const dry = await fx.cli("generate", "--dry-run", "--json");
    expect(dry.json.restored).toEqual([expect.objectContaining({ code, file: "src/a.ts" })]);
    expect(dry.json.assigned).toEqual([]);

    const run = await fx.cli("generate");
    expect(run.out).toContain("given the same code back");
    expect(codesIn(fx.read("src/a.ts"))).toEqual([code]);
    expect(fx.read(".callsign/errors.json")).toBe(before);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("is restored by check --fix, and reported as restored", async () => {
    const { code } = await project(SOURCE);
    fx.write("src/a.ts", unwrap(fx.read("src/a.ts")));
    const run = await fx.cli("check", "--fix");
    expect(run.code).toBe(0);
    expect(run.out).toContain("1 lost identifier restored");
    expect(codesIn(fx.read("src/a.ts"))).toEqual([code]);
  });

  it.each([
    ["the message changed", (s: string) => s.replace("card declined", "card expired")],
    ["the error class changed", (s: string) => s.replace("new Error", "new TypeError")],
    ["the function changed", (s: string) => s.replace("function f", "function g")],
    ["two errors match the record", (s: string) => s + s.replace("export function f", "export default function f")],
  ])("gets a new code when %s", async (_name, edit) => {
    const { code } = await project(SOURCE);
    fx.write("src/a.ts", edit(unwrap(fx.read("src/a.ts"))));
    await fx.cli("generate");
    expect(codesIn(fx.read("src/a.ts"))).not.toContain(code);
    expect(registry().errors[code].status).toBe("retired");
  });

  it("gets a new code when the message is not written out in full", async () => {
    const { code } = await project("export function f(id: string) { throw new Error(`no order ${id}`); }\n");
    fx.write("src/a.ts", "export function f(id: string) { throw new Error(`no user ${id}`); }\n");
    await fx.cli("generate");
    expect(codesIn(fx.read("src/a.ts"))).not.toContain(code);
  });
});
