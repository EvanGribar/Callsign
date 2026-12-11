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
import { isValidCode } from "../src/ids.js";
import { createIncidentId, findErrorCode, identify } from "../../runtime/src/index.js";
import { toProblemDetails } from "../../runtime/src/http.js";
import { CODE_ATTRIBUTE } from "../../runtime/src/observability.js";
import { fixture, type Fixture } from "./helpers.js";

const SPEC = fileURLToPath(new URL("../../../spec/", import.meta.url));
const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));

const ajv = new Ajv2020({ allErrors: true, strict: true });
const SCHEMAS = ["registry", "manifest", "baseline", "check-result", "diff-result", "problem-details", "exposure-result"] as const;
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
    expect(failing.json.issues.length).toBeGreaterThan(0);

    await fx.cli("generate");
    await fx.cli("baseline");
    expectValid("registry", readJson(join(fx.root, ".callsign/errors.json")));
    expectValid("baseline", readJson(join(fx.root, ".callsign/baseline.json")));
    expectValid("check-result", (await fx.cli("check", "--json")).json);

    const m = await fx.cli("manifest", "--release", "1.0.0", "--out", "m1.json");
    expect(m.code).toBe(0);
    expectValid("manifest", readJson(join(fx.root, "m1.json")));

    fx.write("src/c.ts", `export function c() {\n  throw new TypeError("new");\n}\n`);
    await fx.cli("generate");
    const diff = await fx.cli("diff", "m1.json", "current", "--json");
    expectValid("diff-result", diff.json);
    expect(diff.json.summary.added).toBe(1);
  });

  it("exposure", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  try { run(); } catch {\n    // callsign:failure[user-facing] Save failed\n    return "x";\n  }\n}\n` }, { namespace: "APP", include: ["src/**/*.ts"] });
    await fx.cli("generate");
    const r = await fx.cli("exposure", "--json");
    expectValid("exposure-result", r.json);
    expect(r.json.findings).toHaveLength(1);
  });

  it("every issue type and fix action the CLI can emit is in the schema", () => {
    const schema = readJson(join(SPEC, "schemas/check-result.schema.json"));
    const src = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    const union = (text: string, name: string) =>
      [...text.slice(text.indexOf(name)).split(";")[0]!.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!);
    expect([...schema.$defs.issue.properties.type.enum].sort()).toEqual(union(src("check.ts"), "export type CheckIssueType").sort());
    expect([...schema.$defs.fixHint.properties.action.enum].sort()).toEqual(union(src("hints.ts"), "action:").sort());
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
