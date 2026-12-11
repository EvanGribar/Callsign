import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeSource, type ExposureFinding } from "../src/exposure.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const OWN = "APP-AAAAAAAA";
const OTHER = "APP-BBBBBBBB";
const GONE = "APP-CCCCCCCC";
const PRED = "APP-EEEEEEEE"; // retired, and recorded for this very failure site (a.ts, f)
const NEW = "APP-DDDDDDDD"; // in the namespace, not in the registry
const registry = {
  schemaVersion: 1,
  namespace: "APP",
  errors: {
    [OWN]: { status: "active", file: "a.ts", symbol: "f", kind: "annotation", message: "x" },
    [OTHER]: { status: "active", file: "a.ts", symbol: "g", kind: "annotation", message: "y" },
    [GONE]: { status: "retired", file: "a.ts", symbol: "h", kind: "annotation", message: "z" },
    [PRED]: { status: "retired", type: "failure-site", file: "src/a.ts", symbol: "f", kind: "annotation", message: "w" },
  },
} as never;

const fn = (body: string, mark = `// callsign:failure ${OWN} Save failed`, head = "") => `${head}export function f(e: unknown) {\n  try { run(); } catch {\n    ${mark}\n${body}\n  }\n}\n`;
const analyze = (source: string): ExposureFinding[] => analyzeSource("src/a.ts", source, registry, "APP").findings;
const one = (source: string): ExposureFinding => {
  const f = analyze(source);
  expect(f).toHaveLength(1);
  return f[0]!;
};

describe("exposure: what counts as shown", () => {
  it("a code in a string, a template or a same-file constant is referenced", () => {
    expect(one(fn(`    return show("x", "${OWN}");`)).status).toBe("referenced");
    expect(one(fn(`    return \`Failed (${OWN})\`;`)).status).toBe("referenced");
    const viaConst = one(fn("    return show(MESSAGE_CODE);", undefined, `const MESSAGE_CODE = "${OWN}";\n`));
    expect(viaConst.status).toBe("referenced");
    expect(viaConst.references[0]!.via).toBe("constant");
    expect(one(fn("    return show(CODE);", undefined, `export const CODE = \`${OWN}\`;\n`)).status).toBe("referenced");
  });

  it("every finding says visibility is unverified", () => {
    expect(one(fn(`    return "${OWN}";`)).visibility).toBe("unverified");
  });

  it("a code in a comment, in another function or glued to other characters is not a reference", () => {
    expect(one(fn(`    // shown as ${OWN} later\n    return null;`)).status).toBe("not-referenced");
    const other = `${fn("    return null;")}export function other() { return "${OWN}"; }\n`;
    expect(one(other).status).toBe("not-referenced");
    expect(one(fn(`    return "X${OWN}" + "${OWN}-extra";`)).status).toBe("not-referenced");
  });
});

describe("exposure: intent decides how a missing code is described, never whether it fails", () => {
  it("internal is fine, unspecified is info, user-facing is a warning", () => {
    const body = "    return null;";
    expect(one(fn(body, `// callsign:failure[internal] ${OWN} Queue full`))).toMatchObject({ intent: "internal", status: "not-referenced", severity: "ok" });
    expect(one(fn(body))).toMatchObject({ intent: "unspecified", severity: "info" });
    expect(one(fn(body, `// callsign:failure[user-facing] ${OWN} Save failed`))).toMatchObject({ intent: "user-facing", severity: "warning" });
  });

  it("an unknown bracket is not intent: it stays part of the label, but is reported, never silently ignored", () => {
    const r = analyzeSource("src/a.ts", fn("    return null;", `// callsign:failure[internl] ${OWN} Save failed`), registry, "APP");
    expect(r.findings[0]!.intent).toBe("unspecified");
    expect(r.findings[0]!.severity).not.toBe("violation");
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]).toMatchObject({ type: "invalid-intent", line: 3 });
    expect(r.diagnostics[0]!.message).toContain("[internl]");
    // Valid intent, no bracket, and a bracket in the label after a space raise nothing.
    for (const mark of [`// callsign:failure[internal] ${OWN} x`, `// callsign:failure ${OWN} x`, `// callsign:failure ${OWN} [see docs]`]) {
      expect(analyzeSource("src/a.ts", fn("    return null;", mark), registry, "APP").diagnostics).toEqual([]);
    }
  });
});

