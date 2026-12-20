import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { generate } from "../src/generate.js";
import { codesIn, fixture, type Fixture } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = resolve(here, "../../runtime");

let fx: Fixture;
afterEach(() => fx?.cleanup());

const CHECKOUT = `"use server";
import { db } from "./db";

export async function processPayment(amount: number) {
  if (amount <= 0) {
    throw new Error("Payment processing failed");
  }
  return db;
}
`;

describe("generate", () => {
  it("keeps a late import intact when wrapping throws on both sides", async () => {
    const src = `export function f() { throw new Error("before"); }
import "./db"; // keep
export function g() { throw new Error("after"); }
`;
    fx = fixture({ "src/a.ts": src, "src/db.ts": "export {};\n" });
    const result = await fx.cli("generate", "--json");
    expect(result.code).toBe(0);
    expect(result.json.assigned).toHaveLength(2);
    const out = fx.read("src/a.ts");
    expect(out).toContain(`import "./db"; // keep\nimport { identify } from "@callsign/runtime";\n`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("instruments supported errors, adds the import after directives/imports, and writes the registry", async () => {
    fx = fixture({ "src/checkout.ts": CHECKOUT, "src/db.ts": "export const db = 1;\n" });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(0);
    expect(r.json.assigned).toHaveLength(1);

    const out = fx.read("src/checkout.ts");
    const [code] = codesIn(out);
    expect(out).toBe(
      CHECKOUT.replace(
        `import { db } from "./db";`,
        `import { db } from "./db";\nimport { identify } from "@callsign/runtime";`,
      ).replace(
        `throw new Error("Payment processing failed");`,
        `throw identify(new Error("Payment processing failed"), "${code}");`,
      ),
    );
    expect(out.startsWith(`"use server";`)).toBe(true);

    const registry = JSON.parse(fx.read(".callsign/errors.json"));
    expect(registry).toEqual({
      schemaVersion: 1,
      namespace: "APP",
      errors: {
        [code!]: {
          status: "active",
          file: "src/checkout.ts",
          symbol: "processPayment",
          kind: "Error",
          message: "Payment processing failed",
        },
      },
    });
  });

  it("keeps a comment that ends the last import's line on that line", async () => {
    // Found by the real-world compatibility benchmark (Hono's src/jsx/dom/render.ts).
    const src = `import { db } from "./db" // dom-specific\nexport const f = () => {\n  throw new Error("x");\n};\n`;
    fx = fixture({
      "src/a.ts": src,
      "src/b.js": `"use strict"; /* a */ // keep\nfunction g() {\n  throw new Error("y");\n}\n`,
      "src/db.ts": "export const db = 1;\n",
    });
    expect((await fx.cli("generate", "--json")).code).toBe(0);
    expect(fx.read("src/a.ts").split("\n").slice(0, 2)).toEqual([
      `import { db } from "./db" // dom-specific`,
      `import { identify } from "@callsign/runtime";`,
    ]);
    expect(fx.read("src/b.js").split("\n").slice(0, 2)).toEqual([
      `"use strict"; /* a */ // keep`,
      `const { identify } = require("@callsign/runtime");`,
    ]);
  });

  it("--dry-run reports changes without writing anything", async () => {
    fx = fixture({ "src/checkout.ts": CHECKOUT });
    const r = await fx.cli("generate", "--dry-run", "--json");
    expect(r.json.assigned).toHaveLength(1);
    expect(r.json.registry.changed).toBe(true);
    expect(fx.read("src/checkout.ts")).toBe(CHECKOUT);
    expect(() => fx.read(".callsign/errors.json")).toThrow();
  });

  it("is idempotent", async () => {
    fx = fixture({ "src/checkout.ts": CHECKOUT, "src/x.js": `module.exports = () => { throw new Error("x"); };\n` });
    await fx.cli("generate");
    const first = [fx.read("src/checkout.ts"), fx.read("src/x.js"), fx.read(".callsign/errors.json")];
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned).toEqual([]);
    expect(r.json.filesChanged).toEqual([]);
    expect(r.json.registry.changed).toBe(false);
    expect([fx.read("src/checkout.ts"), fx.read("src/x.js"), fx.read(".callsign/errors.json")]).toEqual(first);
  });

  it("uses require() in CommonJS files and an alias when `identify` is taken", async () => {
    fx = fixture({
      "src/a.cjs": `const fs = require("fs");\nexports.a = () => { throw new Error("a"); };\n`,
      "src/b.ts": `import { identify } from "./other";\nexport function b() { identify(); throw new Error("b"); }\n`,
    });
    await fx.cli("generate");
    expect(fx.read("src/a.cjs")).toMatch(/^const \{ identify \} = require\("@callsign\/runtime"\);\n\nconst fs/);
    expect(fx.read("src/b.ts")).toContain(`import { identify as callsignIdentify } from "@callsign/runtime";`);
    expect(fx.read("src/b.ts")).toMatch(/throw callsignIdentify\(new Error\("b"\), "APP-[0-9A-F]{8}"\)/);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("refuses to change anything when a file fails to parse", async () => {
    fx = fixture({ "src/ok.ts": CHECKOUT, "src/broken.ts": "function (" });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(1);
    expect(r.json.problems).toHaveLength(1);
    expect(fx.read("src/ok.ts")).toBe(CHECKOUT);
  });

  it("never reuses identifiers, including retired ones", async () => {
    fx = fixture({ "src/a.ts": `export function a(){ throw new Error("a"); }\n` });
    const ids = ["AAAAAAAA", "AAAAAAAA", "BBBBBBBB"];
    await generate(loadConfig(fx.root), { idSource: () => ids.shift()! });
    expect(codesIn(fx.read("src/a.ts"))).toEqual(["APP-AAAAAAAA"]);
    fx.write("src/a.ts", `export function a(){}\nexport function b(){ throw new Error("b"); }\n`);
    const again = ["AAAAAAAA", "CCCCCCCC"];
    await generate(loadConfig(fx.root), { idSource: () => again.shift()! });
    expect(codesIn(fx.read("src/a.ts"))).toEqual(["APP-CCCCCCCC"]);
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    expect(reg.errors["APP-AAAAAAAA"].status).toBe("retired");
  });
});

describe("identifier stability", () => {
  async function setup() {
    fx = fixture({ "src/payments/checkout.ts": CHECKOUT, "src/payments/db.ts": "export const db = 1;\n" });
    await fx.cli("generate");
    return codesIn(fx.read("src/payments/checkout.ts"))[0]!;
  }

  it("preserves identifiers across file renames, message edits and line shifts", async () => {
    const code = await setup();
    fx.move("src/payments/checkout.ts", "src/billing/pay.ts");
    fx.write(
      "src/billing/pay.ts",
      "// moved\n\n\n" +
        fx
          .read("src/billing/pay.ts")
          .replace("Payment processing failed", "Card declined")
          .replace("./db", "../payments/db"),
    );

    const before = await fx.cli("check", "--json");
    expect(before.code).toBe(1);
    expect(before.json.issues).toEqual([
      expect.objectContaining({
        type: "registry-out-of-date",
        file: "src/billing/pay.ts",
        code,
        message: `${code} has changed (file, message)`,
      }),
    ]);

    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned).toEqual([]);
    expect(r.json.registry.changes).toEqual([{ code, change: "updated", fields: ["file", "message"] }]);
    expect((await fx.cli("check")).code).toBe(0);

    const inspected = await fx.cli("inspect", code, "--json");
    expect(inspected.json).toMatchObject({
      ok: true,
      code,
      status: "active",
      source: { file: "src/billing/pay.ts", line: 10, symbol: "processPayment" },
      message: "Card declined",
      sourceVerified: true,
    });
  });

  it("retires identifiers whose error was removed", async () => {
    const code = await setup();
    fx.write("src/payments/checkout.ts", "export const nothing = 1;\n");
    await fx.cli("generate");
    const listed = await fx.cli("list", "--status", "retired", "--json");
    expect(listed.json.errors.map((e: { code: string }) => e.code)).toEqual([code]);
    expect((await fx.cli("inspect", code, "--json")).json.status).toBe("retired");
  });

  it("detects copied identifiers and does not silently reassign them", async () => {
    const code = await setup();
    fx.write(
      "src/payments/copy.ts",
      `import { identify } from "@callsign/runtime";\nexport function refund(){ throw identify(new Error("Payment processing failed"), "${code}"); }\n`,
    );
    const c = await fx.cli("check", "--json");
    expect(c.code).toBe(1);
    expect(c.json.issues.filter((i: { type: string }) => i.type === "duplicate-identifier")).toHaveLength(2);

    const g = await fx.cli("generate", "--json");
    expect(g.code).toBe(1);
    expect(g.json.duplicates[0].code).toBe(code);
    expect(codesIn(fx.read("src/payments/copy.ts"))).toEqual([code]);
  });
});

describe("check", () => {
  it("passes on a clean project and fails on new unidentified errors", async () => {
    fx = fixture({ "src/a.ts": `export function a(){ throw new Error("a"); }\n` });
    await fx.cli("generate");
    expect((await fx.cli("check")).code).toBe(0);

    fx.write("src/auth/login.ts", `\nexport function login(){\n  throw new Error("Unauthorized");\n}\n`);
    const r = await fx.cli("check", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues).toEqual([
      {
        type: "missing-identifier",
        file: "src/auth/login.ts",
        line: 3,
        message: "Missing error identifier",
        fix: {
          action: "generate",
          command: "callsign generate --json",
          autoFixable: true,
          instructions: expect.any(String),
        },
      },
    ]);
    expect(r.json.autoFixable).toBe(true);
    expect(r.json.scope).toEqual({ mode: "full", base: null, fallbackReason: null });
    const human = await fx.cli("check");
    expect(human.out).toContain("src/auth/login.ts:3\n  Missing error identifier\n  Fix: Run `callsign generate`");
  });

  it("flags invalid identifiers, a missing registry, and a corrupt registry", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";\nthrow identify(new Error("a"), "OTHER-12345678");\nthrow identify(new Error("b"), "APP-12345678");\n`,
    });
    let r = await fx.cli("check", "--json");
    expect(r.json.issues.map((i: { type: string }) => i.type).sort()).toEqual([
      "invalid-identifier",
      "registry-missing",
    ]);

    fx.write(".callsign/errors.json", "{ nope");
    r = await fx.cli("check", "--json");
    expect(r.json.issues.map((i: { type: string }) => i.type)).toContain("registry-invalid");
  });

  it("does not modify files", async () => {
    fx = fixture({ "src/a.ts": CHECKOUT });
    await fx.cli("check");
    expect(fx.read("src/a.ts")).toBe(CHECKOUT);
    expect(() => fx.read(".callsign/errors.json")).toThrow();
  });
});

