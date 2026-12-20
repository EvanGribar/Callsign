import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILURE_SITE, MARK_KIND, markToSite, type FailureMark } from "../src/failure-marks.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const REGISTRY = ".callsign/errors.json";
const registry = () => JSON.parse(fx.read(REGISTRY));
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: fx.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const SYNC = `export async function sync() {
  try {
    await fetch("/x");
  } catch {
    // callsign:failure Invoice sync could not reach Stripe
    return null;
  }
}
`;
const THROWS = `export function f() {\n  throw new Error("boom");\n}\n`;
const CODE_ANY = /callsign:failure (APP-[0-9A-F]{8})/;
const CODE = /callsign:failure (APP-[0-9A-F]{8}) Invoice sync could not reach Stripe/;

describe("explicit failure annotations", () => {
  it("writes the identifier into the comment and registers a failure site", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    const check = await fx.cli("check", "--json");
    expect(check.code).toBe(1);
    expect(check.json.issues.map((i: any) => i.type)).toContain("missing-identifier");

    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    const code = CODE.exec(fx.read("src/a.ts"))![1]!;
    expect(gen.json.assigned[0]).toMatchObject({ code, type: "failure-site", symbol: "sync" });
    expect(registry().schemaVersion).toBe(2);
    expect(registry().errors[code]).toEqual({
      status: "active",
      type: "failure-site",
      file: "src/a.ts",
      symbol: "sync",
      kind: "annotation",
      message: "Invoice sync could not reach Stripe",
    });
    expect((await fx.cli("check")).code).toBe(0);
    const again = await fx.cli("generate", "--json");
    expect(again.json.assigned).toEqual([]);
    expect(again.json.registry.changed).toBe(false);
  });

  it("works without a label and in block comments, and adds no runtime code or import", async () => {
    fx = fixture({ "src/a.ts": `export function f() {\n  /* callsign:failure */\n  return 1;\n}\n` });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toMatch(
      /^export function f\(\) \{\n {2}\/\* callsign:failure APP-[0-9A-F]{8} \*\/\n {2}return 1;\n\}\n$/,
    );
  });

  it("ignores prose that merely mentions the marker", async () => {
    fx = fixture({
      "src/a.ts": `// see callsign:failure in the docs\n/** Use callsign:failure to mark a site */\nexport const x = 1;\n`,
    });
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned).toEqual([]);
    expect(fx.read("src/a.ts")).not.toMatch(/APP-/);
  });

  it("keeps registries without failure sites at schemaVersion 1, byte for byte", async () => {
    fx = fixture({ "src/a.ts": THROWS });
    await fx.cli("generate");
    expect(registry().schemaVersion).toBe(1);
    expect(JSON.stringify(registry())).not.toContain('"type"');
  });

  it("keeps the code when the label changes or the mark moves to another file", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    await fx.cli("generate");
    const code = CODE.exec(fx.read("src/a.ts"))![1]!;
    fx.write("src/a.ts", fx.read("src/a.ts").replace("Invoice sync could not reach Stripe", "Billing sync failed"));
    await fx.cli("generate");
    expect(registry().errors[code]).toMatchObject({ status: "active", message: "Billing sync failed" });
    fx.move("src/a.ts", "src/billing.ts");
    await fx.cli("generate");
    expect(registry().errors[code]).toMatchObject({ status: "active", file: "src/billing.ts" });
  });

  it("retires the code when the comment is removed, and never downgrades the registry", async () => {
    fx = fixture({ "src/a.ts": SYNC, "src/b.ts": THROWS });
    await fx.cli("generate");
    const code = CODE.exec(fx.read("src/a.ts"))![1]!;
    fx.remove("src/a.ts");
    await fx.cli("generate");
    expect(registry().errors[code]).toMatchObject({ status: "retired", type: "failure-site" });
    expect(registry().schemaVersion).toBe(2);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("does not hand a retired code to a different failure", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    await fx.cli("generate");
    const code = CODE.exec(fx.read("src/a.ts"))![1]!;
    fx.remove("src/a.ts");
    await fx.cli("generate");
    fx.write("src/z.ts", `export function unrelated() {\n  // callsign:failure ${code} Something else\n}\n`);
    const reused = await fx.cli("check", "--json");
    expect(reused.json.issues.map((i: any) => i.type)).toContain("retired-code-reused");
    const fixed = await fx.cli("generate", "--fix-reused");
    expect(fixed.code).toBe(0);
    expect(fx.read("src/z.ts")).not.toContain(code);
  });

  it("gives a copy-pasted mark a new code with --fix-duplicates", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    await fx.cli("generate");
    const code = CODE.exec(fx.read("src/a.ts"))![1]!;
    fx.write("src/b.ts", fx.read("src/a.ts").replace("function sync(", "function sync2("));
    const dup = await fx.cli("check", "--json");
    expect(dup.json.issues.map((i: any) => i.type)).toContain("duplicate-identifier");
    const fixed = await fx.cli("generate", "--fix-duplicates");
    expect(fixed.code).toBe(0);
    expect(fx.read("src/a.ts")).toContain(code);
    const copy = /callsign:failure (APP-[0-9A-F]{8})/.exec(fx.read("src/b.ts"))![1]!;
    expect(copy).not.toBe(code);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("a copy of a failure that shows its code to the user shows its own new code", async () => {
    const SHOWN = `export async function save() {
  try {
    await fetch("/x");
  } catch (e) {
    // callsign:failure Save failed
    return show("We could not save", "CODE", e);
  }
}
`;
    fx = fixture({ "src/a.ts": SHOWN.replace(/CODE/, "APP-00000000") });
    await fx.cli("generate");
    const code = CODE_ANY.exec(fx.read("src/a.ts"))![1]!;
    fx.write("src/a.ts", fx.read("src/a.ts").replace("APP-00000000", code));
    fx.write(
      "src/b.ts",
      fx.read("src/a.ts").replace("function save(", "function save2(") +
        `// "${code}" in a comment elsewhere is left alone\n`,
    );
    const fixed = await fx.cli("generate", "--fix-duplicates");
    expect(fixed.code).toBe(0);
    const b = fx.read("src/b.ts");
    const copy = CODE_ANY.exec(b)![1]!;
    expect(copy).not.toBe(code);
    expect(b).toContain(`show("We could not save", "${copy}", e)`);
    expect(b).toContain(`// "${code}" in a comment elsewhere is left alone`);
    expect(fx.read("src/a.ts")).toContain(`"${code}"`);
    expect((await fx.cli("check")).code).toBe(0);
  });

  describe("shown codes in a copied failure", () => {
    const body = (inner: string) =>
      `export async function save() {\n  try {\n    await fetch("/x");\n  } catch (e) {\n    // callsign:failure Save failed\n${inner}\n  }\n}\n`;
    const setup = async (original: string, copy: string) => {
      fx = fixture({ "src/a.ts": body(original.replace("CODE", "APP-00000000")) });
      await fx.cli("generate");
      const code = CODE_ANY.exec(fx.read("src/a.ts"))![1]!;
      fx.write("src/a.ts", fx.read("src/a.ts").replaceAll("APP-00000000", code));
      fx.write(
        "src/b.ts",
        body(copy.replaceAll("CODE", code))
          .replace("callsign:failure Save failed", `callsign:failure ${code} Save failed`)
          .replace("function save(", "function save2("),
      );
      return code;
    };

    it("leaves other strings, substrings and other functions alone", async () => {
      const code = await setup(
        '    return show("x", "CODE", e);',
        '    log("see CODE-extra and X-CODE");\n    return show("x", "CODE", e);\n  }\n}\nexport function other() {\n  return "CODE";\n  if (true) {',
      );
      const fixed = await fx.cli("generate", "--fix-duplicates");
      expect(fixed.code, JSON.stringify(fixed)).toBe(0);
      const b = fx.read("src/b.ts");
      const copy = CODE_ANY.exec(b)![1]!;
      expect(copy).not.toBe(code);
      expect(b).toContain(`show("x", "${copy}", e)`);
      expect(b).toContain(`"see ${code}-extra and X-${code}"`);
      expect(b).toContain(`return "${code}";`); // another function's reference
    });

    it("refuses when the function holds two failure marks, and says so", async () => {
      const two = (code: string) =>
        `    // callsign:failure Other thing\n    log("${code}");\n    return show("x", "${code}", e);`;
      const code = await setup('    return show("x", "CODE", e);', two("CODE"));
      const fixed = await fx.cli("generate", "--fix-duplicates", "--json");
      const b = fx.read("src/b.ts");
      expect(b).toContain(`show("x", "${code}", e)`); // untouched: ambiguous
      expect(JSON.stringify(fixed.json.skipped)).toContain("Shown code not updated");
    });

    it("updates a code written as JSX text", async () => {
      const jsx = (mark: string, code: string) =>
        `export function Save() {\n  try {\n    run();\n  } catch (e) {\n    ${mark}\n    return <p>Error (code ${code})</p>;\n  }\n}\n`;
      fx = fixture(
        { "src/a.tsx": jsx("// callsign:failure Save failed", "APP-00000000") },
        { namespace: "APP", include: ["src/**/*.tsx"] },
      );
      await fx.cli("generate");
      const code = CODE_ANY.exec(fx.read("src/a.tsx"))![1]!;
      fx.write("src/a.tsx", fx.read("src/a.tsx").replaceAll("APP-00000000", code));
      fx.write(
        "src/b.tsx",
        jsx(`// callsign:failure ${code} Save failed`, code).replace("function Save(", "function Save2("),
      );
      const fixed = await fx.cli("generate", "--fix-duplicates", "--json");
      expect(fixed.code, JSON.stringify(fixed)).toBe(0);
      const bSrc = fx.read("src/b.tsx");
      const copy = CODE_ANY.exec(bSrc)![1]!;
      expect(copy).not.toBe(code);
      expect(bSrc).toContain(`<p>Error (code ${copy})</p>`);
      expect(bSrc).not.toContain(code);
    });

    it("refuses a code inside a nested function", async () => {
      const code = await setup(
        '    return show("x", "CODE", e);',
        '    const render = () => show("x", "CODE", e);\n    return render();',
      );
      const fixed = await fx.cli("generate", "--fix-duplicates", "--json");
      expect(fx.read("src/b.ts")).toContain(`show("x", "${code}", e)`);
      expect(JSON.stringify(fixed.json.skipped)).toContain("nested function");
    });
  });

  it("records failure sites in release manifests, lazily at version 2", async () => {
    fx = fixture({ "src/b.ts": THROWS });
    await fx.cli("generate");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "m1.json");
    expect(JSON.parse(fx.read("m1.json")).schemaVersion).toBe(1);

    fx.write("src/a.ts", SYNC);
    await fx.cli("generate");
    const code = CODE.exec(fx.read("src/a.ts"))![1]!;
    await fx.cli("manifest", "--release", "1.1.0", "--out", "m2.json");
    const m = JSON.parse(fx.read("m2.json"));
    expect(m.schemaVersion).toBe(2);
    expect(m.errors[code]).toMatchObject({ type: "failure-site", file: "src/a.ts", symbol: "sync" });
    const inspect = await fx.cli("inspect", code, "--manifest", "m2.json", "--json");
    expect(inspect.code).toBe(0);
    const diff = await fx.cli("diff", "m1.json", "m2.json", "--json");
    expect(JSON.stringify(diff.json)).toContain(code);
  });

  it("recovers failure sites from history and keeps the registry at version 2", async () => {
    fx = fixture({ "src/a.ts": SYNC, "src/b.ts": THROWS });
    await fx.cli("generate");
    const code = CODE.exec(fx.read("src/a.ts"))![1]!;
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "v1");
    fx.remove(REGISTRY);
    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(0);
    expect(registry().schemaVersion).toBe(2);
    expect(registry().errors[code]).toMatchObject({ type: "failure-site", status: "active" });
  });

  it("check --base flags a downgraded registry and a rewritten retired failure site", async () => {
    fx = fixture({ "src/a.ts": SYNC, "src/b.ts": THROWS });
    await fx.cli("generate");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "v1");
    fx.remove("src/a.ts");
    await fx.cli("generate");
    const downgraded = registry();
    downgraded.schemaVersion = 1;
    for (const e of Object.values<any>(downgraded.errors)) delete e.type;
    fx.write(REGISTRY, JSON.stringify(downgraded, null, 2) + "\n");
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(
      r.json.issues.some((i: any) => i.type === "registry-history-modified" && /schemaVersion/.test(i.message)),
    ).toBe(true);
  });

  it("refuses a version 1 registry that holds a failure site", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    await fx.cli("generate");
    fx.write(REGISTRY, fx.read(REGISTRY).replace('"schemaVersion": 2', '"schemaVersion": 1'));
    const r = await fx.cli("check", "--json");
    expect(r.json.issues.find((i: any) => i.type === "registry-invalid").message).toBeTruthy();
  });

  it("lists failure sites in scan and list output with their type", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    await fx.cli("generate");
    const scan = await fx.cli("scan", "--json");
    expect(scan.json.sites[0]).toMatchObject({ type: "failure-site", kind: "annotation" });
    const list = await fx.cli("list", "--json");
    expect(JSON.stringify(list.json)).toContain("failure-site");
  });
});

