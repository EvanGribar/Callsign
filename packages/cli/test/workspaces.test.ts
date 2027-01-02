import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { globSync } from "tinyglobby";
import { loadConfig } from "../src/config.js";
import { scanProject } from "../src/scan.js";
import { clearWorkspaceCache, entryCandidates, parsePnpmWorkspace, readWorkspace, splitSpecifier, withWorkspaceCache } from "../src/workspaces.js";
import { fixture, type Fixture } from "./helpers.js";

vi.mock("tinyglobby", async (importOriginal) => {
  const actual = await importOriginal<typeof import("tinyglobby")>();
  return { ...actual, globSync: vi.fn(actual.globSync) };
});

const config = (namespace: string) => JSON.stringify({ namespace, include: ["src/**/*.ts"] });
const pkg = (name: string, extra: object = {}) => JSON.stringify({ name, ...extra });

/** apps/web (WEB) and apps/api (API) import @acme/errors (ERR) and @acme/shared (no config). */
function monorepo(): Fixture {
  return fixture(
    {
      "package.json": pkg("acme", { private: true }),
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - \"packages/*\" # shared code\n",
      "packages/errors/package.json": pkg("@acme/errors", { exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./http": "./dist/http.js" } }),
      "packages/errors/callsign.config.json": config("ERR"),
      "packages/errors/src/index.ts": [
        "export class NotFoundError extends Error {}",
        "export function notFound(what: string) { return new NotFoundError(`${what} not found`); }",
        "export function assertId(id: string) { if (!id) throw new Error(\"missing id\"); }",
        "export * from \"./http\";",
      ].join("\n"),
      "packages/errors/src/http.ts": "export class HttpError extends Error {}\nexport const errors = { Gone: class Gone extends HttpError {} };\n",
      "packages/shared/package.json": pkg("@acme/shared", { main: "src/index.ts" }),
      "packages/shared/src/index.ts": "export class SharedError extends Error {}\nexport class NotAnError {}\n",
      "apps/web/package.json": pkg("web"),
      "apps/web/callsign.config.json": config("WEB"),
      "apps/web/src/page.ts": [
        "import { NotFoundError, notFound, errors } from \"@acme/errors\";",
        "import { HttpError } from \"@acme/errors/http\";",
        "export function a() { throw new NotFoundError(\"page\"); }",
        "export function b() { throw notFound(\"user\"); }",
        "export function c() { throw new HttpError(\"http\"); }",
        "export function d() { throw new errors.Gone(\"gone\"); }",
      ].join("\n"),
      "apps/api/package.json": pkg("api"),
      "apps/api/callsign.config.json": config("API"),
      "apps/api/src/server.ts": [
        "import { SharedError, NotAnError } from \"@acme/shared\";",
        "export function a() { throw new SharedError(\"shared\"); }",
        "export function b() { throw new NotAnError(); }",
      ].join("\n"),
    },
    null,
  );
}

describe("workspaces", () => {
  let f: Fixture;
  afterEach(() => f?.cleanup());

  it("runs generate and check over every project from the workspace root, each with its own namespace", async () => {
    f = monorepo();
    const g = await f.cli("generate", "--json");
    expect(g.code).toBe(0);
    expect(g.json.workspaces.map((w: any) => [w.dir, w.namespace, w.assigned.length])).toEqual([
      ["apps/api", "API", 1],
      ["apps/web", "WEB", 4],
      ["packages/errors", "ERR", 1],
    ]);
    // Imports of workspace packages are followed into their source (dist/ maps back to src/).
    expect(g.json.workspaces[1].assigned.map((a: any) => a.kind)).toEqual(["NotFoundError", "NotFoundError", "HttpError", "Gone"]);
    expect(g.json.workspaces[0].ambiguous.map((a: any) => a.reason)).toEqual([
      expect.stringContaining('in "@acme/shared" (packages/shared), class `NotAnError` does not extend Error'),
    ]);
    expect(f.read("apps/web/src/page.ts")).toMatch(/identify\(new NotFoundError\("page"\), "WEB-[0-9A-F]{8}"\)/);
    expect(f.read("packages/errors/src/index.ts")).toMatch(/"ERR-[0-9A-F]{8}"/);
    expect(JSON.parse(f.read("apps/web/.callsign/errors.json")).namespace).toBe("WEB");
    // A package without its own config is only read, never changed.
    expect(f.read("packages/shared/src/index.ts")).not.toContain("identify");

    const c = await f.cli("check", "--json");
    expect(c.code).toBe(0);
    expect(c.json.summary).toMatchObject({ projects: 3, identified: 6 });

    f.write("apps/web/src/new.ts", 'export function x() { throw new Error("new"); }\n');
    const failed = await f.cli("check", "--json");
    expect(failed.code).toBe(1);
    expect(failed.json.autoFixable).toBe(true);
    expect(failed.json.issues).toEqual([expect.objectContaining({ type: "missing-identifier", workspace: "apps/web", file: "apps/web/src/new.ts" })]);
    const text = await f.cli("check");
    expect(text.out).toContain("apps/web/src/new.ts:1");
  });

  it("works the same from inside one package", async () => {
    f = monorepo();
    const r = await f.cli("--cwd", `${f.root}/apps/web`, "generate", "--json");
    expect(r.json.workspaces).toBeUndefined();
    expect(r.json.assigned).toHaveLength(4);
    expect(r.json.assigned[0].file).toBe("src/page.ts");
  });

  it("routes inspect by namespace and lists every project", async () => {
    f = monorepo();
    await f.cli("generate");
    const code = /"(WEB-[0-9A-F]{8})"/.exec(f.read("apps/web/src/page.ts"))![1]!;
    const i = await f.cli("inspect", code, "--json");
    expect(i.code).toBe(0);
    expect(i.json).toMatchObject({ workspace: "apps/web", source: { file: "src/page.ts", line: 4 } });
    const missing = await f.cli("inspect", "ZZZ-00000000", "--json");
    expect(missing.json.error.message).toContain("WEB (apps/web)");

    const l = await f.cli("list", "--file", "apps/web", "--json");
    expect(l.json.count).toBe(4);
    expect(l.json.errors[0]).toMatchObject({ workspace: "apps/web", file: "src/page.ts" });
  });

  it("fails check when two projects share a namespace", async () => {
    f = monorepo();
    f.write("apps/api/callsign.config.json", config("WEB"));
    await f.cli("generate");
    const c = await f.cli("check", "--json");
    expect(c.code).toBe(1);
    expect(c.json.issues[0]).toMatchObject({ type: "namespace-conflict", fix: { action: "choose-namespace", autoFixable: false } });
    const d = await f.cli("--cwd", `${f.root}/apps/web`, "doctor", "--json");
    expect(d.json.checks.find((x: any) => x.id === "workspace")).toMatchObject({ status: "fail" });
  });

  it("keeps a root config out of packages that have their own", async () => {
    f = monorepo();
    f.write("callsign.config.json", JSON.stringify({ namespace: "ROOT", include: ["**/*.ts"] }));
    f.write("scripts/build.ts", 'throw new Error("build");\n');
    const g = await f.cli("generate", "--json");
    expect(g.json.workspaces.map((w: any) => w.dir)).toEqual([".", "apps/api", "apps/web", "packages/errors"]);
    // The root project covers scripts/ and packages/shared (no config of its own), not the other projects.
    expect(g.json.workspaces[0].assigned.map((a: any) => a.file)).toEqual(["scripts/build.ts"]);
  });

  it("reports an invalid namespace in the workspace root config", async () => {
    f = monorepo();
    expect((await f.cli("generate")).code).toBe(0);
    f.write("callsign.config.json", JSON.stringify({ namespace: 123 }));

    const result = await f.cli("check", "--json");
    expect(result.code).toBe(2);
    expect(result.json.error).toMatchObject({
      type: "config-invalid",
      workspace: ".",
      details: [expect.stringContaining("namespace")],
    });
  });

  it("follows imports of a nested project's package from the root project that excludes it", async () => {
    f = monorepo();
    f.write("callsign.config.json", JSON.stringify({ namespace: "ROOT", include: ["**/*.ts"] }));
    f.write("scripts/use.ts", 'import { NotFoundError } from "@acme/errors";\nexport function x() { throw new NotFoundError("s"); }\n');
    const g = await f.cli("generate", "--json");
    const root = g.json.workspaces.find((w: any) => w.dir === ".");
    expect(root.ambiguous).toEqual([]);
    expect(root.assigned.map((a: any) => [a.file, a.kind])).toEqual([["scripts/use.ts", "NotFoundError"]]);
    expect(f.read("scripts/use.ts")).toMatch(/identify\(new NotFoundError\("s"\), "ROOT-[0-9A-F]{8}"\)/);
  });

  it("keeps workspace globs after comments and in multiline flow lists", () => {
    expect(parsePnpmWorkspace("packages:\n  - apps/*\n# a comment\n  - 'packages/*'\n\n  # indented\n  - tools/*\ncatalog:\n  - x\n")).toEqual(["apps/*", "packages/*", "tools/*"]);
    expect(parsePnpmWorkspace("packages:\n- apps/*\n- packages/*\nother: 1\n")).toEqual(["apps/*", "packages/*"]);
    expect(parsePnpmWorkspace("packages: [\n  apps/*, # web\n  # skipped\n  \"packages/*\",\n  '!**/test/**'\n]\ncatalog: []\n")).toEqual(["apps/*", "packages/*", "!**/test/**"]);
    expect(parsePnpmWorkspace("packages: # globs\n  - apps/*\n")).toEqual(["apps/*"]);
  });

  it("excludes everything below a negated directory with a trailing slash", () => {
    f = monorepo();
    expect(readWorkspace(f.root)!.packages.map((p) => p.dir)).toContain("packages/errors");
    f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - 'packages/**'\n  - '!**/test/'\n");
    f.write("packages/test/package.json", pkg("@acme/test"));
    f.write("packages/test/sub/package.json", pkg("@acme/test-sub"));
    const dirs = readWorkspace(f.root)!.packages.map((p) => p.dir);
    expect(dirs).toContain("packages/errors");
    expect(dirs).not.toContain("packages/test");
    expect(dirs).not.toContain("packages/test/sub");
  });

  it("adds the Next.js runtime import when next is declared in a package below a single root config", async () => {
    f = monorepo();
    for (const dir of ["apps/web", "apps/api", "packages/errors"]) f.remove(`${dir}/callsign.config.json`);
    f.write("callsign.config.json", JSON.stringify({ namespace: "ACME", include: ["**/src/**/*.ts"] }));
    f.write("apps/web/package.json", pkg("web", { dependencies: { next: "15.0.0" } }));
    f.write("apps/web/src/new.ts", 'export function x() { throw new Error("n"); }\n');
    f.write("apps/api/src/new.ts", 'export function x() { throw new Error("n"); }\n');
    await f.cli("generate", "--json");
    expect(f.read("apps/web/src/new.ts")).toContain('from "@callsign-dev/runtime/next"');
    expect(f.read("apps/api/src/new.ts")).toContain('from "@callsign-dev/runtime"');
  });

  it("supports one registry for the whole monorepo, following package imports inside it", async () => {
    f = monorepo();
    for (const dir of ["apps/web", "apps/api", "packages/errors"]) f.remove(`${dir}/callsign.config.json`);
    f.write("callsign.config.json", JSON.stringify({ namespace: "ACME", include: ["**/src/**/*.ts"] }));
    const g = await f.cli("generate", "--json");
    expect(g.json.workspaces).toBeUndefined();
    expect(g.json.assigned.filter((a: any) => a.file === "apps/web/src/page.ts")).toHaveLength(4);
    expect(g.json.assigned.every((a: any) => a.code.startsWith("ACME-"))).toBe(true);
  });

  it("still follows workspace packages when the app's tsconfig sets baseUrl", async () => {
    f = monorepo();
    f.write("apps/api/tsconfig.json", `{ "compilerOptions": { "baseUrl": "." } }`);
    const g = await f.cli("generate", "--json");
    expect(g.json.workspaces[0].ambiguous.map((a: any) => a.reason)).toEqual([
      expect.stringContaining('in "@acme/shared" (packages/shared), class `NotAnError` does not extend Error'),
    ]);
    expect(g.json.workspaces[0].assigned.map((a: any) => a.kind)).toEqual(["SharedError"]);
  });

  it("asks for one package when manifest runs at the workspace root", async () => {
    f = monorepo();
    const m = await f.cli("manifest", "--release", "1.0.0", "--json");
    expect(m.code).toBe(2);
    expect(m.json.error.type).toBe("workspace-root");
  });

  it("reads npm and Yarn workspaces from package.json", async () => {
    f = monorepo();
    f.remove("pnpm-workspace.yaml");
    f.write("package.json", pkg("acme", { workspaces: { packages: ["apps/*", "packages/*", "!apps/api"] } }));
    const g = await f.cli("generate", "--json");
    expect(g.json.workspaces.map((w: any) => w.dir)).toEqual(["apps/web", "packages/errors"]);
    const d = await f.cli("--cwd", `${f.root}/apps/web`, "doctor", "--json");
    expect(d.json.checks.find((x: any) => x.id === "workspace")).toMatchObject({ status: "pass", message: expect.stringContaining("package.json") });
  });

  it("parses workspace files and package entry points", () => {
    expect(parsePnpmWorkspace("packages:\n  - apps/*\n  - '!**/test/**'\ncatalog:\n  - x\n")).toEqual(["apps/*", "!**/test/**"]);
    expect(parsePnpmWorkspace("packages: [apps/*, \"packages/*\"]\n")).toEqual(["apps/*", "packages/*"]);
    expect(splitSpecifier("@acme/errors/http")).toEqual({ name: "@acme/errors", subpath: "./http" });
    expect(splitSpecifier("./x")).toBeNull();
    expect(entryCandidates({ exports: { "./*": { import: "./dist/*.js" } } }, "./http")).toEqual(["dist/http.js", "src/http"]);
    expect(entryCandidates({ main: "lib/index.js", types: "lib/index.d.ts" }, ".")).toEqual(["lib/index.js", "src/index", "lib/index", "index"]);
  });

  it("discovers packages from lerna.json", () => {
    f = fixture(
      {
        "package.json": pkg("acme-lerna", { private: true }),
        "lerna.json": JSON.stringify({ version: "1.0.0", packages: ["packages/*", "services/*"] }),
        "packages/core/package.json": pkg("@acme/core"),
        "services/auth/package.json": pkg("@acme/auth"),
      },
      null,
    );
    clearWorkspaceCache();
    const ws = readWorkspace(f.root);
    expect(ws?.source).toBe("lerna.json");
    expect(ws?.packages.map((p) => [p.dir, p.name])).toEqual([
      ["packages/core", "@acme/core"],
      ["services/auth", "@acme/auth"],
    ]);
  });

  it("discovers packages from nx.json and project.json", () => {
    f = fixture(
      {
        "package.json": pkg("acme-nx", { private: true }),
        "nx.json": JSON.stringify({ affected: { defaultBase: "main" } }),
        "apps/web/project.json": JSON.stringify({ name: "web" }),
        "apps/web/src/index.ts": 'throw new Error("web");\n',
        "libs/shared/project.json": JSON.stringify({ name: "shared-proj" }),
        "libs/shared/package.json": pkg("@acme/shared"),
        "libs/shared/src/index.ts": 'throw new Error("shared");\n',
      },
      null,
    );
    clearWorkspaceCache();
    const ws = readWorkspace(f.root);
    expect(ws?.source).toBe("nx.json");
    expect(ws?.packages.map((p) => [p.dir, p.name])).toEqual([
      ["apps/web", "web"],
      ["libs/shared", "@acme/shared"],
    ]);
  });

  it("discovers packages from rush.json (including JSONC comments)", () => {
    f = fixture(
      {
        "rush.json": `// Rush configuration\n{\n  /* project list */\n  "projects": [\n    { "packageName": "@acme/billing", "projectFolder": "apps/billing" },\n    { "packageName": "@acme/sdk", "projectFolder": "libs/sdk" },\n  ]\n}\n`,
        "apps/billing/package.json": pkg("@acme/billing"),
        "libs/sdk/package.json": pkg("@acme/sdk"),
      },
      null,
    );
    clearWorkspaceCache();
    const ws = readWorkspace(f.root);
    expect(ws?.source).toBe("rush.json");
    expect(ws?.packages.map((p) => [p.dir, p.name])).toEqual([
      ["apps/billing", "@acme/billing"],
      ["libs/sdk", "@acme/sdk"],
    ]);
  });

  it("treats a root callsign.config.json without namespace as a shared base config, not a separate project", async () => {
    f = monorepo();
    f.write("callsign.config.json", JSON.stringify({ exclude: ["**/*.test.*"], enforcement: "strict" }));
    f.write("apps/api/callsign.config.json", JSON.stringify({ extends: "//", namespace: "API", include: ["src/**/*.ts"] }));
    const g = await f.cli("generate", "--json");
    expect(g.code).toBe(0);
    expect(g.json.workspaces.map((w: any) => w.dir)).toEqual(["apps/api", "apps/web", "packages/errors"]);
  });

  it("sees workspace edits across sequential programmatic scanProject calls without clearing cache", async () => {
    f = fixture(
      {
        "package.json": pkg("acme", { private: true }),
        "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
        "packages/errors/package.json": pkg("@acme/errors", { main: "src/index.ts" }),
        "packages/errors/src/index.ts": "export class NotFoundError extends Error {}\n",
        "apps/web/package.json": pkg("web"),
        "apps/web/callsign.config.json": config("WEB"),
        "apps/web/src/page.ts": 'import { NotFoundError } from "@acme/errors";\nexport function load() { throw new NotFoundError("missing"); }\n',
      },
      null,
    );

    const loaded = loadConfig(join(f.root, "apps/web"));
    const first = await scanProject(loaded);
    expect(first.sites).toHaveLength(0);
    expect(first.ambiguous).toHaveLength(1);

    f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - 'packages/*'\n");

    const second = await scanProject(loaded);
    expect(second.sites).toHaveLength(1);
    expect(second.ambiguous).toHaveLength(0);
  });

  it("isolates concurrent in-process run() calls across different monorepos", async () => {
    f = monorepo();
    const other = monorepo();
    try {
      other.write("apps/web/callsign.config.json", config("WEB2"));
      other.write("apps/api/callsign.config.json", config("API2"));
      other.write("packages/errors/callsign.config.json", config("ERR2"));
      other.write("apps/web/src/extra.ts", 'export function extra() { throw new Error("extra"); }\n');

      const [g1, g2] = await Promise.all([f.cli("generate", "--json"), other.cli("generate", "--json")]);
      expect(g1.code).toBe(0);
      expect(g2.code).toBe(0);
      expect(g1.json.workspaces.map((w: any) => [w.dir, w.namespace, w.assigned.length])).toEqual([
        ["apps/api", "API", 1],
        ["apps/web", "WEB", 4],
        ["packages/errors", "ERR", 1],
      ]);
      expect(g2.json.workspaces.map((w: any) => [w.dir, w.namespace, w.assigned.length])).toEqual([
        ["apps/api", "API2", 1],
        ["apps/web", "WEB2", 5],
        ["packages/errors", "ERR2", 1],
      ]);

      const [c1, c2] = await Promise.all([f.cli("check", "--json"), other.cli("check", "--json")]);
      expect(c1.code).toBe(0);
      expect(c2.code).toBe(0);
      expect(c1.json.summary).toMatchObject({ projects: 3, identified: 6 });
      expect(c2.json.summary).toMatchObject({ projects: 3, identified: 7 });
    } finally {
      other.cleanup();
    }
  });

  it("scopes clearWorkspaceCache() to the active invocation without affecting concurrent scopes", async () => {
    f = monorepo();
    let releaseEdit!: () => void;
    const edited = new Promise<void>((resolve) => {
      releaseEdit = resolve;
    });
    let markRead!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      markRead = resolve;
    });
    let reads = 0;
    const signalRead = () => {
      if (++reads === 2) markRead();
    };

    const [kept, cleared] = await Promise.all([
      withWorkspaceCache(async () => {
        const before = readWorkspace(f.root)!.packages.map((p) => p.dir);
        signalRead();
        await edited;
        const after = readWorkspace(f.root)!.packages.map((p) => p.dir);
        return { before, after };
      }),
      withWorkspaceCache(async () => {
        const before = readWorkspace(f.root)!.packages.map((p) => p.dir);
        signalRead();
        await bothRead;
        f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
        clearWorkspaceCache();
        releaseEdit();
        const after = readWorkspace(f.root)!.packages.map((p) => p.dir);
        return { before, after };
      }),
    ]);

    expect(kept.before).toContain("packages/errors");
    expect(kept.after).toEqual(kept.before);
    expect(cleared.before).toContain("packages/errors");
    expect(cleared.after).not.toContain("packages/errors");
  });

  it("discovers workspace packages with globSync only once per workspace root during run(['check'])", async () => {
    f = monorepo();
    const g = await f.cli("generate", "--json");
    expect(g.code).toBe(0);

    const globMock = vi.mocked(globSync);
    globMock.mockClear();

    const c = await f.cli("check", "--json");
    expect(c.code).toBe(0);

    const workspaceDiscoveryCalls = globMock.mock.calls.filter(
      ([patterns, options]) =>
        options?.cwd === f.root &&
        Array.isArray(patterns) &&
        patterns.length > 0 &&
        patterns.every((p) => p.endsWith("/package.json")),
    );
    expect(workspaceDiscoveryCalls).toHaveLength(1);
  });
});
