import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BaselineError, readBaseline } from "../src/baseline.js";
import { ConfigError, loadConfig, writeDefaultConfig } from "../src/config.js";
import { ManifestFileError, readManifest } from "../src/manifests.js";
import { parseRegistryText, RegistryError } from "../src/registry.js";
import { fixture, type Fixture } from "./helpers.js";

describe("zero-dependency validators", () => {
  let fx: Fixture;
  afterEach(() => fx?.cleanup());

  describe("config validation", () => {
    it("applies defaults when config file is absent or empty object", () => {
      fx = fixture({}, null);
      const loaded = loadConfig(fx.root);
      expect(loaded.fromFile).toBe(false);
      expect(loaded.config).toEqual({
        namespace: "APP",
        include: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
        exclude: [],
        registry: ".callsign/errors.json",
        gitignore: true,
        packageErrors: {},
        errorClasses: {},
        exposure: "report",
        baseline: ".callsign/baseline.json",
        enforcement: "default",
      });
    });

    it("normalizes strict and detects strict/enforcement conflicts", () => {
      fx = fixture({}, null);
      fx.write("callsign.config.json", JSON.stringify({ strict: true }));
      expect(loadConfig(fx.root).config.enforcement).toBe("strict");

      fx.write("callsign.config.json", JSON.stringify({ strict: true, enforcement: "strict" }));
      expect(loadConfig(fx.root).config.enforcement).toBe("strict");

      fx.write("callsign.config.json", JSON.stringify({ strict: true, enforcement: "baseline" }));
      expect(() => loadConfig(fx.root)).toThrow(ConfigError);
      try {
        loadConfig(fx.root);
      } catch (err) {
        expect((err as ConfigError).details).toContain('strict: "strict": true conflicts with "enforcement": "baseline"; remove "strict"');
      }

      fx.write("callsign.config.json", JSON.stringify({ strict: false, enforcement: "strict" }));
      expect(() => loadConfig(fx.root)).toThrow(ConfigError);
      try {
        loadConfig(fx.root);
      } catch (err) {
        expect((err as ConfigError).details).toContain('strict: "strict": false conflicts with "enforcement": "strict"; remove "strict"');
      }
    });

    it("validates tsconfig, packageErrors, errorClasses, and rejects unknown or __proto__ keys", () => {
      fx = fixture({}, null);
      fx.write(
        "callsign.config.json",
        JSON.stringify({
          $schema: "https://example.com/config.json",
          namespace: "PAY2",
          include: ["src/**/*.ts"],
          exclude: ["src/**/*.test.ts"],
          tsconfig: false,
          gitignore: false,
          exposure: "strict",
          packageErrors: { "@acme/err": { classes: ["AcmeError"], factories: ["makeErr"], classFactories: ["defineErr"] } },
          errorClasses: { python: ["HTTPError"] },
        }),
      );
      const { config } = loadConfig(fx.root);
      expect(config.$schema).toBe("https://example.com/config.json");
      expect(config.tsconfig).toBe(false);
      expect(config.gitignore).toBe(false);
      expect(config.exposure).toBe("strict");
      expect(config.packageErrors["@acme/err"]).toEqual({
        classes: ["AcmeError"],
        factories: ["makeErr"],
        classFactories: ["defineErr"],
      });
      expect(config.errorClasses.python).toEqual(["HTTPError"]);

      for (const bad of [
        JSON.stringify({ include: [] }),
        JSON.stringify({ include: ["../outside.ts"] }),
        JSON.stringify({ tsconfig: true }),
        JSON.stringify({ tsconfig: "../tsconfig.json" }),
        JSON.stringify({ packageErrors: { pkg: { unknown: ["x"] } } }),
        '{"packageErrors":{"__proto__":{"classes":["X"]}}}',
        '{"errorClasses":{"__proto__":["X"]}}',
        '{"__proto__":{"registry":"/etc/passwd"}}',
        JSON.stringify({ exposure: "invalid" }),
      ]) {
        fx.write("callsign.config.json", bad);
        expect(() => loadConfig(fx.root), bad).toThrow(ConfigError);
      }
    });

    it("writeDefaultConfig rejects invalid namespaces with ConfigError", () => {
      fx = fixture({}, null);
      expect(() => writeDefaultConfig(fx.root, "bad")).toThrow(ConfigError);
    });
  });

  describe("registry validation", () => {
    it("rejects non-object roots, unknown keys, __proto__, and schemaVersion 1 failure sites", () => {
      expect(() => parseRegistryText("[]")).toThrow(RegistryError);
      expect(() => parseRegistryText('{"schemaVersion":1,"namespace":"APP","errors":{},"__proto__":{}}')).toThrow(RegistryError);
      expect(() =>
        parseRegistryText(
          JSON.stringify({
            schemaVersion: 1,
            namespace: "APP",
            errors: {
              "APP-AAAAAAAA": { status: "active", type: "failure-site", file: "a.ts", symbol: null, kind: null, message: null },
            },
          }),
        ),
      ).toThrow(RegistryError);
      expect(() =>
        parseRegistryText(
          JSON.stringify({
            schemaVersion: 2,
            namespace: "APP",
            errors: {
              "APP-AAAAAAAA": { status: "active", type: "failure-site", file: "a.ts", symbol: null, kind: null, message: null },
            },
          }),
        ),
      ).not.toThrow();
    });
  });

  describe("manifest validation", () => {
    it("rejects non-positive/float line numbers, __proto__ keys, and schemaVersion 1 failure sites", () => {
      fx = fixture({}, null);
      const write = (text: string) => {
        fx.write("m.json", text);
        return join(fx.root, "m.json");
      };
      const base = { schemaVersion: 1, namespace: "APP", release: "1.0.0", commit: null };
      const entry = { file: "a.ts", line: 1, symbol: null, kind: null, message: null };

      for (const bad of [
        JSON.stringify({ ...base, errors: { "APP-AAAAAAAA": { ...entry, line: 0 } } }),
        JSON.stringify({ ...base, errors: { "APP-AAAAAAAA": { ...entry, line: -3 } } }),
        JSON.stringify({ ...base, errors: { "APP-AAAAAAAA": { ...entry, line: 1.5 } } }),
        '{"schemaVersion":1,"namespace":"APP","release":"1.0.0","commit":null,"errors":{"__proto__":{"file":"a.ts","line":1,"symbol":null,"kind":null,"message":null}}}',
        '{"schemaVersion":1,"namespace":"APP","release":"1.0.0","commit":null,"errors":{},"__proto__":{}}',
        JSON.stringify({ ...base, errors: { "APP-AAAAAAAA": { ...entry, type: "failure-site" } } }),
      ]) {
        expect(() => readManifest(write(bad)), bad).toThrow(ManifestFileError);
      }

      const v2 = JSON.stringify({
        schemaVersion: 2,
        namespace: "APP",
        release: "1.0.0",
        commit: "abc123",
        errors: { "APP-AAAAAAAA": { ...entry, type: "failure-site" } },
      });
      expect(readManifest(write(v2)).schemaVersion).toBe(2);
    });
  });

  describe("baseline validation", () => {
    it("rejects empty file/expression, unknown keys, and __proto__", () => {
      fx = fixture({}, null);
      const write = (text: string) => {
        fx.write("b.json", text);
        return join(fx.root, "b.json");
      };
      for (const bad of [
        "[]",
        JSON.stringify({ version: 1, entries: [{ file: "", symbol: null, expression: "x" }] }),
        JSON.stringify({ version: 1, entries: [{ file: "a.ts", symbol: null, expression: "" }] }),
        JSON.stringify({ version: 1, entries: [{ file: "a.ts", symbol: 123, expression: "x" }] }),
        JSON.stringify({ version: 1, entries: [{ file: "a.ts", symbol: null, expression: "x", extra: 1 }] }),
        '{"version":1,"entries":[],"__proto__":{}}',
      ]) {
        expect(() => readBaseline(write(bad)), bad).toThrow(BaselineError);
      }
    });
  });
});
