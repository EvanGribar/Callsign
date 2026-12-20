import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tinyglobby from "tinyglobby";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as boundary from "../src/boundary.js";
import { loadConfig } from "../src/config.js";
import { fixture, type Fixture } from "./helpers.js";

const THROW = `export function f() { throw new Error("x"); }\n`;

let fx: Fixture;
let outside: string | undefined;

afterEach(() => {
  vi.doUnmock("tinyglobby");
  vi.doUnmock("../src/boundary.js");
  vi.resetModules();
  fx?.cleanup();
  if (outside) {
    rmSync(outside, { recursive: true, force: true });
    outside = undefined;
  }
});

describe("single-pass glob walks and cached boundary checks", () => {
  it("discoverFiles runs exactly one globSync walk with gitignore, nested configs, and dot-directories", async () => {
    fx = fixture(
      {
        ".gitignore": "ignored.ts\n",
        "pkg/.gitignore": "local.ts\n",
        "src/a.ts": THROW,
        "ignored.ts": THROW,
        "pkg/local.ts": THROW,
        "pkg/kept.ts": THROW,
        ".hidden/secret.ts": THROW,
        "nested/callsign.config.json": JSON.stringify({ namespace: "SUB" }),
        "nested/src/b.ts": THROW,
      },
      { namespace: "APP" },
    );

    const calls: string[][] = [];
    vi.resetModules();
    vi.doMock("tinyglobby", () => ({
      ...tinyglobby,
      globSync: (...args: Parameters<typeof tinyglobby.globSync>) => {
        const patterns = Array.isArray(args[0]) ? args[0] : [args[0]];
        calls.push(patterns);
        return tinyglobby.globSync(...args);
      },
    }));

    const { discoverFiles } = await import("../src/scan.js");
    const files = await discoverFiles(loadConfig(fx.root));

    expect(calls).toHaveLength(1);
    expect(files).toEqual(["pkg/kept.ts", "src/a.ts"]);
  });

  it("scanProject in a workspace does not trigger an extra nestedProjects walk and handles excluded workspace packages", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
        "src/app.ts": [
          'import { AppError } from "@acme/shared";',
          'export function run() { throw new AppError("boom"); }',
        ].join("\n"),
        "packages/shared/package.json": JSON.stringify({ name: "@acme/shared", main: "./src/index.ts" }),
        "packages/shared/callsign.config.json": JSON.stringify({ namespace: "SHR" }),
        "packages/shared/src/index.ts": "export class AppError extends Error {}\n",
      },
      { namespace: "APP", exclude: ["packages/shared/**"] },
    );

    const calls: string[][] = [];
    vi.resetModules();
    vi.doMock("tinyglobby", () => ({
      ...tinyglobby,
      globSync: (...args: Parameters<typeof tinyglobby.globSync>) => {
        const patterns = Array.isArray(args[0]) ? args[0] : [args[0]];
        calls.push(patterns);
        return tinyglobby.globSync(...args);
      },
    }));

    const { scanProject } = await import("../src/scan.js");
    const scan = await scanProject(loadConfig(fx.root), { includeSource: false });

    // No standalone **/callsign.config.json walk from nestedProjects().
    expect(calls.some((p) => p.length === 1 && p[0] === "**/callsign.config.json")).toBe(false);
    // Excluded workspace package with its own callsign.config.json is still resolved as external.
    expect(scan.sites.map((s) => [s.file, s.kind, s.message])).toEqual([["src/app.ts", "AppError", "boom"]]);
    expect(scan.files.map((f) => f.file)).toEqual(["src/app.ts"]);
  });

  it("detectLanguages runs one globSync walk and uses insideRootChecker without uncached isInsideRoot", async () => {
    outside = mkdtempSync(join(tmpdir(), "callsign-detect-outside-"));
    writeFileSync(join(outside, "escaped.ts"), THROW);

    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "polyglot" }),
        "src/index.ts": THROW,
        "services/py/setup.py": "raise ValueError('bad')\n",
        "services/py/requirements-dev.txt": "pytest\n",
        "services/go/go.mod": "module example.com/app\n",
        "services/go/main.go": "package main\n",
        "services/kt/build.gradle.kts": "plugins {}\n",
        "services/java/Main.java": "class Main {}\n",
        "services/rb/app.gemspec": "Gem::Specification.new {}\n",
        "services/php/composer.json": "{}\n",
        "services/php/index.php": "<?php\n",
      },
      null,
    );
    mkdirSync(join(fx.root, "src"), { recursive: true });
    try {
      symlinkSync(join(outside, "escaped.ts"), join(fx.root, "src/linked.ts"), "file");
    } catch {
      // Skip symlink assertion on platforms without symlink privileges.
    }

    let globCalls = 0;
    let uncachedInsideRootCalls = 0;
    let checkerFactoryCalls = 0;

    vi.resetModules();
    vi.doMock("tinyglobby", () => ({
      ...tinyglobby,
      globSync: (...args: Parameters<typeof tinyglobby.globSync>) => {
        globCalls++;
        return tinyglobby.globSync(...args);
      },
    }));
    vi.doMock("../src/boundary.js", () => ({
      ...boundary,
      isInsideRoot: (...args: Parameters<typeof boundary.isInsideRoot>) => {
        uncachedInsideRootCalls++;
        return boundary.isInsideRoot(...args);
      },
      insideRootChecker: (...args: Parameters<typeof boundary.insideRootChecker>) => {
        checkerFactoryCalls++;
        return boundary.insideRootChecker(...args);
      },
    }));

    const { detectLanguages } = await import("../src/languages/detect.js");
    const langs = detectLanguages(fx.root);

    expect(globCalls).toBe(1);
    expect(uncachedInsideRootCalls).toBe(0);
    expect(checkerFactoryCalls).toBe(1);

    const byId = new Map(langs.map((l) => [l.id, l]));
    // package.json is NOT counted as a JS file; linked.ts symlink is rejected.
    expect(byId.get("javascript")).toMatchObject({ files: 1, included: true });
    // setup.py is counted as both a Python source file and a Python manifest.
    expect(byId.get("python")).toMatchObject({ files: 1, included: true });
    // go.mod is a Go manifest, not counted as JS.
    expect(byId.get("go")).toMatchObject({ files: 1, included: true });
    // build.gradle.kts is counted as Kotlin and serves as manifest for both Kotlin and Java.
    expect(byId.get("kotlin")).toMatchObject({ files: 1, included: true });
    expect(byId.get("java")).toMatchObject({ files: 1, included: true });
    // app.gemspec is counted as both Ruby source and Ruby manifest.
    expect(byId.get("ruby")).toMatchObject({ files: 1, included: true });
    expect(byId.get("php")).toMatchObject({ files: 1, included: true });
  });

  it("init on an existing config does not run a separate discoverFiles pass before scanning", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "app" }),
        "src/a.ts": THROW,
        "scripts/helper.py": "raise ValueError('x')\n",
      },
      { namespace: "APP", include: ["src/**/*.ts"] },
    );

    let globCalls = 0;
    vi.resetModules();
    vi.doMock("tinyglobby", () => ({
      ...tinyglobby,
      globSync: (...args: Parameters<typeof tinyglobby.globSync>) => {
        globCalls++;
        return tinyglobby.globSync(...args);
      },
    }));

    const { init } = await import("../src/project.js");
    const result = await init(fx.root);

    // 1 walk for detectLanguages + 1 walk for scanProject (no extra discoverFiles walk).
    expect(globCalls).toBe(2);
    expect(result.configCreated).toBe(false);
    expect(result.languages.find((l) => l.id === "javascript")?.included).toBe(true);
    expect(result.languages.find((l) => l.id === "python")?.included).toBe(false);
  });
});