describe("exposure: other codes are not mistakes by themselves", () => {
  it("showing its own code and another registered one is fine", () => {
    const f = one(fn(`    return show("${OWN}", "${OTHER}");`));
    expect(f.status).toBe("referenced");
    expect(f.severity).toBe("ok");
  });

  it("another registered code instead of its own is ambiguous, not a violation", () => {
    const f = one(fn(`    return show("${OTHER}");`));
    expect(f.status).toBe("ambiguous");
    expect(f.severity).toBe("warning");
  });

  it("an unknown code in the namespace is a warning only, and another namespace is ignored", () => {
    const u = one(fn(`    return show("${NEW}");`));
    expect(u).toMatchObject({ status: "not-referenced", severity: "warning" });
    const ext = one(fn(`    return show("STRIPE-12345678");`));
    expect(ext.status).toBe("not-referenced");
    expect(ext.references[0]!.kind).toBe("other-namespace");
    expect(ext.severity).toBe("info");
  });

  it("a retired code is a violation only when the registry says it was this failure's own earlier code", () => {
    expect(one(fn(`    return show("${PRED}");`))).toMatchObject({ status: "stale-reference", severity: "violation" });
    // A legacy mapping that also shows the current code is not stale.
    expect(one(fn(`    return show("${OWN}", { legacy: "${PRED}" });`))).toMatchObject({ status: "referenced", severity: "warning" });
  });

  it("any other retired code may be a historical mapping, comparison or recovery path: a warning only", () => {
    expect(one(fn(`    return show("${GONE}");`))).toMatchObject({ status: "ambiguous", severity: "warning" });
    expect(one(fn(`    if (e.code === "${GONE}") return recover();\n    return null;`))).toMatchObject({ status: "ambiguous", severity: "warning" });
  });
});

describe("exposure: ambiguity is reported, never guessed", () => {
  it("several marks in one function", () => {
    const f = analyze(fn(`    // callsign:failure ${OTHER} Second\n    return show("${GONE}", "${OWN}");`));
    expect(f).toHaveLength(2);
    expect(f.every((x) => x.status === "ambiguous" && x.severity === "warning")).toBe(true);
  });

  it("the code only inside a nested function", () => {
    const f = one(fn(`    const render = () => show("${OWN}");\n    return render();`));
    expect(f.status).toBe("ambiguous");
  });

  it("a retired code only inside a nested function is not judged", () => {
    const f = one(fn(`    const render = () => show("${GONE}");\n    return render();`));
    expect(f.status).toBe("not-referenced");
    expect(f.severity).not.toBe("violation");
  });

  it("external, dynamic and shadowed codes are not resolved", () => {
    expect(one(fn("    return show(IMPORTED_CODE);", undefined, `import { IMPORTED_CODE } from "./codes";\n`)).status).toBe("not-referenced");
    expect(one(fn(`    return show("APP-" + suffix);`)).status).toBe("not-referenced");
    const shadow = one(fn("    return show(CODE);", undefined, `const CODE = "${OWN}";\n`).replace("(e: unknown)", "(CODE: string)"));
    expect(shadow.status).toBe("not-referenced"); // CODE here is the parameter
  });

  it("a catch parameter, a nested function's parameter and a local variable shadow a module constant", () => {
    const head = `const CODE = "${OWN}";\n`;
    const viaCatch = `${head}export function f() {\n  try { run(); } catch (CODE) {\n    // callsign:failure ${OWN} Save failed\n    return show(CODE);\n  }\n}\n`;
    expect(one(viaCatch).status).toBe("not-referenced");
    const viaInner = `${head}export function f() {\n  try { run(); } catch {\n    // callsign:failure ${OWN} Save failed\n    return [1].map((CODE) => show(CODE));\n  }\n}\n`;
    expect(one(viaInner).status).toBe("not-referenced");
    const viaLocal = `${head}export function f() {\n  try { run(); } catch {\n    // callsign:failure ${OWN} Save failed\n    const CODE = compute();\n    return show(CODE);\n  }\n}\n`;
    expect(one(viaLocal).status).toBe("not-referenced");
  });

  it("a name declared in an enclosing function shadows the module constant", () => {
    const src = `const CODE = "${OWN}";\nexport function outer(CODE: string) {\n  return function f() {\n    try { run(); } catch {\n      // callsign:failure ${OWN} Save failed\n      return show(CODE);\n    }\n  };\n}\n`;
    expect(one(src).status).toBe("not-referenced");
    const outerLocal = `const CODE = "${OWN}";\nexport function outer() {\n  const CODE = pick();\n  return () => {\n    try { run(); } catch {\n      // callsign:failure ${OWN} Save failed\n      return show(CODE);\n    }\n  };\n}\n`;
    expect(one(outerLocal).status).toBe("not-referenced");
  });

  it("a mark outside any function, and a mark with no code yet", () => {
    expect(one(`// callsign:failure ${OWN} top level\nexport const x = 1;\n`).status).toBe("ambiguous");
    expect(one(fn("    return null;", "// callsign:failure Save failed")).status).toBe("unassigned");
  });
});

