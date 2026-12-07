import { describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";

const RT = `import { identify } from "@resolve-errors/runtime";\n`;

describe("scanSource: detection", () => {
  it("finds throw new Error(...) and built-in subclasses", () => {
    const s = scanSource(
      "a.ts",
      `
      function a() { throw new Error("a"); }
      function b() { throw new TypeError(\`b\`); }
      function c(x: number) { throw new RangeError("c" + x); }
    `,
    );
    expect(s.sites.map((x) => [x.kind, x.symbol, x.message, x.code])).toEqual([
      ["Error", "a", "a", null],
      ["TypeError", "b", "b", null],
      ["RangeError", "c", null, null],
    ]);
  });

  it("ignores errors that are not thrown directly, custom classes and text in strings/comments", () => {
    const s = scanSource(
      "a.ts",
      `
      class MyError extends Error {}
      const e = new Error("not thrown");
      function f() { throw new MyError("custom"); }
      function g() { throw e; }
      // throw new Error("comment")
      const str = 'throw new Error("string")';
    `,
    );
    expect(s.sites).toEqual([]);
  });

  it("recognizes identify() only when imported from the runtime", () => {
    const withImport = scanSource("a.ts", `${RT}function f() { throw identify(new Error("x"), "APP-8F29C2A1"); }`);
    expect(withImport.sites).toHaveLength(1);
    expect(withImport.sites[0]).toMatchObject({ code: "APP-8F29C2A1", kind: "Error", symbol: "f", message: "x" });

    const aliased = scanSource(
      "a.ts",
      `import { identify as tag } from "@resolve-errors/runtime";\nthrow tag(new Error("x"), "APP-00000001");`,
    );
    expect(aliased.sites[0]?.code).toBe("APP-00000001");

    const required = scanSource(
      "a.cjs",
      `const { identify } = require("@resolve-errors/runtime");\nthrow identify(new Error("x"), "APP-00000002");`,
    );
    expect(required.sites[0]?.code).toBe("APP-00000002");

    // A user-defined identify() is not ours.
    const foreign = scanSource("a.ts", `function identify(e: any, c: string) { return e; }\nthrow identify(new Error("x"), "APP-00000003");`);
    expect(foreign.sites).toEqual([]);
  });

  it("names enclosing symbols for methods, arrows and object members", () => {
    const s = scanSource(
      "a.tsx",
      `
      class Cart { add() { throw new Error("1"); } }
      const handler = async () => { throw new Error("2"); };
      const api = { get() { throw new Error("3"); }, post: () => { throw new Error("4"); } };
      export default function () { throw new Error("5"); }
      export function View() { return <div onClick={() => { throw new Error("6"); }} />; }
      throw new Error("7");
    `,
    );
    expect(s.sites.map((x) => x.symbol)).toEqual(["Cart.add", "handler", "get", "post", "default", "View", null]);
  });

  it("parses JS, JSX and TS generics", () => {
    expect(scanSource("a.js", `export const C = () => <b>{x}</b>; function f(){ throw new Error("a"); }`).sites).toHaveLength(1);
    expect(scanSource("a.ts", `const id = <T,>(v: T) => v; function f(){ throw new Error("a"); }`).sites).toHaveLength(1);
  });

  it("throws on invalid syntax rather than reporting an empty scan", () => {
    expect(() => scanSource("a.ts", `function (`)).toThrow();
  });

  it("is deterministic", () => {
    const src = `function a(){ throw new Error("a"); } function b(){ throw new Error("b"); }`;
    expect(scanSource("a.ts", src).sites).toEqual(scanSource("a.ts", src).sites);
  });
});
