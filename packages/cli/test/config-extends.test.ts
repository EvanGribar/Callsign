import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, EXTENDS_ROOT, loadConfig } from "../src/config.js";
import { clearWorkspaceCache } from "../src/workspaces.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => {
  fx?.cleanup();
  clearWorkspaceCache();
});

describe("config inheritance (extends)", () => {
  it('resolves "extends": "//" from the workspace root and merges shared fields while keeping local fields local', () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
        "callsign.config.json": JSON.stringify({
          namespace: "ROOT",
          include: ["scripts/**/*.ts"],
          exclude: ["**/*.test.*", "**/generated/**"],
          registry: ".callsign/root-errors.json",
          baseline: ".callsign/root-baseline.json",
          gitignore: false,
          tsconfig: false,
          packageErrors: {
            "@acme/http": { classes: ["HttpError"], factories: ["makeHttpError"] },
            zod: { classes: ["ZodError"] },
          },
          errorClasses: {
            python: ["HTTPError"],
          },
          enforcement: "strict",
          exposure: "strict",
        }),
        "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
        "packages/api/callsign.config.json": JSON.stringify({
          extends: EXTENDS_ROOT,
          namespace: "API",
          exclude: ["**/fixtures/**", "**/*.test.*"],
          packageErrors: {
            "@acme/http": { classes: ["GatewayError"], classFactories: ["createError"] },
          },
          errorClasses: {
            python: ["CustomPyError"],
            ruby: ["AppError"],
          },
        }),
      },
      null,
    );

    const loaded = loadConfig(join(fx.root, "packages/api"));
    expect(loaded.fromFile).toBe(true);
    // Local-only fields never inherit from parent
    expect(loaded.config.namespace).toBe("API");
    expect(loaded.config.registry).toBe(".callsign/errors.json");
    expect(loaded.config.baseline).toBe(".callsign/baseline.json");
    expect(loaded.config.include).toEqual(["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"]);

    // Shared fields inherit and merge
    expect(loaded.config.exclude).toEqual(["**/*.test.*", "**/generated/**", "**/fixtures/**"]);
    expect(loaded.config.gitignore).toBe(false);
    expect(loaded.config.tsconfig).toBe(false);
    expect(loaded.config.enforcement).toBe("strict");
    expect(loaded.config.exposure).toBe("strict");
    expect(loaded.config.packageErrors).toEqual({
      "@acme/http": {
        classes: ["HttpError", "GatewayError"],
        factories: ["makeHttpError"],
        classFactories: ["createError"],
      },
      zod: { classes: ["ZodError"] },
    });
    expect(loaded.config.errorClasses).toEqual({
      python: ["HTTPError", "CustomPyError"],
      ruby: ["AppError"],
    });
  });

  it("lets child scalar settings override parent settings (including legacy strict)", () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "callsign.config.json": JSON.stringify({
          strict: true,
          exposure: "strict",
          gitignore: false,
          tsconfig: false,
        }),
        "packages/web/package.json": JSON.stringify({ name: "web" }),
        "packages/web/callsign.config.json": JSON.stringify({
          extends: "//",
          namespace: "WEB",
          enforcement: "default",
          exposure: "report",
          gitignore: true,
          tsconfig: "tsconfig.json",
        }),
      },
      null,
    );

    const loaded = loadConfig(join(fx.root, "packages/web"));
    expect(loaded.config.enforcement).toBe("default");
    expect(loaded.config.exposure).toBe("report");
    expect(loaded.config.gitignore).toBe(true);
    expect(loaded.config.tsconfig).toBe("tsconfig.json");
  });

  it("resolves workspace-relative parent configs and multi-level inheritance chains", () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "callsign.config.json": JSON.stringify({
          exclude: ["**/*.test.*"],
          enforcement: "baseline",
        }),
        "config/callsign.backend.json": JSON.stringify({
          extends: "//",
          exclude: ["**/migrations/**"],
          exposure: "strict",
        }),
        "packages/api/package.json": JSON.stringify({ name: "api" }),
        "packages/api/callsign.config.json": JSON.stringify({
          extends: "../../config/callsign.backend.json",
          namespace: "API",
        }),
      },
      null,
    );

    const loaded = loadConfig(join(fx.root, "packages/api"));
    expect(loaded.config.namespace).toBe("API");
    expect(loaded.config.enforcement).toBe("baseline");
    expect(loaded.config.exposure).toBe("strict");
    expect(loaded.config.exclude).toEqual(["**/*.test.*", "**/migrations/**"]);
  });

  it("throws ConfigError on inheritance cycles", () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "a.json": JSON.stringify({ extends: "./b.json" }),
        "b.json": JSON.stringify({ extends: "./a.json" }),
        "packages/api/package.json": JSON.stringify({ name: "api" }),
        "packages/api/callsign.config.json": JSON.stringify({
          extends: "../../a.json",
          namespace: "API",
        }),
      },
      null,
    );

    expect(() => loadConfig(join(fx.root, "packages/api"))).toThrow(ConfigError);
    expect(() => loadConfig(join(fx.root, "packages/api"))).toThrow(/cycle/i);
  });

  it('throws ConfigError when root config itself has "extends": "//"', () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "callsign.config.json": JSON.stringify({ extends: "//" }),
        "packages/api/package.json": JSON.stringify({ name: "api" }),
        "packages/api/callsign.config.json": JSON.stringify({ extends: "//", namespace: "API" }),
      },
      null,
    );

    expect(() => loadConfig(join(fx.root, "packages/api"))).toThrow(ConfigError);
    expect(() => loadConfig(join(fx.root, "packages/api"))).toThrow(/cycle/i);
  });

  it("throws ConfigError when extends path escapes the workspace root or is absolute", () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "packages/api/package.json": JSON.stringify({ name: "api" }),
        "packages/api/callsign.config.json": JSON.stringify({
          extends: "../../../outside.json",
          namespace: "API",
        }),
      },
      null,
    );

    expect(() => loadConfig(join(fx.root, "packages/api"))).toThrow(ConfigError);
    expect(() => loadConfig(join(fx.root, "packages/api"))).toThrow(/escapes workspace root/i);

    fx.write(
      "packages/api/callsign.config.json",
      JSON.stringify({ extends: "/etc/passwd", namespace: "API" }),
    );
    expect(() => loadConfig(join(fx.root, "packages/api"))).toThrow(ConfigError);
  });

  it('throws ConfigError when "extends": "//" is used outside a workspace or root config is missing', () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "standalone" }),
        "callsign.config.json": JSON.stringify({ extends: "//", namespace: "APP" }),
      },
      null,
    );
    expect(() => loadConfig(fx.root)).toThrow(ConfigError);
    expect(() => loadConfig(fx.root)).toThrow(/outside a workspace/i);
  });
});
