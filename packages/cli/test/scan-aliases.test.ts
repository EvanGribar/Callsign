import { afterEach, describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

const outcomes = (src: string) => scanSource("a.ts", src).throws.map((t) => [t.outcome, t.skipKind]);

describe("rt.identify(...) through a namespace import or require of the runtime", () => {
  it("recognizes an identified call on a namespace import", () => {
    const s = scanSource(
      "a.ts",
      `import * as rt from "@callsign/runtime";\nfunction a() { throw rt.identify(new Error("x"), "APP-12345678"); }`,
    );
    expect(s.ambiguous).toEqual([]);
    expect(s.sites).toMatchObject([{ kind: "Error", message: "x", code: "APP-12345678" }]);
    expect(s.throws).toMatchObject([{ outcome: "registered", codes: ["APP-12345678"] }]);
  });

  it("recognizes the Next.js entry and a require() namespace", () => {
    const next = scanSource(
      "a.ts",
      `import * as rt from "@callsign/runtime/next";\nfunction a() { throw rt.identify(new Error("x"), "APP-12345678"); }`,
    );
    expect(next.ambiguous).toEqual([]);
    expect(next.sites[0]!.code).toBe("APP-12345678");
    const cjs = scanSource(
      "a.js",
      `const rt = require("@callsign/runtime");\nfunction a() { throw rt.identify(new Error("x"), "APP-12345678"); }`,
    );
    expect(cjs.ambiguous).toEqual([]);
    expect(cjs.sites[0]!.code).toBe("APP-12345678");
  });

  it("does not treat another module, a computed access, or a shadowing local as the runtime", () => {
    const codes = (src: string) => scanSource("a.ts", src).sites.map((s) => s.code);
    expect(
      codes(`import * as rt from "some-other";\nfunction a() { throw rt.identify(new Error("x"), "APP-12345678"); }`),
    ).not.toContain("APP-12345678");
    expect(
      codes(
        `import * as rt from "@callsign/runtime";\nfunction a() { throw rt["identify"](new Error("x"), "APP-12345678"); }`,
      ),
    ).not.toContain("APP-12345678");
    expect(
      codes(
        `import * as rt from "@callsign/runtime";\nfunction a(rt: any) { throw rt.identify(new Error("x"), "APP-12345678"); }`,
      ),
    ).not.toContain("APP-12345678");
  });
});

describe("const alias chains and // callsign-ignore on held errors", () => {
  it("follows const aliases to the error they hold", () => {
    expect(outcomes(`function a() { const a = new Error("x"); const b = a; throw b; }`)).toEqual([
      ["unregistered", null],
    ]);
    expect(outcomes(`function a() { const a = new Error("x"); const b = a; const c = b; throw c; }`)).toEqual([
      ["unregistered", null],
    ]);
    const s = scanSource("a.ts", `function a() { const a = new Error("x"); const b = a; throw b; }`);
    expect(s.sites).toMatchObject([{ kind: "Error", message: "x" }]);
  });

  it("still reports an alias of a parameter or caught error as a rethrow", () => {
    expect(outcomes(`function a(e: Error) { const x = e; const y = x; throw y; }`)).toEqual([["skipped", "rethrow"]]);
  });

  it("honors // callsign-ignore on the throw of a held const", () => {
    const s = scanSource(
      "a.ts",
      `function a() {\n  const err = new Error("x");\n  // callsign-ignore\n  throw err;\n}`,
    );
    expect(s.sites).toEqual([]);
    expect(s.throws.map((t) => [t.outcome, t.skipKind])).toEqual([["skipped", "ignored"]]);
  });

  it("honors // callsign-ignore on the declaration of a held const", () => {
    const decl = `function a() {\n  // callsign-ignore\n  const err = new Error("x");\n  throw err;\n}`;
    expect(scanSource("a.ts", decl).sites).toEqual([]);
    expect(outcomes(decl)).toEqual([["skipped", "ignored"]]);
    const alias = `function a() {\n  // callsign-ignore\n  const err = new Error("x");\n  const e2 = err;\n  throw e2;\n}`;
    expect(outcomes(alias)).toEqual([["skipped", "ignored"]]);
  });
});

describe("inspect with an error class imported from another file", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  it("reports the same kind and messagePattern as scan", async () => {
    fx = fixture({
      "src/errors.ts": `export class OrderError extends Error {}\n`,
      "src/orders.ts": `import { identify } from "@callsign/runtime";\nimport { OrderError } from "./errors";\nexport function f(id: string) {\n  throw new OrderError(\`Order \${id} not found\`);\n}\n`,
    });
    await fx.cli("generate");
    const code = (await fx.cli("scan", "--json")).json.sites[0].code as string;
    const scanned = (await fx.cli("scan", "--json")).json.sites[0];
    expect(scanned.messagePattern).toBe("Order ${…} not found");
    const r = await fx.cli("inspect", code, "--json");
    expect(r.json).toMatchObject({
      code,
      kind: "OrderError",
      messagePattern: "Order ${…} not found",
      sourceVerified: true,
    });
  });
});
