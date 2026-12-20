import { existsSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/cli.js";
import type { CheckIssueType, CheckResult } from "../src/check.js";
import { formatSarif, SARIF_RULES, SARIF_SCHEMA, SARIF_VERSION, type SarifLog } from "../src/sarif.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

/** Focused SARIF 2.1.0 schema validator matching the OASIS SARIF 2.1.0 specification. */
const sarif210Schema = {
  type: "object",
  required: ["version", "runs"],
  additionalProperties: false,
  properties: {
    $schema: { type: "string", const: SARIF_SCHEMA },
    version: { type: "string", const: "2.1.0" },
    runs: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["tool", "results"],
        additionalProperties: false,
        properties: {
          tool: {
            type: "object",
            required: ["driver"],
            additionalProperties: false,
            properties: {
              driver: {
                type: "object",
                required: ["name", "version", "rules"],
                additionalProperties: false,
                properties: {
                  name: { type: "string", minLength: 1 },
                  version: { type: "string", minLength: 1 },
                  informationUri: { type: "string", minLength: 1 },
                  rules: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["id", "shortDescription", "fullDescription", "help"],
                      additionalProperties: false,
                      properties: {
                        id: { type: "string", minLength: 1 },
                        shortDescription: {
                          type: "object",
                          required: ["text"],
                          additionalProperties: false,
                          properties: { text: { type: "string", minLength: 1 } },
                        },
                        fullDescription: {
                          type: "object",
                          required: ["text"],
                          additionalProperties: false,
                          properties: { text: { type: "string", minLength: 1 } },
                        },
                        help: {
                          type: "object",
                          required: ["text"],
                          additionalProperties: false,
                          properties: {
                            text: { type: "string", minLength: 1 },
                            markdown: { type: "string", minLength: 1 },
                          },
                        },
                        defaultConfiguration: {
                          type: "object",
                          additionalProperties: false,
                          properties: {
                            level: { enum: ["error", "warning", "note", "none"] },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          invocations: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["executionSuccessful"],
              additionalProperties: false,
              properties: {
                executionSuccessful: { type: "boolean" },
                exitCode: { type: "integer" },
              },
            },
          },
          results: {
            type: "array",
            items: {
              type: "object",
              required: ["ruleId", "level", "message", "partialFingerprints"],
              additionalProperties: false,
              properties: {
                ruleId: { type: "string", minLength: 1 },
                ruleIndex: { type: "integer", minimum: 0 },
                level: { enum: ["error", "warning", "note", "none"] },
                message: {
                  type: "object",
                  required: ["text"],
                  additionalProperties: false,
                  properties: { text: { type: "string", minLength: 1 } },
                },
                locations: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      physicalLocation: {
                        type: "object",
                        required: ["artifactLocation"],
                        additionalProperties: false,
                        properties: {
                          artifactLocation: {
                            type: "object",
                            required: ["uri"],
                            additionalProperties: false,
                            properties: { uri: { type: "string", minLength: 1 } },
                          },
                          region: {
                            type: "object",
                            required: ["startLine"],
                            additionalProperties: false,
                            properties: { startLine: { type: "integer", minimum: 1 } },
                          },
                        },
                      },
                    },
                  },
                },
                partialFingerprints: {
                  type: "object",
                  minProperties: 1,
                  additionalProperties: { type: "string", minLength: 1 },
                },
                properties: { type: "object" },
              },
            },
          },
        },
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true });
const validateSarif = ajv.compile(sarif210Schema);

function expectValidSarif(doc: unknown): asserts doc is SarifLog {
  const valid = validateSarif(doc);
  expect(validateSarif.errors, JSON.stringify(validateSarif.errors, null, 2)).toBeNull();
  expect(valid).toBe(true);
}

const ALL_CHECK_ISSUE_TYPES: readonly CheckIssueType[] = [
  "parse-error",
  "missing-identifier",
  "duplicate-identifier",
  "invalid-identifier",
  "registry-missing",
  "registry-invalid",
  "registry-conflict",
  "registry-out-of-date",
  "unresolved-error",
  "baseline-missing",
  "baseline-invalid",
  "baseline-stale",
  "retired-code-reused",
  "registry-code-removed",
  "registry-history-modified",
  "identifier-changed",
  "integrity-base-unavailable",
  "stale-code-reference",
];

describe("SARIF 2.1.0 formatting", () => {
  it("defines every CheckIssueType and namespace-conflict in tool.driver.rules", () => {
    const ruleIds = SARIF_RULES.map((r) => r.id);
    expect(ruleIds).toHaveLength(ALL_CHECK_ISSUE_TYPES.length + 1);
    for (const type of [...ALL_CHECK_ISSUE_TYPES, "namespace-conflict" as const]) {
      const rule = SARIF_RULES.find((r) => r.id === type);
      expect(rule, `missing rule ${type}`).toBeDefined();
      expect(rule!.shortDescription.text.length).toBeGreaterThan(0);
      expect(rule!.fullDescription.text.length).toBeGreaterThan(0);
      expect(rule!.help.text.length).toBeGreaterThan(0);
    }
  });

  it("emits a valid SARIF 2.1.0 log with empty results on a passing run", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";\nexport function f() {\n  throw identify(new Error("boom"), "APP-00000001");\n}\n`,
    });
    expect((await fx.cli("generate")).code).toBe(0);

    const r = await fx.cli("check", "--format", "sarif");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const sarif = JSON.parse(r.out);
    expectValidSarif(sarif);
    expect(sarif.version).toBe(SARIF_VERSION);
    expect(sarif.runs[0]!.tool.driver.name).toBe("Callsign");
    expect(sarif.runs[0]!.tool.driver.version).toBe(VERSION);
    expect(sarif.runs[0]!.tool.driver.rules).toHaveLength(19);
    expect(sarif.runs[0]!.invocations).toEqual([{ executionSuccessful: true, exitCode: 0 }]);
    expect(sarif.runs[0]!.results).toEqual([]);
  });

  it("maps failing issues with locations, startLine, and stable partialFingerprints", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("missing one");\n}\n`,
      "src/b.ts": `import { identify } from "@callsign/runtime";\nexport function b() {\n  throw identify(new Error("bad"), "WRONG-00000001");\n}\n`,
    });

    const first = await fx.cli("check", "--format", "sarif");
    expect(first.code).toBe(1);
    const sarif1 = JSON.parse(first.out);
    expectValidSarif(sarif1);
    expect(sarif1.runs[0]!.invocations).toEqual([{ executionSuccessful: true, exitCode: 1 }]);
    expect(sarif1.runs[0]!.results.length).toBeGreaterThanOrEqual(2);

    const missing = sarif1.runs[0]!.results.find((res) => res.ruleId === "missing-identifier");
    expect(missing).toBeDefined();
    expect(missing!.level).toBe("error");
    expect(missing!.locations).toEqual([
      {
        physicalLocation: {
          artifactLocation: { uri: "src/a.ts" },
          region: { startLine: 2 },
        },
      },
    ]);
    expect(missing!.partialFingerprints["callsign/v1"]).toMatch(/^[0-9a-f]{64}$/);

    // Shifting lines down in src/a.ts preserves the fingerprint for the same issue.
    fx.write("src/a.ts", `// comment 1\n// comment 2\nexport function a() {\n  throw new Error("missing one");\n}\n`);
    const second = await fx.cli("check", "--format", "sarif");
    expect(second.code).toBe(1);
    const sarif2 = JSON.parse(second.out);
    expectValidSarif(sarif2);
    const missing2 = sarif2.runs[0]!.results.find((res) => res.ruleId === "missing-identifier");
    expect(missing2!.locations?.[0]?.physicalLocation?.region?.startLine).toBe(4);
    expect(missing2!.partialFingerprints["callsign/v1"]).toBe(missing!.partialFingerprints["callsign/v1"]);
  });

  it("omits region.startLine for line-less issues and omits physicalLocation for file-less issues", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";\nexport function f() {\n  throw identify(new Error("boom"), "APP-00000001");\n}\n`,
    });
    // No registry exists yet -> registry-missing has a file but no line number.
    const r = await fx.cli("check", "--format", "sarif");
    expect(r.code).toBe(1);
    const sarif = JSON.parse(r.out);
    expectValidSarif(sarif);
    const regMissing = sarif.runs[0]!.results.find((res) => res.ruleId === "registry-missing");
    expect(regMissing).toBeDefined();
    expect(regMissing!.locations).toEqual([
      {
        physicalLocation: {
          artifactLocation: { uri: ".callsign/errors.json" },
        },
      },
    ]);
    expect(regMissing!.locations![0]!.physicalLocation!.region).toBeUndefined();

    // Synthetic file-less issue omits physicalLocation / locations cleanly.
    const synthetic: CheckResult = {
      ok: false,
      autoFixable: false,
      issues: [
        {
          type: "integrity-base-unavailable",
          message: "Could not read base registry",
          fix: { action: "fetch-base-history", command: null, autoFixable: false, instructions: "Fetch base history." },
        },
      ],
      summary: {
        filesAnalyzed: 1,
        errorLocations: 0,
        identified: 0,
        ambiguous: 0,
        throws: {
          total: 0,
          newErrors: 0,
          registered: 0,
          unregistered: 0,
          ambiguous: 0,
          rethrows: 0,
          otherSkipped: 0,
          skipped: [],
        },
      },
      scope: { mode: "full", base: null, fallbackReason: null },
      enforcement: "default",
      strict: false,
      baseline: null,
      integrity: null,
    };
    const filelessSarif = formatSarif(synthetic, { version: VERSION });
    expectValidSarif(filelessSarif);
    expect(filelessSarif.runs[0]!.results).toHaveLength(1);
    expect(filelessSarif.runs[0]!.results[0]!.locations).toBeUndefined();
  });

  it("writes a sidecar SARIF file with --sarif-file while keeping text or JSON on stdout", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("unidentified");\n}\n`,
    });

    const textRun = await fx.cli("check", "--sarif-file", "reports/callsign.sarif");
    expect(textRun.code).toBe(1);
    expect(textRun.out).toContain("Callsign check failed");
    expect(existsSync(join(fx.root, "reports/callsign.sarif"))).toBe(true);
    const fileSarif = JSON.parse(fx.read("reports/callsign.sarif"));
    expectValidSarif(fileSarif);
    expect(fileSarif.runs[0]!.results[0]!.ruleId).toBe("missing-identifier");

    // Also works alongside --json without altering the schemaVersion 1 envelope.
    const jsonRun = await fx.cli("check", "--json", "--sarif-file", "reports/callsign-json.sarif");
    expect(jsonRun.code).toBe(1);
    expect(jsonRun.json.schemaVersion).toBe(1);
    expect(jsonRun.json.command).toBe("check");
    expect(jsonRun.json.ok).toBe(false);
    expectValidSarif(JSON.parse(fx.read("reports/callsign-json.sarif")));
  });

  it("emits a single unified SARIF run for multi-project workspaces with repo-relative paths", async () => {
    fx = fixture({}, null);
    fx.write("package.json", JSON.stringify({ name: "root", private: true }));
    fx.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    fx.write("apps/api/package.json", JSON.stringify({ name: "api" }));
    fx.write("apps/api/callsign.config.json", JSON.stringify({ namespace: "SHARED", include: ["src/**/*.ts"] }));
    fx.write("apps/api/src/handler.ts", `export function apiErr() {\n  throw new Error("api fail");\n}\n`);
    fx.write("apps/web/package.json", JSON.stringify({ name: "web" }));
    fx.write("apps/web/callsign.config.json", JSON.stringify({ namespace: "SHARED", include: ["src/**/*.ts"] }));
    fx.write("apps/web/src/page.ts", `export function webErr() {\n  throw new Error("web fail");\n}\n`);

    const r = await fx.cli("check", "--format", "sarif", "--sarif-file", "out/workspace.sarif");
    expect(r.code).toBe(1);
    const sarif = JSON.parse(r.out);
    expectValidSarif(sarif);
    expect(sarif.runs).toHaveLength(1);
    expect(JSON.parse(fx.read("out/workspace.sarif"))).toEqual(sarif);

    const results = sarif.runs[0]!.results;
    expect(results.some((res) => res.ruleId === "namespace-conflict")).toBe(true);
    const uris = results.map((res) => res.locations?.[0]?.physicalLocation?.artifactLocation.uri).filter(Boolean);
    expect(uris).toContain("apps/api/src/handler.ts");
    expect(uris).toContain("apps/web/src/page.ts");
    expect(uris).toContain("apps/web/callsign.config.json");
  });

  it("rejects --sarif-file outside the project root with BoundaryError (exit 2)", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  throw new Error("boom");\n}\n`,
    });

    const traversal = await fx.cli("check", "--sarif-file", "../outside.sarif", "--json");
    expect(traversal.code).toBe(2);
    expect(traversal.json.error.type).toBe("outside-project");

    const absolute = await fx.cli("check", "--sarif-file", "/tmp/outside.sarif", "--json");
    expect(absolute.code).toBe(2);
    expect(absolute.json.error.type).toBe("outside-project");

    const rootSelf = await fx.cli("check", "--sarif-file", ".", "--json");
    expect(rootSelf.code).toBe(2);
    expect(rootSelf.json.error.type).toBe("outside-project");
  });

  it("supports --format json as an alias for --json and rejects conflicting or unknown format flags", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";\nexport function f() {\n  throw identify(new Error("boom"), "APP-00000001");\n}\n`,
    });
    expect((await fx.cli("generate")).code).toBe(0);

    const byJson = await fx.cli("check", "--json");
    const byFormatJson = await fx.cli("check", "--format", "json");
    expect(byFormatJson.code).toBe(0);
    expect(JSON.parse(byFormatJson.out)).toEqual(byJson.json);

    const bothJson = await fx.cli("check", "--json", "--format", "json");
    expect(bothJson.code).toBe(0);
    expect(bothJson.json).toEqual(byJson.json);

    const conflictSarif = await fx.cli("check", "--json", "--format", "sarif");
    expect(conflictSarif.code).toBe(2);
    expect(conflictSarif.json.error.type).toBe("config-invalid");

    const conflictText = await fx.cli("check", "--json", "--format", "text");
    expect(conflictText.code).toBe(2);
    expect(conflictText.json.error.type).toBe("config-invalid");

    const invalidFormat = await fx.cli("check", "--format", "xml");
    expect(invalidFormat.code).toBe(2);
    expect(invalidFormat.err).toContain("--format");

    const emptySarifFile = await fx.cli("check", "--sarif-file", "   ");
    expect(emptySarifFile.code).toBe(2);
    expect(emptySarifFile.err).toContain("--sarif-file");
  });
});
