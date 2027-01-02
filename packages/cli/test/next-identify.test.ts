import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { generate } from "../src/generate.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const SRC = `export function load(id: string) {\n  if (!id) throw new Error("Missing id");\n  return id;\n}\n`;

describe("identify from @callsign-dev/runtime/next", () => {
  it("generate imports from the Next.js entry only in projects that depend on next", async () => {
    fx = fixture({ "package.json": JSON.stringify({ dependencies: { next: "16.5.1" } }), "src/a.ts": SRC });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain('from "@callsign-dev/runtime/next"');

    fx.cleanup();
    fx = fixture({ "package.json": JSON.stringify({ dependencies: { express: "5.0.0" } }), "src/a.ts": SRC });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain('from "@callsign-dev/runtime"');
    expect(fx.read("src/a.ts")).not.toContain("/next");
  });

  it("does not carry package.json lookups from one generate call to the next", async () => {
    const source = `function load(id) {\n  if (!id) throw new Error("Missing id");\n  return id;\n}\nmodule.exports = { load };\n`;
    fx = fixture({ "package.json": JSON.stringify({ type: "commonjs" }), "src/a.js": source });
    const loaded = loadConfig(fx.root);
    let n = 0;
    const idSource = () => (++n).toString(16).toUpperCase().padStart(8, "0");
    await generate(loaded, { idSource });
    expect(fx.read("src/a.js")).toContain('require("@callsign-dev/runtime")');
    expect(fx.read("src/a.js")).not.toContain("@callsign-dev/runtime/next");

    fx.write("src/a.js", source);
    fx.write("package.json", JSON.stringify({ type: "module", dependencies: { next: "16.5.1" } }));
    await generate(loaded, { idSource });
    expect(fx.read("src/a.js")).toContain('from "@callsign-dev/runtime/next"');
    expect(fx.read("src/a.js")).not.toContain(`require("@callsign-dev/runtime`);
  });

  it("moving an import between the core runtime and its Next.js entry changes no code and no check result", async () => {
    fx = fixture({ "package.json": JSON.stringify({ dependencies: { next: "16.5.1" } }), "src/a.ts": SRC });
    // Start with the core import, as every project instrumented before this entry existed has.
    fx.write("package.json", JSON.stringify({ dependencies: {} }));
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain('from "@callsign-dev/runtime"');
    const before = (await fx.cli("list", "--json")).json;
    const regBefore = fx.read(".callsign/errors.json");

    fx.write("src/a.ts", fx.read("src/a.ts").replace('"@callsign-dev/runtime"', '"@callsign-dev/runtime/next"'));
    fx.write("package.json", JSON.stringify({ dependencies: { next: "16.5.1" } }));
    const check = await fx.cli("check", "--json");
    expect(check.code).toBe(0);
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned ?? []).toHaveLength(0);
    expect(fx.read(".callsign/errors.json")).toBe(regBefore);
    expect((await fx.cli("list", "--json")).json).toEqual(before);
    expect(fx.read("src/a.ts")).toContain('from "@callsign-dev/runtime/next"');
    expect(fx.read("src/a.ts").match(/APP-[0-9A-F]{8}/g)).toHaveLength(1);
  });

  it("the same holds for require() of the Next.js entry", async () => {
    fx = fixture({ "package.json": JSON.stringify({ dependencies: {} }), "src/a.cjs": `function load(id) {\n  if (!id) throw new Error("Missing id");\n}\nmodule.exports = { load };\n` });
    await fx.cli("generate");
    const text = fx.read("src/a.cjs");
    fx.write("src/a.cjs", text.replace('require("@callsign-dev/runtime")', 'require("@callsign-dev/runtime/next")'));
    expect((await fx.cli("check", "--json")).code).toBe(0);
    const regBefore = fx.read(".callsign/errors.json");
    await fx.cli("generate");
    expect(fx.read(".callsign/errors.json")).toBe(regBefore);
  });

  it("preserves legacy @callsign/runtime imports for existing 0.x/1.0.x projects", async () => {
    fx = fixture({
      "package.json": JSON.stringify({ dependencies: { "@callsign/runtime": "1.0.2" } }),
      "src/a.ts": `export function fail() { throw new Error("legacy"); }\n`,
    });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain('from "@callsign/runtime"');
    expect(fx.read("src/a.ts")).not.toContain("@callsign-dev/runtime");
    expect((await fx.cli("check", "--json")).code).toBe(0);

    fx.write("package.json", JSON.stringify({ dependencies: { "@callsign/runtime": "1.0.2", next: "16.5.1" } }));
    fx.write("src/b.ts", `export function failNext() { throw new Error("legacy next"); }\n`);
    await fx.cli("generate");
    expect(fx.read("src/b.ts")).toContain('from "@callsign/runtime/next"');
    expect((await fx.cli("check", "--json")).code).toBe(0);
  });
});
