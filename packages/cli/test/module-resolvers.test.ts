import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { aliasResolver } from "../src/aliases.js";
import { clearWorkspaceCache, entryCandidates, subpathImportResolver } from "../src/workspaces.js";
import { fixture, type Fixture } from "./helpers.js";

const CONFIG = { namespace: "APP", include: ["src/**/*.ts"] };
const ERRORS_TS = `export class AppError extends Error {}\nexport const makeAppError = (msg: string) => new AppError(msg);\n`;

function link(target: string, path: string, type: "file" | "junction"): boolean {
  mkdirSync(join(path, ".."), { recursive: true });
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

describe("extended TypeScript config resolution (parent extends, ${configDir}, references)", () => {
  let fx: Fixture;
  let outside: string | undefined;

  afterEach(() => {
    clearWorkspaceCache();
    fx?.cleanup();
    if (outside) {
      rmSync(outside, { recursive: true, force: true });
      outside = undefined;
    }
  });

  it("resolves ${configDir} in a parent extends config and solution-style references inside a workspace", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "mono", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: {
            baseUrl: "${configDir}",
            paths: {
              "@/*": ["${configDir}/src/*"],
            },
          },
        }),
        "apps/web/package.json": JSON.stringify({ name: "@acme/web" }),
        "apps/web/callsign.config.json": JSON.stringify(CONFIG),
        "apps/web/tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./tsconfig.app.json" }],
        }),
        "apps/web/tsconfig.app.json": JSON.stringify({
          extends: "../../tsconfig.base.json",
        }),
        "apps/web/src/errors.ts": ERRORS_TS,
        "apps/web/src/page.ts": [
          `import { AppError, makeAppError } from "@/errors";`,
          `export function run(flag: boolean) {`,
          `  if (flag) throw new AppError("boom");`,
          `  throw makeAppError("factory");`,
          `}`,
        ].join("\n"),
      },
      null,
    );

    const r = await fx.cli("--cwd", join(fx.root, "apps/web"), "scan", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ambiguous).toEqual([]);
    expect(r.json.sites.map((s: any) => [s.file, s.line, s.kind])).toEqual([
      ["src/page.ts", 3, "AppError"],
      ["src/page.ts", 4, "AppError"],
    ]);
  });

  it("follows parent extends up to the git repository root when not in a workspace", async () => {
    fx = fixture(
      {
        ".git/HEAD": "ref: refs/heads/main\n",
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: {
            paths: { "@/*": ["${configDir}/src/*"] },
          },
        }),
        "services/api/callsign.config.json": JSON.stringify(CONFIG),
        "services/api/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json" }),
        "services/api/src/errors.ts": ERRORS_TS,
        "services/api/src/handler.ts": `import { AppError } from "@/errors";\nexport function f() { throw new AppError("api"); }\n`,
      },
      null,
    );

    const r = await fx.cli("--cwd", join(fx.root, "services/api"), "scan", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ambiguous).toEqual([]);
    expect(r.json.sites.map((s: any) => [s.file, s.line, s.kind])).toEqual([["src/handler.ts", 2, "AppError"]]);
  });

  it("supports directory references and resolves ${configDir} relative to each referenced project", () => {
    fx = fixture(
      {
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@sub/*": ["${configDir}/src/*"] } },
        }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./sub" }],
        }),
        "sub/tsconfig.json": JSON.stringify({
          extends: "../tsconfig.base.json",
        }),
      },
      CONFIG,
    );

    const resolveAlias = aliasResolver(fx.root, undefined)!;
    expect(resolveAlias("src/index.ts", "@sub/errors")).toEqual({
      candidates: ["sub/src/errors"],
      viaPaths: true,
    });
  });

  it("terminates safely on circular extends chains and circular references graphs", () => {
    fx = fixture(
      {
        "tsconfig.ext-a.json": JSON.stringify({ extends: "./tsconfig.ext-b.json" }),
        "tsconfig.ext-b.json": JSON.stringify({
          extends: "./tsconfig.ext-a.json",
          compilerOptions: { paths: { "@a/*": ["./src/*"] } },
        }),
        "tsconfig.ref-a.json": JSON.stringify({
          extends: "./tsconfig.ext-a.json",
          references: [{ path: "./tsconfig.ref-b.json" }],
        }),
        "tsconfig.ref-b.json": JSON.stringify({
          references: [{ path: "./tsconfig.ref-a.json" }, { path: "./tsconfig.json" }],
          compilerOptions: { paths: { "@b/*": ["./src/b/*"] } },
        }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./tsconfig.ref-a.json" }],
        }),
      },
      CONFIG,
    );

    const resolveAlias = aliasResolver(fx.root, undefined)!;
    expect(resolveAlias("src/index.ts", "@a/errors")).toEqual({ candidates: ["src/errors"], viaPaths: true });
    expect(resolveAlias("src/index.ts", "@b/errors")).toEqual({ candidates: ["src/b/errors"], viaPaths: true });
    expect(resolveAlias("src/index.ts", "@missing/errors")).toBeNull();
  });

  it("rejects out-of-repo and symlinked extends targets outside the workspace and git root", () => {
    outside = mkdtempSync(join(tmpdir(), "callsign-outside-ts-"));
    writeFileSync(
      join(outside, "external.json"),
      JSON.stringify({ compilerOptions: { paths: { "@/*": ["${configDir}/src/*"] } } }),
    );

    fx = fixture(
      {
        ".git/HEAD": "ref: refs/heads/main\n",
        "apps/web/tsconfig.json": JSON.stringify({
          extends: ["../../../" + outside.split(/[\\/]/).pop() + "/external.json", "../../linked/external.json"],
        }),
      },
      null,
    );
    if (link(outside, join(fx.root, "linked"), "junction")) {
      const resolveAlias = aliasResolver(join(fx.root, "apps/web"), undefined)!;
      expect(resolveAlias("src/a.ts", "@/errors")).toBeNull();
    }
  });
});

describe("Node.js package.json #imports resolution", () => {
  let fx: Fixture;
  let outside: string | undefined;

  afterEach(() => {
    fx?.cleanup();
    if (outside) {
      rmSync(outside, { recursive: true, force: true });
      outside = undefined;
    }
  });

  it("resolves exact, conditional (source-first), and single-* wildcard #imports", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({
          name: "subpath-app",
          imports: {
            "#errors": {
              source: "./src/errors.ts",
              import: "./dist/esm/errors.js",
              default: "./dist/cjs/errors.cjs",
            },
            "#internal/*": {
              import: "./dist/esm/internal/*.js",
              default: "./src/internal/*.js",
            },
          },
        }),
        "src/errors.ts": ERRORS_TS,
        "src/internal/http.ts": `export class HttpError extends Error {}\n`,
        "src/app.ts": [
          `import { AppError } from "#errors";`,
          `import { HttpError } from "#internal/http";`,
          `export function run(flag: boolean) {`,
          `  if (flag) throw new AppError("app");`,
          `  throw new HttpError("http");`,
          `}`,
        ].join("\n"),
      },
      CONFIG,
    );

    const r = await fx.cli("scan", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ambiguous).toEqual([]);
    expect(r.json.sites.map((s: any) => [s.file, s.line, s.kind])).toEqual([
      ["src/app.ts", 4, "AppError"],
      ["src/app.ts", 5, "HttpError"],
    ]);
  });

  it("reports a subpath import ambiguity reason for unresolved #imports instead of packageErrors", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({
          name: "subpath-app",
          imports: {
            "#errors": "./src/errors.ts",
          },
        }),
        "src/app.ts": [
          `import { MissingError } from "#missing";`,
          `export function run() { throw new MissingError("x"); }`,
        ].join("\n"),
      },
      CONFIG,
    );

    const r = await fx.cli("scan", "--json");
    expect(r.code).toBe(0);
    expect(r.json.sites).toEqual([]);
    expect(r.json.ambiguous).toHaveLength(1);
    expect(r.json.ambiguous[0].reason).toContain('"#missing"');
    expect(r.json.ambiguous[0].reason).toContain("subpath import");
    expect(r.json.ambiguous[0].reason).not.toContain("packageErrors");
  });

  it("evaluates condition objects in source-first order and rejects symlinked package.json outside root", () => {
    outside = mkdtempSync(join(tmpdir(), "callsign-outside-pkg-"));
    writeFileSync(join(outside, "package.json"), JSON.stringify({ imports: { "#secret": "./src/secret.ts" } }));

    fx = fixture(
      {
        "package.json": JSON.stringify({
          imports: {
            "#cond": {
              default: "./dist/cjs/fallback.cjs",
              require: "./dist/cjs/req.cjs",
              import: "./dist/esm/imp.js",
              source: "./src/real.ts",
            },
          },
        }),
      },
      CONFIG,
    );

    const resolveImport = subpathImportResolver(fx.root);
    expect(resolveImport("src/a.ts", "#cond")).toEqual([
      "src/real.ts",
      "dist/esm/imp.js",
      "src/imp",
      "src/esm/imp",
      "dist/cjs/req.cjs",
      "src/req",
      "src/cjs/req",
      "dist/cjs/fallback.cjs",
      "src/fallback",
      "src/cjs/fallback",
    ]);

    if (link(join(outside, "package.json"), join(fx.root, "nested/package.json"), "file")) {
      const resolveNested = subpathImportResolver(fx.root);
      expect(resolveNested("nested/a.ts", "#secret")).toBeNull();
    }
  });
});

describe("dual-build workspace export mapping", () => {
  let fx: Fixture;

  afterEach(() => {
    clearWorkspaceCache();
    fx?.cleanup();
  });

  it("strips nested dual-build directory prefixes in entryCandidates", () => {
    expect(
      entryCandidates(
        {
          exports: {
            "./http": {
              import: "./dist/esm/http-errors.js",
              require: "./dist/cjs/http-errors.cjs",
            },
          },
        },
        "./http",
      ),
    ).toEqual([
      "dist/esm/http-errors.js",
      "src/http-errors",
      "src/esm/http-errors",
      "dist/cjs/http-errors.cjs",
      "src/cjs/http-errors",
      "src/http",
    ]);

    expect(entryCandidates({ exports: { ".": "./build/esm/main.mjs" } }, ".")).toContain("src/main");
    expect(entryCandidates({ exports: { ".": "./lib/cjs/main.cjs" } }, ".")).toContain("src/main");
  });

  it("resolves @acme/errors/http from a dual-build dist/esm and dist/cjs workspace package to src/http.ts", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "acme", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
        "packages/errors/package.json": JSON.stringify({
          name: "@acme/errors",
          exports: {
            "./http": {
              import: "./dist/esm/http.js",
              require: "./dist/cjs/http.cjs",
            },
            "./custom": {
              import: "./dist/esm/http-custom.js",
              require: "./dist/cjs/http-custom.cjs",
            },
          },
        }),
        "packages/errors/src/http.ts": `export class HttpError extends Error {}\n`,
        "packages/errors/src/http-custom.ts": `export class CustomHttpError extends Error {}\n`,
        "apps/web/package.json": JSON.stringify({ name: "@acme/web" }),
        "apps/web/callsign.config.json": JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"] }),
        "apps/web/src/page.ts": [
          `import { HttpError } from "@acme/errors/http";`,
          `import { CustomHttpError } from "@acme/errors/custom";`,
          `export function handle(flag: boolean) {`,
          `  if (flag) throw new HttpError("http");`,
          `  throw new CustomHttpError("custom");`,
          `}`,
        ].join("\n"),
      },
      null,
    );

    const r = await fx.cli("--cwd", join(fx.root, "apps/web"), "scan", "--json");
    expect(r.code).toBe(0);
    expect(r.json.ambiguous).toEqual([]);
    expect(r.json.sites.map((s: any) => [s.file, s.line, s.kind])).toEqual([
      ["src/page.ts", 4, "HttpError"],
      ["src/page.ts", 5, "CustomHttpError"],
    ]);
  });
});
