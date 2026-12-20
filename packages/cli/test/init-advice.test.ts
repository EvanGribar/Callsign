import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

/** `n` throws whose constructor is a variable: Callsign cannot prove they create an error. */
const unproven = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `export function f${i}(C: new (m: string) => Error) {\n  throw new C("m${i}");\n}\n`,
  ).join("\n");

describe("init advice on unproven throws", () => {
  it("says nothing to do when every throw is provable", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` }, null);
    const r = (await fx.cli("init", "--json")).json;
    expect(r.advice).toMatchObject({
      unprovenThrows: 0,
      enforcement: "default",
      recommended: "default",
      nextSteps: [],
      examples: [],
    });
    expect((await fx.cli("init")).out).not.toContain("unproven");
  });

  it("recommends strict when there are few, and lists where they are", async () => {
    fx = fixture({ "src/a.ts": unproven(2) }, null);
    const r = (await fx.cli("init", "--json")).json;
    expect(r.advice).toMatchObject({ unprovenThrows: 2, enforcement: "default", recommended: "strict" });
    expect(r.advice.examples).toHaveLength(2);
    expect(r.advice.examples[0]).toMatchObject({ file: "src/a.ts", line: 2 });
    expect(r.advice.nextSteps.join("\n")).toContain('"enforcement": "strict"');
    const text = (await fx.cli("init")).out;
    expect(text).toContain("2 unproven throws");
    expect(text).toContain("src/a.ts:2");
    expect(text).toContain("Recommended enforcement: strict");
  });

  it("recommends baseline when there are too many to resolve at once, capping the examples", async () => {
    fx = fixture({ "src/a.ts": unproven(8) }, null);
    const r = (await fx.cli("init", "--json")).json;
    expect(r.advice).toMatchObject({ unprovenThrows: 8, recommended: "baseline" });
    expect(r.advice.examples).toHaveLength(5);
    expect(r.advice.nextSteps.join("\n")).toContain("callsign baseline");
    expect((await fx.cli("init")).out).toContain("and 3 more");
  });

  it("does not change the config or the source", async () => {
    fx = fixture({ "src/a.ts": unproven(8) }, null);
    await fx.cli("init", "--json");
    expect(JSON.parse(fx.read("callsign.config.json")).enforcement).toBeUndefined();
    expect(fx.read("src/a.ts")).toBe(unproven(8));
  });

  it("reports an existing strict config without recommending a change", async () => {
    fx = fixture({ "src/a.ts": unproven(8) }, { namespace: "APP", enforcement: "strict" });
    const r = (await fx.cli("init", "--json")).json;
    expect(r.advice).toMatchObject({ enforcement: "strict", recommended: "strict", nextSteps: [] });
    expect((await fx.cli("init")).out).not.toContain("Recommended enforcement");
  });
});
