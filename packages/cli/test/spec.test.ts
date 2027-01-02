/**
 * Conformance for the language-independent spec (docs/spec.md, spec/).
 *
 * Checks three things: the JSON Schemas accept the valid fixtures and reject the invalid ones,
 * the identifier vectors agree with this implementation, and everything this implementation
 * really writes or prints validates against the schemas. A change that breaks any of these
 * changes the spec, so it has to be a deliberate one.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";
import { readBaseline } from "../src/baseline.js";
import { VERSION } from "../src/cli.js";
import { CONFIG_KEYS, CONFIG_SCHEMA_URL, ENFORCEMENT_LEVELS, EXPOSURE_LEVELS, PACKAGE_ERROR_KEYS, configSchema } from "../src/config.js";
import { isValidCode } from "../src/ids.js";
import { readManifest } from "../src/manifests.js";
import { parseRegistryText } from "../src/registry.js";
import { createIncidentId, findErrorCode, identify } from "../../runtime/src/index.js";
import { toProblemDetails } from "../../runtime/src/http.js";
import { CODE_ATTRIBUTE } from "../../runtime/src/observability.js";
import { fixture, type Fixture } from "./helpers.js";

const SPEC = fileURLToPath(new URL("../../../spec/", import.meta.url));
const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));

const ajv = new Ajv2020({ allErrors: true, strict: true });
const SCHEMAS = ["config", "registry", "manifest", "baseline", "check-result", "diff-result", "problem-details", "exposure-result", "inspect-result"] as const;
type Name = (typeof SCHEMAS)[number];
const validators = Object.fromEntries(SCHEMAS.map((n) => [n, ajv.compile(readJson(join(SPEC, `schemas/${n}.schema.json`)))])) as Record<Name, ReturnType<typeof ajv.compile>>;

function expectValid(name: Name, doc: unknown): void {
  const ok = validators[name](doc);
  expect(ok, JSON.stringify(validators[name].errors, null, 2)).toBe(true);
}

describe("spec fixtures", () => {
  for (const dir of ["valid", "invalid"] as const) {
    for (const file of readdirSync(join(SPEC, "conformance", dir))) {
      const name = SCHEMAS.find((n) => file.startsWith(`${n}-`));
      it(`${dir}/${file}`, () => {
        expect(name, `fixture ${file} must start with a schema name`).toBeDefined();
        const ok = validators[name!](readJson(join(SPEC, "conformance", dir, file)));
        expect(ok).toBe(dir === "valid");
      });
    }
  }

  it("identifier vectors", () => {
    const v = readJson(join(SPEC, "conformance/identifiers.json"));
    for (const code of v.valid) expect(isValidCode(code), code).toBe(true);
    for (const code of v.invalid) expect(isValidCode(code), JSON.stringify(code)).toBe(false);
  });
});

describe("real output matches the schemas", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  it("registry, manifest, baseline, check and diff", async () => {
    fx = fixture(
      {
        "src/a.ts": `export function a() {\n  throw new Error("one");\n}\n`,
        "src/b.ts": `export function b(x: any) {\n  throw x.make();\n}\n`,
      },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    const failing = await fx.cli("check", "--json");
    expectValid("check-result", failing.json);
    expect(failing.json.cliVersion).toBe(VERSION);
    expect(failing.json.issues.length).toBeGreaterThan(0);

    await fx.cli("generate");
    await fx.cli("baseline");
    expectValid("registry", readJson(join(fx.root, ".callsign/errors.json")));
    expectValid("baseline", readJson(join(fx.root, ".callsign/baseline.json")));
    const passing = await fx.cli("check", "--json");
    expectValid("check-result", passing.json);
    expect(passing.json.cliVersion).toBe(VERSION);

    const m = await fx.cli("manifest", "--release", "1.0.0", "--out", "m1.json");
    expect(m.code).toBe(0);
    expectValid("manifest", readJson(join(fx.root, "m1.json")));

    fx.write("src/c.ts", `export function c() {\n  throw new TypeError("new");\n}\n`);
    await fx.cli("generate");
    const diff = await fx.cli("diff", "m1.json", "current", "--json");
    expectValid("diff-result", diff.json);
    expect(diff.json.cliVersion).toBe(VERSION);
    expect(diff.json.summary.added).toBe(1);
  });

  it("inspect: active, retired, release and not-found", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("boom");\n}\n` }, { namespace: "APP", include: ["src/**/*.ts"] });
    await fx.cli("generate");
    const code = /APP-[0-9A-F]{8}/.exec(fx.read("src/a.ts"))![0];

    const active = await fx.cli("inspect", code, "--json");
    expect(active.code).toBe(0);
    expectValid("inspect-result", active.json);
    expect(active.json.cliVersion).toBe(VERSION);
    expect(active.json).toMatchObject({ status: "active", sourceVerified: true });

    const manifest = await fx.cli("manifest", "--release", "1.0.0", "--out", "m.json");
    expect(manifest.code).toBe(0);
    const released = await fx.cli("inspect", code, "--release", "m.json", "--json");
    expect(released.code).toBe(0);
    expectValid("inspect-result", released.json);
    expect(released.json.manifest.release).toBe("1.0.0");
    expect(released.json.current.status).toBe("active");

    const notInManifest = await fx.cli("inspect", "APP-DEADBEEF", "--release", "m.json", "--json");
    expect(notInManifest.code).toBe(1);
    expectValid("inspect-result", notInManifest.json);
    expect(notInManifest.json.error.type).toBe("not-in-manifest");

    const notFound = await fx.cli("inspect", "APP-DEADBEEF", "--json");
    expect(notFound.code).toBe(1);
    expectValid("inspect-result", notFound.json);
    expect(notFound.json.error.type).toBe("not-found");

    const registryPath = join(fx.root, ".callsign/errors.json");
    const registry = readJson(registryPath);
    registry.errors[code].status = "retired";
    fx.write(".callsign/errors.json", JSON.stringify(registry));
    const retired = await fx.cli("inspect", code, "--json");
    expect(retired.code).toBe(0);
    expectValid("inspect-result", retired.json);
    expect(retired.json).toMatchObject({ status: "retired", sourceVerified: false });
  });

  it("exposure", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  try { run(); } catch {\n    // callsign:failure[user-facing] Save failed\n    return "x";\n  }\n}\n` }, { namespace: "APP", include: ["src/**/*.ts"] });
    await fx.cli("generate");
    const r = await fx.cli("exposure", "--json");
    expectValid("exposure-result", r.json);
    expect(r.json.cliVersion).toBe(VERSION);
    expect(r.json.findings).toHaveLength(1);
  });

  it("callsign init writes a valid config with $schema first and passes check", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  return 1;\n}\n` }, null);
    const initRes = await fx.cli("init", "--namespace", "APP", "--json");
    expect(initRes.code).toBe(0);
    const rawText = readFileSync(join(fx.root, "callsign.config.json"), "utf8");
    const parsed = JSON.parse(rawText);
    expect(Object.keys(parsed)[0]).toBe("$schema");
    expect(parsed.$schema).toBe(CONFIG_SCHEMA_URL);
    expectValid("config", parsed);
    const checkRes = await fx.cli("check", "--json");
    expect(checkRes.code).toBe(0);
  });

  it("bundled @callsign/cli config.schema.json matches spec/schemas/config.schema.json", () => {
    const specText = readFileSync(join(SPEC, "schemas/config.schema.json"), "utf8");
    const bundledText = readFileSync(new URL("../config.schema.json", import.meta.url), "utf8");
    expect(bundledText).toBe(specText);
  });

  it("every issue type and fix action the CLI can emit is in the schema", () => {
    const schema = readJson(join(SPEC, "schemas/check-result.schema.json"));
    const src = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    const union = (text: string, name: string) =>
      [...text.slice(text.indexOf(name)).split(";")[0]!.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!);
    expect([...schema.$defs.issue.properties.type.enum].sort()).toEqual(union(src("check-types.ts"), "export type CheckIssueType").sort());
    expect([...schema.$defs.fixHint.properties.action.enum].sort()).toEqual(union(src("check-types.ts"), "action:").sort());
  });
});

describe("workspace output matches the schemas", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  const project = (ns: string) => JSON.stringify({ namespace: ns, include: ["src/**/*.ts"] });
  const monorepo = (apiNamespace: string): Fixture =>
    fixture(
      {
        "package.json": JSON.stringify({ name: "acme", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
        "apps/web/package.json": JSON.stringify({ name: "web" }),
        "apps/web/callsign.config.json": project("WEB"),
        "apps/web/src/a.ts": `export function a() {\n  throw new Error("one");\n}\n`,
        "apps/api/package.json": JSON.stringify({ name: "api" }),
        "apps/api/callsign.config.json": project(apiNamespace),
        "apps/api/src/b.ts": `export function b() {\n  throw new Error("two");\n}\n`,
      },
      null,
    );

  it("check --json at a workspace root, passing and failing", async () => {
    fx = monorepo("API");
    const before = await fx.cli("check", "--json");
    expectValid("check-result", before.json);
    expect(before.json.workspaces).toHaveLength(2);
    expect(before.json.issues.length).toBeGreaterThan(0);

    await fx.cli("generate");
    const after = await fx.cli("check", "--json");
    expect(after.code).toBe(0);
    expectValid("check-result", after.json);
    expect(after.json.summary.projects).toBe(2);
  });

  it("check --json reports a namespace conflict the schema describes", async () => {
    fx = monorepo("WEB");
    await fx.cli("generate");
    const r = await fx.cli("check", "--json");
    expect(r.json.issues[0]).toMatchObject({ type: "namespace-conflict", fix: { action: "choose-namespace" } });
    expectValid("check-result", r.json);
  });

  it("diff --json at a workspace root", async () => {
    fx = monorepo("API");
    await fx.cli("generate");
    const r = await fx.cli("diff", "current", "current", "--json");
    expect(r.json.workspaces).toHaveLength(2);
    expectValid("diff-result", r.json);
  });

  it("diff --json at a workspace root with a skipped project", async () => {
    fx = monorepo("API");
    await fx.cli("generate");
    const m = await fx.cli("--cwd", join(fx.root, "apps/web"), "manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    expect(m.code).toBe(0);
    const r = await fx.cli("diff", "1.0.0", "--json");
    expect(r.code).toBe(0);
    expect(r.json.workspaces).toHaveLength(2);
    expect(r.json.workspaces.some((w: any) => "summary" in w)).toBe(true);
    expect(r.json.workspaces.some((w: any) => w.skipped?.type === "diff-source-not-found")).toBe(true);
    expectValid("diff-result", r.json);
  });

  it("inspect --json at a workspace root, found and not found", async () => {
    fx = monorepo("API");
    await fx.cli("generate");
    const code = /WEB-[0-9A-F]{8}/.exec(fx.read("apps/web/src/a.ts"))![0];
    const found = await fx.cli("inspect", code, "--json");
    expect(found.code).toBe(0);
    expectValid("inspect-result", found.json);
    expect(found.json.workspace).toBe("apps/web");
    const missing = await fx.cli("inspect", "WEB-DEADBEEF", "--json");
    expect(missing.code).toBe(1);
    expectValid("inspect-result", missing.json);
    expect(missing.json).toMatchObject({ workspace: "apps/web", error: { type: "not-found" } });
  });

  it("exposure --json at a workspace root", async () => {
    fx = monorepo("API");
    fx.write(
      "apps/web/src/a.ts",
      `export function a() {\n  try { run(); } catch {\n    // callsign:failure[user-facing] Save failed\n    return "x";\n  }\n}\n`,
    );
    await fx.cli("generate");
    const r = await fx.cli("exposure", "--json");
    expect(r.code).toBe(0);
    expect(r.json.workspaces).toHaveLength(2);
    expectValid("exposure-result", r.json);
  });

  it("every skipped.type emitted by DiffSourceError and ManifestFileError is in diff-result.schema.json", () => {
    const schema = readJson(join(SPEC, "schemas/diff-result.schema.json"));
    const src = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    const errorTypeUnion = (text: string, className: string) => {
      const afterClass = text.slice(text.indexOf(`class ${className}`));
      const typeDecl = afterClass.slice(afterClass.indexOf("readonly type:")).split(",")[0]!;
      return [...typeDecl.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!);
    };
    const emitted = [...new Set([...errorTypeUnion(src("diff.ts"), "DiffSourceError"), ...errorTypeUnion(src("manifests.ts"), "ManifestFileError")])].sort();
    expect([...schema.$defs.skipped.properties.type.enum].sort()).toEqual(emitted);
  });

  it("every issue type and fix action the workspace check can emit is in the schema", () => {
    const schema = readJson(join(SPEC, "schemas/check-result.schema.json"));
    const text = readFileSync(new URL("../src/workspace-run.ts", import.meta.url), "utf8");
    const emitted = (name: string) => [...text.matchAll(new RegExp(`${name}: "([a-z-]+)"`, "g"))].map((m) => m[1]!);
    const types = emitted("type");
    const actions = emitted("action");
    expect(types).toContain("namespace-conflict");
    expect(actions).toContain("choose-namespace");
    const ws = schema.$defs.workspaceIssue.properties;
    const allowedTypes = [...schema.$defs.issue.properties.type.enum, ws.type.anyOf[1].const];
    const allowedActions = [...schema.$defs.fixHint.properties.action.enum, schema.$defs.namespaceConflictFix.properties.action.const];
    for (const t of types) expect(allowedTypes, t).toContain(t);
    for (const a of actions) expect(allowedActions, a).toContain(a);
  });
});

