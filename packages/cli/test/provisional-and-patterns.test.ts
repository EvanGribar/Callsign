import { describe, expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixture } from "./helpers.js";

describe("template literal message patterns", () => {
  const pattern = (src: string) => scanSource("a.ts", src).sites.map((s) => [s.message, s.messagePattern]);

  it("keeps the fixed text and marks substitutions, without evaluating them", () => {
    expect(pattern("function f(id: string) { throw new Error(`Order ${id} not found`); }")).toEqual([
      [null, "Order ${…} not found"],
    ]);
    expect(pattern("function f() { throw new Error(`a ${sideEffect()} b ${1 + 2} c`); }")).toEqual([
      [null, "a ${…} b ${…} c"],
    ]);
    expect(pattern("function f(a: string) { throw new TypeError(`${a}: bad`); }")).toEqual([[null, "${…}: bad"]]);
  });

  it("leaves static messages alone and gives no pattern when nothing is fixed", () => {
    expect(pattern('function f() { throw new Error("plain"); }')).toEqual([["plain", null]]);
    expect(pattern("function f() { throw new Error(`no substitutions`); }")).toEqual([["no substitutions", null]]);
    expect(pattern("function f(m: string) { throw new Error(`${m}`); }")).toEqual([[null, null]]);
    expect(pattern("function f(m: string) { throw new Error(m); }")).toEqual([[null, null]]);
  });

  it("works for custom classes, Error() calls and identified sites", () => {
    expect(pattern("class E extends Error {}\nfunction f(i: number) { throw new E(`Item ${i} missing`); }")).toEqual([
      [null, "Item ${…} missing"],
    ]);
    expect(pattern("function f(i: number) { throw Error(`Item ${i} missing`); }")).toEqual([
      [null, "Item ${…} missing"],
    ]);
    expect(
      pattern(
        'import { identify } from "@callsign/runtime";\nfunction f(i: number) { throw identify(new Error(`Item ${i}`), "APP-8F29C2A1"); }',
      ),
    ).toEqual([[null, "Item ${…}"]]);
  });

  it("never changes the registry: message stays null and the registry has no pattern field", async () => {
    const f = fixture({ "src/a.ts": "export function f(id: string) { throw new Error(`Order ${id} not found`); }\n" });
    try {
      await f.cli("generate");
      const reg = JSON.parse(f.read(".callsign/errors.json"));
      const [code, entry] = Object.entries<any>(reg.errors)[0]!;
      expect(entry).toEqual({ status: "active", file: "src/a.ts", symbol: "f", kind: "Error", message: null });
      const r = (await f.cli("inspect", code, "--json")).json;
      expect(r.message).toBeNull();
      expect(r.messagePattern).toBe("Order ${…} not found");
      expect((await f.cli("inspect", code)).out).toMatch(/Message:\s+Order \$\{…\} not found/);
      expect((await f.cli("scan", "--json")).json.sites[0].messagePattern).toBe("Order ${…} not found");
      expect((await f.cli("check", "--json")).json.ok).toBe(true);
    } finally {
      f.cleanup();
    }
  });
});

describe("generate --dry-run labels its codes provisional", () => {
  const SRC = 'export function a() { throw new Error("a"); }\nexport function b() { throw new Error("b"); }\n';

  it("marks the result, every assigned entry and the text output", async () => {
    const f = fixture({ "src/a.ts": SRC });
    try {
      const dry = await f.cli("generate", "--dry-run", "--json");
      expect(dry.json.provisional).toBe(true);
      expect(dry.json.provisionalNotice).toMatch(/provisional/);
      expect(dry.json.assigned.length).toBe(2);
      expect(dry.json.assigned.every((a: any) => a.provisional === true)).toBe(true);
      const text = await f.cli("generate", "--dry-run");
      expect(text.out.match(/\(provisional\)/g)).toHaveLength(2);
      expect(text.out).toMatch(/provisional previews/);
    } finally {
      f.cleanup();
    }
  });

  it("a real run is not provisional, and its codes differ from the preview (random by design)", async () => {
    const f = fixture({ "src/a.ts": SRC });
    try {
      const dry = (await f.cli("generate", "--dry-run", "--json")).json;
      const real = (await f.cli("generate", "--json")).json;
      expect(real.provisional).toBe(false);
      expect(real.provisionalNotice).toBeNull();
      expect(real.assigned.every((a: any) => a.provisional === false)).toBe(true);
      const previewed = dry.assigned.map((a: any) => a.code);
      expect(real.assigned.map((a: any) => a.code).some((c: string) => previewed.includes(c))).toBe(false);
      expect((await f.cli("generate")).out).not.toMatch(/provisional/);
    } finally {
      f.cleanup();
    }
  });

  it("a dry run writes nothing", async () => {
    const f = fixture({ "src/a.ts": SRC });
    try {
      await f.cli("generate", "--dry-run");
      expect(f.read("src/a.ts")).toBe(SRC);
    } finally {
      f.cleanup();
    }
  });
});
