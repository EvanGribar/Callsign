import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_KEYS, CONFIG_SCHEMA_URL, PACKAGE_ERROR_KEYS } from "../src/config.js";
import { closestKey, formatIssues, levenshtein } from "../src/util.js";
import { fixture, type Fixture } from "./helpers.js";

describe("levenshtein and closestKey", () => {
  it("computes edit distances and matches close typos", () => {
    expect(levenshtein("include", "includes")).toBe(1);
    expect(levenshtein("class", "classes")).toBe(2);
    expect(closestKey("includes", CONFIG_KEYS)).toBe("include");
    expect(closestKey("excludes", CONFIG_KEYS)).toBe("exclude");
    expect(closestKey("packageError", CONFIG_KEYS)).toBe("packageErrors");
    expect(closestKey("packageerrors", CONFIG_KEYS)).toBe("packageErrors");
    expect(closestKey("class", PACKAGE_ERROR_KEYS)).toBe("classes");
    expect(closestKey("factory", PACKAGE_ERROR_KEYS)).toBe("factories");
    expect(closestKey("classFactory", PACKAGE_ERROR_KEYS)).toBe("classFactories");
    expect(closestKey("foobar", CONFIG_KEYS)).toBeNull();
    expect(closestKey("run", CONFIG_KEYS)).toBeNull();
  });

  it("keeps formatIssues backward-compatible when called without options", () => {
    const out = formatIssues([{ path: ["errors", "APP-1"], message: "invalid identifier format" }]);
    expect(out).toEqual(["errors.APP-1: invalid identifier format"]);
  });
});

describe("config validation typo hints and $schema handling", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  it.each([
    ["includes", { namespace: "APP", includes: ["src/**/*.ts"] }, 'Did you mean "include"?'],
    ["excludes", { namespace: "APP", excludes: ["**/*.test.ts"] }, 'Did you mean "exclude"?'],
    ["packageError", { namespace: "APP", packageError: {} }, 'Did you mean "packageErrors"?'],
    [
      "packageErrors.commander.class",
      { namespace: "APP", packageErrors: { commander: { class: ["InvalidArgumentError"] } } },
      'Did you mean "classes"?',
    ],
  ])("suggests the closest valid key for %s in both text and --json output", async (_label, cfg, expectedHint) => {
    fx = fixture({ "src/a.ts": "export const ok = 1;\n" }, null);
    fx.write("callsign.config.json", JSON.stringify(cfg));

    const textRes = await fx.cli("check");
    expect(textRes.code).toBe(2);
    expect(textRes.err).toContain(expectedHint);

    const jsonRes = await fx.cli("check", "--json");
    expect(jsonRes.code).toBe(2);
    expect(jsonRes.json.ok).toBe(false);
    expect(jsonRes.json.error.type).toBe("config-invalid");
    expect(jsonRes.json.error.details.some((d: string) => d.includes(expectedHint))).toBe(true);
  });

  it("lists valid keys when no close match exists", async () => {
    fx = fixture({ "src/a.ts": "export const ok = 1;\n" }, null);
    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP", foobar: true }));

    const res = await fx.cli("check", "--json");
    expect(res.code).toBe(2);
    expect(res.json.error.type).toBe("config-invalid");
    expect(res.json.error.details[0]).toContain("Valid keys:");
    expect(res.json.error.details[0]).toContain("include");
    expect(res.json.error.details[0]).toContain("packageErrors");
  });

  it("lists valid packageErrors keys when a nested unknown key has no close match", async () => {
    fx = fixture({ "src/a.ts": "export const ok = 1;\n" }, null);
    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP", packageErrors: { commander: { zzz: [] } } }));

    const res = await fx.cli("check", "--json");
    expect(res.code).toBe(2);
    expect(res.json.error.type).toBe("config-invalid");
    expect(res.json.error.details[0]).toContain("packageErrors.commander:");
    expect(res.json.error.details[0]).toContain("Valid keys: classes, factories, classFactories");
  });

  it("handles multiple unrecognized keys on the same object", async () => {
    fx = fixture({ "src/a.ts": "export const ok = 1;\n" }, null);
    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP", includes: ["src/**/*.ts"], foobar: 1 }));

    const res = await fx.cli("check", "--json");
    expect(res.code).toBe(2);
    expect(res.json.error.type).toBe("config-invalid");
    expect(res.json.error.details[0]).toContain('"include" (for "includes")');
    expect(res.json.error.details[0]).toContain("Valid keys:");
  });

  it("accepts existing configs without $schema and configs with arbitrary $schema without warnings", async () => {
    fx = fixture({ "src/a.ts": "export const ok = 1;\n" }, { namespace: "APP", include: ["src/**/*.ts"] });
    const withoutSchema = await fx.cli("check", "--json");
    expect(withoutSchema.code).toBe(0);
    expect(withoutSchema.err).toBe("");

    fx.write(
      "callsign.config.json",
      JSON.stringify({ $schema: CONFIG_SCHEMA_URL, namespace: "APP", include: ["src/**/*.ts"] }),
    );
    const withSchema = await fx.cli("check", "--json");
    expect(withSchema.code).toBe(0);
    expect(withSchema.err).toBe("");
  });
});