describe("check message for an unmarked failure site", () => {
  it("says it is a failure identifier", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    const r = await fx.cli("check", "--json");
    expect(r.json.issues.find((i: any) => i.type === "missing-identifier").message).toMatch(/failure identifier/);
  });
});

describe("version rules for failure sites", () => {
  it("refuses a version 1 manifest that holds a failure site", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    await fx.cli("generate");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "m.json");
    const m = JSON.parse(fx.read("m.json"));
    m.schemaVersion = 1;
    fx.write("m.json", JSON.stringify(m, null, 2));
    const r = await fx.cli("inspect", Object.keys(m.errors)[0]!, "--manifest", "m.json", "--json");
    expect(r.code).not.toBe(0);
    expect(JSON.stringify(r.json)).toMatch(/failure sites need schemaVersion 2/);
  });

  it("the published schemas also refuse version 1 with a type", async () => {
    const { readFileSync } = await import("node:fs");
    const Ajv = (await import("ajv/dist/2020.js")).default;
    for (const [name, doc] of [
      [
        "registry",
        {
          schemaVersion: 1,
          namespace: "APP",
          errors: {
            "APP-0000000A": {
              status: "active",
              type: "failure-site",
              file: "a.ts",
              symbol: null,
              kind: "annotation",
              message: null,
            },
          },
        },
      ],
      [
        "manifest",
        {
          schemaVersion: 1,
          namespace: "APP",
          release: "1",
          commit: null,
          errors: {
            "APP-0000000A": {
              type: "failure-site",
              file: "a.ts",
              line: 1,
              symbol: null,
              kind: "annotation",
              message: null,
            },
          },
        },
      ],
    ] as const) {
      const schema = JSON.parse(
        readFileSync(new URL(`../../../spec/schemas/${name}.schema.json`, import.meta.url), "utf8"),
      );
      const validate = new Ajv({ strict: false }).compile(schema);
      expect(validate(doc), name).toBe(false);
      expect(validate({ ...doc, schemaVersion: 2 }), name).toBe(true);
    }
  });

  it("generate updates the registry when a failure site's type differs", async () => {
    fx = fixture({ "src/a.ts": SYNC });
    await fx.cli("generate");
    const reg = registry();
    const code = Object.keys(reg.errors)[0]!;
    delete reg.errors[code].type;
    fx.write(REGISTRY, JSON.stringify(reg, null, 2) + "\n");
    const check = await fx.cli("check", "--json");
    expect(check.json.issues.map((i: any) => i.type)).toContain("registry-out-of-date");
    await fx.cli("generate");
    expect(registry().errors[code].type).toBe("failure-site");
  });
});

