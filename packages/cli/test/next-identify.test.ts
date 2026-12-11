import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const SRC = `export function load(id: string) {\n  if (!id) throw new Error("Missing id");\n  return id;\n}\n`;

describe("identify from @callsign/runtime/next", () => {
  it("generate imports from the Next.js entry only in projects that depend on next", async () => {
    fx = fixture({ "package.json": JSON.stringify({ dependencies: { next: "16.5.1" } }), "src/a.ts": SRC });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain('from "@callsign/runtime/next"');

    fx.cleanup();
    fx = fixture({ "package.json": JSON.stringify({ dependencies: { express: "5.0.0" } }), "src/a.ts": SRC });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain('from "@callsign/runtime"');
    expect(fx.read("src/a.ts")).not.toContain("/next");
  });

  it("moving an import between the core runtime and its Next.js entry changes no code and no check result", async () => {
    fx = fixture({ "package.json": JSON.stringify({ dependencies: { next: "16.5.1" } }), "src/a.ts": SRC.replace("throw new Error", "throw new Error") });
    // Start with the core import, as every project instrumented before this entry existed has.
    fx.write("package.json", JSON.stringify({ dependencies: {} }));
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain('from "@callsign/runtime"');
    const before = (await fx.cli("list", "--json")).json;
    const regBefore = fx.read(".callsign/errors.json");

    fx.write("src/a.ts", fx.read("src/a.ts").replace('"@callsign/runtime"', '"@callsign/runtime/next"'));
    fx.write("package.json", JSON.stringify({ dependencies: { next: "16.5.1" } }));
    const check = await fx.cli("check", "--json");
    expect(check.code).toBe(0);
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned ?? []).toHaveLength(0);
    expect(fx.read(".callsign/errors.json")).toBe(regBefore);
    expect((await fx.cli("list", "--json")).json).toEqual(before);
    expect(fx.read("src/a.ts")).toContain('from "@callsign/runtime/next"');
    expect(fx.read("src/a.ts").match(/APP-[0-9A-F]{8}/g)).toHaveLength(1);
  });

  it("the same holds for require() of the Next.js entry", async () => {
    fx = fixture({ "package.json": JSON.stringify({ dependencies: {} }), "src/a.cjs": `function load(id) {\n  if (!id) throw new Error("Missing id");\n}\nmodule.exports = { load };\n` });
    await fx.cli("generate");
    const text = fx.read("src/a.cjs");
    fx.write("src/a.cjs", text.replace('require("@callsign/runtime")', 'require("@callsign/runtime/next")'));
    expect((await fx.cli("check", "--json")).code).toBe(0);
    const regBefore = fx.read(".callsign/errors.json");
    await fx.cli("generate");
    expect(fx.read(".callsign/errors.json")).toBe(regBefore);
  });
});
