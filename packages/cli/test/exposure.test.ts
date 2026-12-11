import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeSource, type ExposureFinding } from "../src/exposure.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const OWN = "APP-AAAAAAAA";
const OTHER = "APP-BBBBBBBB";
const GONE = "APP-CCCCCCCC";
const NEW = "APP-DDDDDDDD"; // in the namespace, not in the registry
const registry = {
  schemaVersion: 1,
  namespace: "APP",
  errors: {
    [OWN]: { status: "active", file: "a.ts", symbol: "f", kind: "annotation", message: "x" },
    [OTHER]: { status: "active", file: "a.ts", symbol: "g", kind: "annotation", message: "y" },
    [GONE]: { status: "retired", file: "a.ts", symbol: "h", kind: "annotation", message: "z" },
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

  it("an unknown bracket is not intent: it stays part of the label, as before", () => {
    const f = one(fn("    return null;", `// callsign:failure[urgent] ${OWN} Save failed`));
    expect(f.intent).toBe("unspecified");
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

  it("a retired code is the only violation, and only when the code itself is absent", () => {
    expect(one(fn(`    return show("${GONE}");`))).toMatchObject({ status: "stale-reference", severity: "violation" });
    // A legacy mapping that also shows the current code is not stale.
    expect(one(fn(`    return show("${OWN}", { legacy: "${GONE}" });`))).toMatchObject({ status: "referenced", severity: "warning" });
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
    // Retire a code that the message still shows.
    fx.write("src/b.ts", `export function old() {\n  // callsign:failure Old\n  return 1;\n}\n`);
    await fx.cli("generate");
    const oldCode = /APP-[0-9A-F]{8}/.exec(fx.read("src/b.ts"))![0];
    fx.write("src/b.ts", `export function old() {\n  return 1;\n}\n`);
    await fx.cli("generate"); // oldCode is retired now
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
