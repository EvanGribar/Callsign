import { afterEach, describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { codesIn, fixture, type Fixture } from "./helpers.js";

const RT = `import { identify } from "@callsign/runtime";\n`;

describe("lexical scope: shadowed Error", () => {
  it("ignores `new Error` when Error is a local, import, class, param or catch binding", () => {
    const cases = [
      `import { Error } from "./errors";\nthrow new Error("x");`,
      `class Error {}\nthrow new Error("x");`,
      `function f(Error) { throw new Error("x"); }`,
      `function f() { const Error = Object; throw new Error("x"); }`,
      `function f() { var { Error } = globalThis as any; if (1) { throw new Error("x"); } }`,
      `try {} catch (Error) { throw new Error("x"); }`,
      `function f() { function Error() {} throw new Error("x"); }`,
      `const g = (TypeError: any) => { throw new TypeError("x"); };`,
      `enum Error { A }\nfunction f() { throw new (Error as any)("x"); }`,
    ];
    for (const src of cases) expect(scanSource("a.ts", src).sites, src).toEqual([]);
  });

  it("still detects the global Error outside the shadowing scope", () => {
    const s = scanSource(
      "a.ts",
      `function f() { const Error = Object; return Error; }\nfunction g() { throw new Error("global"); }\n{ let TypeError = 1; }\nthrow new TypeError("t");`,
    );
    expect(s.sites.map((x) => x.message)).toEqual(["global", "t"]);
  });
});

describe("lexical scope: shadowed identify", () => {
  it("does not treat a locally shadowed identify() as the runtime helper", () => {
    const s = scanSource(
      "a.ts",
      `${RT}function f(identify: any) { throw identify(new Error("x"), "APP-00000001"); }\nfunction g() { throw identify(new Error("y"), "APP-00000002"); }`,
    );
    expect(s.sites.map((x) => x.code)).toEqual(["APP-00000002"]);
  });

  it("ignores type-only imports of identify", () => {
    const s = scanSource(
      "a.ts",
      `import type { identify } from "@callsign/runtime";\nthrow identify(new Error("x"), "APP-00000001");`,
    );
    expect(s.sites).toEqual([]);
  });

  it("marks sites where the imported identify is shadowed as unusable", () => {
    const s = scanSource(
      "a.ts",
      `${RT}function f(identify: any) { throw new Error("x"); }\nfunction g() { throw new Error("y"); }`,
    );
    expect(s.sites.map((x) => [x.message, x.identifyUsable])).toEqual([
      ["x", false],
      ["y", true],
    ]);
  });
});

describe("generate: scope safety", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  it("skips sites where identify is shadowed and wraps the rest", async () => {
    fx = fixture({
      "src/a.ts": `${RT}export function f(identify: (x: unknown) => void) {\n  throw new Error("shadowed");\n}\nexport function g() {\n  throw new Error("ok");\n}\n`,
    });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(1);
    expect(r.json.assigned.map((a: { message: string }) => a.message)).toEqual(["ok"]);
    expect(r.json.skipped).toEqual([
      expect.objectContaining({ file: "src/a.ts", line: 3, reason: expect.stringContaining("shadowed") }),
    ]);
    const text = fx.read("src/a.ts");
    expect(text).toContain(`throw new Error("shadowed");`);
    expect(codesIn(text)).toHaveLength(1);
  });

  it("picks an unused local name when identify is declared anywhere in the file", async () => {
    fx = fixture({
      "src/a.ts": `export function f() {\n  const identify = 1;\n  return identify;\n}\nexport function g() {\n  throw new Error("x");\n}\n`,
      "src/b.ts": `const identify = 1, callsignIdentify = 2;\nexport function g() {\n  throw new Error("x");\n}\n`,
    });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toContain(`import { identify as callsignIdentify } from "@callsign/runtime";`);
    expect(fx.read("src/b.ts")).toContain(`import { identify as __callsignIdentify } from "@callsign/runtime";`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("leaves files with a shadowed Error untouched", async () => {
    const src = `import { Error } from "./errors";\nexport function f() {\n  throw new Error("custom");\n}\n`;
    fx = fixture({ "src/a.ts": src, "src/errors.ts": "export class Error extends globalThis.Error {}\n" });
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned).toEqual([]);
    expect(fx.read("src/a.ts")).toBe(src);
  });
});