describe("CLI contract", () => {
  it("reports invalid config with exit code 2 and structured JSON", async () => {
    fx = fixture({}, { namespace: "lower", bogus: true });
    const r = await fx.cli("check", "--json");
    expect(r.code).toBe(2);
    expect(r.json.ok).toBe(false);
    expect(r.json.error.type).toBe("config-invalid");
    expect(r.json.error.details.length).toBeGreaterThan(0);
  });

  it("init creates a config and summarizes the project", async () => {
    fx = fixture({ "src/a.ts": CHECKOUT }, null);
    const r = await fx.cli("init", "--namespace", "SHOP", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ok: true, configCreated: true, namespace: "SHOP", summary: { unidentified: 1 } });
    expect(JSON.parse(fx.read("callsign.config.json")).namespace).toBe("SHOP");
  });

  it("inspect returns not-found for unknown codes", async () => {
    fx = fixture({});
    const r = await fx.cli("inspect", "APP-00000000", "--json");
    expect(r.code).toBe(1);
    expect(r.json.error.type).toBe("not-found");
  });

  it("manifest lists identifiers with current lines", async () => {
    fx = fixture({ "src/checkout.ts": CHECKOUT });
    await fx.cli("generate");
    const r = await fx.cli("manifest", "--release", "1.2.0");
    const m = JSON.parse(r.out);
    const [code] = codesIn(fx.read("src/checkout.ts"));
    expect(m).toMatchObject({ schemaVersion: 1, namespace: "APP", release: "1.2.0" });
    expect(m.errors[code!]).toEqual({
      file: "src/checkout.ts",
      line: 7,
      symbol: "processPayment",
      kind: "Error",
      message: "Payment processing failed",
    });
  });
});