describe("runtime validators agree with the schemas", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  const registry = (extra: object = {}) => JSON.stringify({ schemaVersion: 1, namespace: "APP", errors: {}, ...extra });
  const manifestDoc = (extra: object = {}) => ({ schemaVersion: 1, namespace: "APP", release: "1.0.0", commit: null, errors: {}, ...extra });
  const readManifestText = (doc: object) => {
    fx = fixture({}, null);
    fx.write("m.json", JSON.stringify(doc));
    return () => readManifest(join(fx.root, "m.json"));
  };

  it("registry accepts $schema, as registry.schema.json does", () => {
    expectValid("registry", JSON.parse(registry({ $schema: "https://example.com/r.json" })));
    expect(() => parseRegistryText(registry({ $schema: "https://example.com/r.json" }))).not.toThrow();
  });

  it("registry rejects what the schema rejects", () => {
    const entry = { status: "active", file: "a.ts", symbol: null, kind: null, message: null };
    for (const extra of [{ namespace: "app" }, { namespace: "A" }, { namespace: "ABCDEFGHIJK" }, { extra: 1 }, { errors: { "APP-AAAAAAAA": { ...entry, extra: 1 } } }]) {
      expect(validators.registry(JSON.parse(registry(extra))), JSON.stringify(extra)).toBe(false);
      expect(() => parseRegistryText(registry(extra)), JSON.stringify(extra)).toThrow();
    }
  });

  it("baseline rejects what the schema rejects", () => {
    fx = fixture({}, null);
    const baselineDoc = (extra: object = {}) => ({ version: 1, entries: [], ...extra });
    const readBaselineDoc = (doc: object) => {
      fx.write("b.json", JSON.stringify(doc));
      return () => readBaseline(join(fx.root, "b.json"));
    };
    const entry = { file: "a.ts", symbol: null, expression: "x.make()" };
    expectValid("baseline", baselineDoc({ entries: [entry] }));
    expect(readBaselineDoc(baselineDoc({ entries: [entry] }))()).toEqual(baselineDoc({ entries: [entry] }));
    for (const extra of [{ extra: 1 }, { entries: [{ ...entry, extra: 1 }] }]) {
      expect(validators.baseline(baselineDoc(extra)), JSON.stringify(extra)).toBe(false);
      expect(readBaselineDoc(baselineDoc(extra)), JSON.stringify(extra)).toThrow();
    }
  });

  it("manifest rejects what the schema rejects", () => {
    expect(readManifestText(manifestDoc())()).toMatchObject({ release: "1.0.0" });
    const entry = { file: "a.ts", line: 1, symbol: null, kind: null, message: null };
    const bad = [{ release: "" }, { namespace: "app" }, { extra: 1 }, { errors: { "APP-AAAAAAAA": { ...entry, extra: 1 } } }];
    for (const extra of bad) {
      expect(validators.manifest(manifestDoc(extra)), JSON.stringify(extra)).toBe(false);
      expect(readManifestText(manifestDoc(extra)), JSON.stringify(extra)).toThrow();
    }
  });

  it("config.schema.json stays in sync with configSchema", () => {
    const schema = readJson(join(SPEC, "schemas/config.schema.json"));
    expect(Object.keys(schema.properties).sort()).toEqual([...CONFIG_KEYS].sort());
    expect(Object.keys(schema.$defs.packageErrorEntry.properties).sort()).toEqual([...PACKAGE_ERROR_KEYS].sort());
    expect(schema.properties.enforcement.enum).toEqual([...ENFORCEMENT_LEVELS]);
    expect(schema.properties.exposure.enum).toEqual([...EXPOSURE_LEVELS]);

    const validConfigs: object[] = [
      {},
      { $schema: CONFIG_SCHEMA_URL },
      { namespace: "APP", include: ["src/**/*.ts"], exclude: ["**/*.test.ts"], registry: ".callsign/errors.json" },
      { gitignore: false, tsconfig: false },
      { tsconfig: "tsconfig.app.json", baseline: ".callsign/base.json" },
      { packageErrors: { commander: { classes: ["InvalidArgumentError"] }, "@acme/err": { factories: ["make"], classFactories: ["define"] } } },
      { errorClasses: { python: ["HTTPError"] } },
      { strict: true },
      { strict: true, enforcement: "strict" },
      { strict: false, enforcement: "default" },
      { strict: false, enforcement: "baseline" },
      { enforcement: "baseline", exposure: "strict" },
    ];
    for (const doc of validConfigs) {
      expect(configSchema.safeParse(doc).success, JSON.stringify(doc)).toBe(true);
      expectValid("config", doc);
    }

    const invalidConfigs: object[] = [
      { includes: ["src/**/*.ts"] },
      { packageErrors: { commander: { class: ["InvalidArgumentError"] } } },
      { strict: true, enforcement: "default" },
      { strict: true, enforcement: "baseline" },
      { strict: false, enforcement: "strict" },
      { namespace: "app" },
      { namespace: "A" },
      { include: [] },
      { include: ["/etc/passwd"] },
      { include: ["../src/**/*.ts"] },
      { registry: "../errors.json" },
      { baseline: "/tmp/baseline.json" },
      { tsconfig: "../tsconfig.json" },
      { tsconfig: true },
      { enforcement: "warn" },
      { exposure: "warn" },
    ];
    for (const doc of invalidConfigs) {
      expect(configSchema.safeParse(doc).success, JSON.stringify(doc)).toBe(false);
      expect(validators.config(doc), JSON.stringify(doc)).toBe(false);
    }
  });
});

describe("runtime behavior the spec describes", () => {
  it("carries a code on the error, in problem details and as callsign.code", () => {
    const err = identify(new Error("boom"), "APP-8F29C2A1");
    expect(findErrorCode(new Error("wrapper", { cause: err }))).toBe("APP-8F29C2A1");
    const problem = toProblemDetails(err);
    expectValid("problem-details", problem);
    expect(problem.code).toBe("APP-8F29C2A1");
    expect(CODE_ATTRIBUTE).toBe("callsign.code");
    expect(createIncidentId()).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
  });
});