let fx: Fixture;
afterEach(() => fx?.cleanup());
const MARKED = (shown: string) => `export async function save() {\n  try {\n    await fetch("/x");\n  } catch (e) {\n    // callsign:failure[user-facing] Save failed\n    return ${shown};\n  }\n}\n`;

describe("callsign exposure and check", () => {
  it("assigns the code after the intent and reports on it, report only", async () => {
    fx = fixture({ "src/a.ts": MARKED('"Could not save"') });
    await fx.cli("generate");
    const src = fx.read("src/a.ts");
    expect(src).toMatch(/\/\/ callsign:failure\[user-facing\] APP-[0-9A-F]{8} Save failed/);
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    expect(Object.values(reg.errors as Record<string, { message: string }>)[0]!.message).toBe("Save failed");
    const r = await fx.cli("exposure", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ command: "exposure", ok: true, scope: "failure-annotations" });
    expect(r.json.summary).toMatchObject({ failureAnnotations: 1, violations: 0, warnings: 1 });
    expect(r.json.findings[0]).toMatchObject({ status: "not-referenced", intent: "user-facing", visibility: "unverified" });
    expect(r.out).not.toContain("proves");
  });

  it("reports a stale reference without failing, and check only fails in strict mode", async () => {
    fx = fixture({ "src/a.ts": MARKED('"Could not save"') });
    await fx.cli("generate");
    const code = /APP-[0-9A-F]{8}/.exec(fx.read("src/a.ts"))![0];
    // The registry records an older, retired code of this very failure (same file and function).
    const oldCode = "APP-EEEEEEEE";
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    const mine = reg.errors[code];
    reg.errors[oldCode] = { ...mine, status: "retired" };
    fx.write(".callsign/errors.json", `${JSON.stringify(reg, null, 2)}\n`);
    fx.write("src/a.ts", fx.read("src/a.ts").replace('"Could not save"', `"Could not save (${oldCode})"`));

    const rep = await fx.cli("exposure", "--json");
    expect(rep.code).toBe(0);
    expect(rep.json.findings[0]).toMatchObject({ code, status: "stale-reference", severity: "violation" });
    expect((await fx.cli("check")).code).toBe(0); // default: unchanged

    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"], exposure: "strict" }));
    const strict = await fx.cli("check", "--json");
    expect(strict.code).toBe(1);
    expect(strict.json.issues.map((i: any) => i.type)).toEqual(["stale-code-reference"]);
    expect(strict.json.issues[0].fix.action).toBe("update-shown-code");

    // Fixing the message clears it.
    fx.write("src/a.ts", fx.read("src/a.ts").replace(`(${oldCode})`, `(${code})`));
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("strict mode never fails on warnings, ambiguity or unknown codes", async () => {
    fx = fixture({ "src/a.ts": MARKED('"Could not save (APP-12345678)"') }, { namespace: "APP", include: ["src/**/*.ts"], exposure: "strict" });
    await fx.cli("generate");
    expect((await fx.cli("check")).code).toBe(0);
    const r = await fx.cli("exposure", "--json");
    expect(r.json.findings[0].severity).toBe("warning");
  });

  it("reads only source files: not docs, manifests, declarations or generated files", async () => {
    const mark = `// callsign:failure ${OWN} Save failed`;
    fx = fixture({
      "src/a.ts": MARKED('"x"'),
      "docs/guide.md": `${mark}\n`,
      "src/types.d.ts": `export function f(): void;\n${mark}\n`,
      "src/gen.ts": `// @generated by a tool\nexport function g() {\n  try { run(); } catch {\n    ${mark}\n    return "${GONE}";\n  }\n}\n`,
      ".callsign/manifests/callsign-manifest-1.0.0.json": `{"x":"${mark}"}`,
    });
    await fx.cli("generate");
    const r = await fx.cli("exposure", "--json");
    expect(r.json.findings.map((f: any) => f.file)).toEqual(["src/a.ts"]);
  });

  it("says plainly when there is nothing to check", async () => {
    fx = fixture({ "src/a.ts": `export function f() {\n  throw new Error("x");\n}\n` });
    const r = await fx.cli("exposure");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Failure annotations: 0");
  });
});

describe("exposure: Next.js error pages", () => {
  const READS = `"use client";\nimport { readErrorReport } from "@callsign/runtime/next/client";\nexport default function E({ error }) {\n  const r = readErrorReport(error);\n  return <p>{r.code}</p>;\n}\n`;
  const SILENT = `"use client";\nexport default function E() {\n  return <p>Something went wrong</p>;\n}\n`;

  it("reports whether an error page reads a code, as a note and never as a failure", async () => {
    fx = fixture(
      { "app/error.tsx": READS, "app/orders/error.tsx": SILENT, "app/global-error.tsx": SILENT, "app/page.tsx": "export default function P() { return null; }\n", "src/a.ts": MARKED('"x"') },
      { namespace: "APP", include: ["src/**/*.ts", "app/**/*.tsx"], exposure: "strict" },
    );
    await fx.cli("generate");
    const r = await fx.cli("exposure", "--json");
    expect(r.code).toBe(0);
    const by = Object.fromEntries(r.json.boundaries.map((b: any) => [b.file, b]));
    expect(by["app/error.tsx"]).toMatchObject({ kind: "error", status: "reads-code", severity: "ok", visibility: "unverified" });
    expect(by["app/orders/error.tsx"]).toMatchObject({ status: "does-not-read-code", severity: "info" });
    expect(by["app/global-error.tsx"]).toMatchObject({ kind: "global-error", status: "does-not-read-code" });
    expect(Object.keys(by)).toHaveLength(3);
    expect((await fx.cli("check")).code).toBe(0); // never fails, even in strict mode
    expect(r.json.summary.violations).toBe(0);
  });

  it("is conservative: comments, strings, unused imports and unparseable files never count as reading", async () => {
    const F = (body: string) => `"use client";\n${body}\nexport default function E() { return <p>x</p>; }\n`;
    fx = fixture(
      {
        "app/a/error.tsx": F(`// readErrorReport(error)\n/* findErrorCode(error) */`),
        "app/b/error.tsx": F(`import { readErrorReport } from "@callsign/runtime/next/client";`),
        "app/c/error.tsx": F(`const s = "readErrorReport(error)";`),
        "app/d/error.tsx": F(`import * as rt from "@callsign/runtime/next/client";\nrt.readErrorReport(1);`),
        "app/e/error.tsx": F(`const rt = require("@callsign/runtime/next/client");\nrt.readErrorReport(1);`),
        "app/f/error.tsx": `export default function E( {{{`,
        "app/g/error.tsx": F(`import { readErrorReport as r } from "@callsign/runtime/next/client";\nr(1);`),
      },
      { namespace: "APP", include: ["app/**/*.tsx"] },
    );
    const r = await fx.cli("exposure", "--json");
    const by = Object.fromEntries(r.json.boundaries.map((b: any) => [b.file, b.status]));
    expect(by["app/a/error.tsx"]).toBe("does-not-read-code");
    expect(by["app/b/error.tsx"]).toBe("does-not-read-code");
    expect(by["app/c/error.tsx"]).toBe("does-not-read-code");
    expect(by["app/d/error.tsx"]).toBe("unclear");
    expect(by["app/e/error.tsx"]).toBe("unclear");
    expect(by["app/f/error.tsx"]).toBe("unclear");
    expect(by["app/g/error.tsx"]).toBe("reads-code");
  });

  it("only looks at error pages under an app/ folder, and says reading is not showing", async () => {
    fx = fixture({ "app/error.tsx": SILENT, "src/error.ts": SILENT, "lib/app-error.ts": SILENT }, { namespace: "APP", include: ["**/*.{ts,tsx}"] });
    const r = await fx.cli("exposure");
    expect(r.out).toContain("app/error.tsx");
    expect(r.out).not.toContain("src/error.ts");
    expect(r.out).toContain("Reading is not showing");
  });
});