describe("behavior preservation (end to end)", () => {
  it("instrumented code still throws the same error, now carrying its identifier", async () => {
    fx = fixture({
      "src/app.mjs": `export function pay(n) {\n  if (n <= 0) throw new TypeError("bad amount", { cause: n });\n  return n;\n}\n`,
      "src/legacy.cjs": `exports.load = () => { throw new Error("legacy"); };\n`,
    });
    await fx.cli("generate");
    mkdirSync(join(fx.root, "node_modules/@callsign"), { recursive: true });
    symlinkSync(runtimeDir, join(fx.root, "node_modules/@callsign/runtime"), "junction");

    const script = `
      import { getErrorCode } from "@callsign/runtime";
      import { pay } from "./src/app.mjs";
      import { createRequire } from "node:module";
      const { load } = createRequire(import.meta.url)("./src/legacy.cjs");
      const out = [];
      try { pay(0); } catch (e) { out.push(e instanceof TypeError, e.message, e.cause, getErrorCode(e)); }
      try { load(); } catch (e) { out.push(e.message, getErrorCode(e)); }
      out.push(pay(5));
      console.log(JSON.stringify(out));
    `;
    fx.write("run.mjs", script);
    const result = JSON.parse(execFileSync(process.execPath, [join(fx.root, "run.mjs")], { cwd: fx.root }).toString());
    const [appCode] = codesIn(fx.read("src/app.mjs"));
    const [legacyCode] = codesIn(fx.read("src/legacy.cjs"));
    expect(result).toEqual([true, "bad amount", 0, appCode, "legacy", legacyCode, 5]);
  });
});