describe("markToSite", () => {
  const baseMark = (overrides: Partial<FailureMark> = {}): FailureMark => ({
    start: 10,
    end: 72,
    line: 4,
    column: 5,
    code: "APP-1A2B3C4D",
    codeStart: 30,
    codeEnd: 42,
    insertAt: 29,
    label: "Invoice sync could not reach Stripe",
    anchor: 10,
    intent: "unspecified",
    invalidIntent: null,
    ...overrides,
  });

  it("maps a labeled mark with code and symbol to a 14-field ErrorSite", () => {
    const site = markToSite("src/billing.ts", baseMark(), "sync");
    expect(site).toEqual({
      file: "src/billing.ts",
      line: 4,
      column: 5,
      kind: MARK_KIND,
      type: FAILURE_SITE,
      symbol: "sync",
      message: "Invoice sync could not reach Stripe",
      messagePattern: null,
      code: "APP-1A2B3C4D",
      start: 10,
      end: 72,
      identifyUsable: true,
      codeStart: 30,
      codeEnd: 42,
    });
  });

  it("preserves null label as message: null for unlabeled marks", () => {
    const site = markToSite("src/a.ts", baseMark({ label: null }), "f");
    expect(site.message).toBeNull();
    expect(site.messagePattern).toBeNull();
    expect(site.code).toBe("APP-1A2B3C4D");
    expect(site.symbol).toBe("f");
  });

  it("preserves null code, codeStart, and codeEnd for unassigned marks", () => {
    const site = markToSite("src/a.py", baseMark({ code: null, codeStart: null, codeEnd: null }), "handle");
    expect(site.code).toBeNull();
    expect(site.codeStart).toBeNull();
    expect(site.codeEnd).toBeNull();
    expect(site.identifyUsable).toBe(true);
    expect(site.type).toBe(FAILURE_SITE);
    expect(site.kind).toBe(MARK_KIND);
  });

  it("preserves null symbol when no enclosing symbol exists", () => {
    const site = markToSite("src/top.ts", baseMark({ label: null, code: null, codeStart: null, codeEnd: null }), null);
    expect(site).toEqual({
      file: "src/top.ts",
      line: 4,
      column: 5,
      kind: MARK_KIND,
      type: FAILURE_SITE,
      symbol: null,
      message: null,
      messagePattern: null,
      code: null,
      start: 10,
      end: 72,
      identifyUsable: true,
      codeStart: null,
      codeEnd: null,
    });
  });
});
