import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const git = (f: Fixture, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: f.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const PY = (msg: string) => `def charge():\n    raise ValueError("${msg}")\n`;
const GO = (msg: string) => `package billing\n\nimport "errors"\n\nfunc Charge() error {\n\treturn errors.New("${msg}")\n}\n`;
const TS = (msg: string) => `export function f() {\n  throw new Error("${msg}");\n}\n`;

/** A TS app plus a Python service and a Go service, all under one pnpm workspace root. */
function mixed(): Fixture {
  const f = fixture({}, null);
  f.write("package.json", JSON.stringify({ name: "root", private: true }));
  f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - 'services/*'\n");
  f.write("apps/web/package.json", JSON.stringify({ name: "web" }));
  f.write("apps/web/callsign.config.json", JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"] }));
  f.write("apps/web/src/x.ts", TS("web failed"));
  f.write("services/py/package.json", JSON.stringify({ name: "py-svc" }));
  f.write("services/py/callsign.config.json", JSON.stringify({ namespace: "PY", include: ["app/**/*.py"] }));
  f.write("services/py/app/pay.py", PY("py failed"));
  f.write("services/go/package.json", JSON.stringify({ name: "go-svc" }));
  f.write("services/go/callsign.config.json", JSON.stringify({ namespace: "GO", include: ["**/*.go"] }));
  f.write("services/go/billing.go", GO("go failed"));
  return f;
}

describe("mixed-language workspace root", () => {
  it("generate, check and diff run every language's project with its own namespace", async () => {
    fx = mixed();
    const g = await fx.cli("generate", "--json");
    expect(g.code).toBe(0);
    const dirs = g.json.workspaces.map((w: any) => [w.dir, w.namespace]);
    expect(dirs).toEqual([["apps/web", "WEB"], ["services/go", "GO"], ["services/py", "PY"]]);

    for (const [dir, ns] of dirs) {
      const reg = JSON.parse(fx.read(`${dir}/.callsign/errors.json`));
      const codes = Object.keys(reg.errors);
      expect(codes).toHaveLength(1);
      expect(codes[0]).toMatch(new RegExp(`^${ns}-[0-9A-F]{8}$`));
    }
    expect(fx.read("services/py/app/pay.py")).toMatch(/identify/);

    const c = await fx.cli("check", "--json");
    expect(c.code).toBe(0);
    expect(c.json.workspaces).toHaveLength(3);

    // Snapshot each project's release, add a Python error, then diff the whole workspace.
    for (const dir of ["apps/web", "services/py", "services/go"]) {
      const m = await fx.cli("--cwd", `${fx.root}/${dir}`, "manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
      expect(m.code).toBe(0);
    }
    fx.write("services/py/app/refund.py", PY("refund failed").replace("charge", "refund"));
    expect((await fx.cli("generate")).code).toBe(0);
    const d = await fx.cli("diff", "1.0.0", "current", "--json");
    expect(d.code).toBe(0);
    const byDir = Object.fromEntries(d.json.workspaces.map((w: any) => [w.dir, w]));
    expect(Object.keys(byDir).sort()).toEqual(["apps/web", "services/go", "services/py"]);
    expect(byDir["services/py"].summary.added).toBe(1);
    expect(byDir["apps/web"].summary.added).toBe(0);
    expect(byDir["services/go"].summary.added).toBe(0);
    expect(byDir["services/go"].summary.retired ?? 0).toBe(0);
  });

  it("a code in a native-language project survives a move and is not mixed up with a TS code", async () => {
    fx = mixed();
    await fx.cli("generate");
    const before = Object.keys(JSON.parse(fx.read("services/py/.callsign/errors.json")).errors);
    fx.move("services/py/app/pay.py", "services/py/app/billing.py");
    expect((await fx.cli("generate")).code).toBe(0);
    const after = JSON.parse(fx.read("services/py/.callsign/errors.json")).errors;
    expect(Object.keys(after)).toEqual(before);
    expect(after[before[0]!].status).not.toBe("retired");
    expect((await fx.cli("check")).code).toBe(0);
  });
});

describe("check --base across workspace packages", () => {
  it("keeps retired entries and reports no namespace mismatch when one package changes", async () => {
    fx = mixed();
    await fx.cli("generate");
    git(fx, "init", "-q", "-b", "main");
    git(fx, "add", ".");
    git(fx, "commit", "-qm", "base");
    const webCode = Object.keys(JSON.parse(fx.read("apps/web/.callsign/errors.json")).errors)[0]!;

    // Remove the web error and generate: its code is retired (kept), the others are untouched.
    fx.write("apps/web/src/x.ts", "export const x = 1;\n");
    expect((await fx.cli("generate")).code).toBe(0);
    expect(JSON.parse(fx.read("apps/web/.callsign/errors.json")).errors[webCode].status).toBe("retired");

    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.code).toBe(0);
    const issueTypes = (r.json.issues ?? []).map((i: any) => i.type);
    expect(issueTypes).not.toContain("namespace-mismatch");
    expect(issueTypes).not.toContain("retired-code-removed");
  });

  it("fails when a package deletes a retired entry from its registry", async () => {
    fx = mixed();
    await fx.cli("generate");
    fx.write("apps/web/src/x.ts", "export const x = 1;\n");
    await fx.cli("generate");
    git(fx, "init", "-q", "-b", "main");
    git(fx, "add", ".");
    git(fx, "commit", "-qm", "base");
    const reg = JSON.parse(fx.read("apps/web/.callsign/errors.json"));
    const code = Object.keys(reg.errors)[0]!;
    delete reg.errors[code];
    fx.write("apps/web/.callsign/errors.json", JSON.stringify(reg, null, 2));
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.code).not.toBe(0);
    expect(JSON.stringify(r.json)).toContain(code);
    expect(JSON.stringify(r.json)).toContain("apps/web");
  });
});

const ERR_CLASS = (name: string, msg: string) => `export class ${name} extends Error {}\nexport function make() {\n  throw new ${name}("${msg}");\n}\n`;

describe("nested config discovery", () => {
  it("a nested callsign.config.json owns its files: the parent neither scans nor registers them", async () => {
    fx = fixture({}, { namespace: "ROOT", include: ["**/*.ts"] });
    fx.write("src/a.ts", TS("root failed"));
    fx.write("tools/gen/callsign.config.json", JSON.stringify({ namespace: "GEN", include: ["**/*.ts"] }));
    fx.write("tools/gen/b.ts", TS("gen failed"));
    expect((await fx.cli("generate")).code).toBe(0);
    const root = JSON.parse(fx.read(".callsign/errors.json")).errors;
    expect(Object.values(root).map((e: any) => e.file)).toEqual(["src/a.ts"]);
    // Running from the root never wrote the nested project; running inside it does.
    expect(() => fx.read("tools/gen/.callsign/errors.json")).toThrow();
    expect((await fx.cli("--cwd", `${fx.root}/tools/gen`, "generate")).code).toBe(0);
    const gen = Object.keys(JSON.parse(fx.read("tools/gen/.callsign/errors.json")).errors);
    expect(gen).toHaveLength(1);
    expect(gen[0]).toMatch(/^GEN-/);
    expect((await fx.cli("check")).code).toBe(0);
    expect(Object.keys(JSON.parse(fx.read(".callsign/errors.json")).errors)).toHaveLength(1);
  });
});

describe("tsconfig path alias edge cases in a workspace", () => {
  function twoApps(): Fixture {
    const f = fixture({}, null);
    f.write("package.json", JSON.stringify({ name: "root", private: true }));
    f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    for (const app of ["web", "api"]) {
      f.write(`apps/${app}/package.json`, JSON.stringify({ name: app }));
      f.write(`apps/${app}/callsign.config.json`, JSON.stringify({ namespace: app.toUpperCase(), include: ["src/**/*.ts"] }));
    }
    return f;
  }

  it("the same alias resolves per package to that package's own file", async () => {
    fx = twoApps();
    for (const app of ["web", "api"]) {
      fx.write(`apps/${app}/tsconfig.json`, `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`);
      fx.write(`apps/${app}/src/errors.ts`, `export class ${app === "web" ? "WebError" : "ApiError"} extends Error {}\n`);
      fx.write(`apps/${app}/src/use.ts`, `import { ${app === "web" ? "WebError" : "ApiError"} as E } from "@/errors";\nexport function f() {\n  throw new E("boom");\n}\n`);
    }
    const g = await fx.cli("generate", "--json");
    expect(g.code).toBe(0);
    const kinds = (app: string) => Object.values(JSON.parse(fx.read(`apps/${app}/.callsign/errors.json`)).errors).map((e: any) => e.kind);
    expect(kinds("web")).toEqual(["WebError"]);
    expect(kinds("api")).toEqual(["ApiError"]);
    expect((await fx.cli("check", "--strict", "--json")).code).toBe(0);
  });

  it("does not follow an alias that leaves the project into a sibling package it does not import by name", async () => {
    fx = twoApps();
    fx.write("apps/api/src/errors.ts", `export class ApiError extends Error {}\n`);
    fx.write("apps/web/tsconfig.json", `{ "compilerOptions": { "paths": { "@api/*": ["../api/src/*"] } } }`);
    fx.write("apps/web/src/use.ts", `import { ApiError } from "@api/errors";\nexport function f() {\n  throw new ApiError("boom");\n}\n`);
    expect((await fx.cli("generate")).code).toBe(0);
    // Nothing was written outside the web project, and the site is not guessed at.
    expect(() => fx.read("apps/api/.callsign/errors.json")).not.toThrow();
    expect(JSON.parse(fx.read("apps/api/.callsign/errors.json")).errors).toEqual({});
    expect(fx.read("apps/api/src/errors.ts")).toBe(`export class ApiError extends Error {}\n`);
    expect(JSON.parse(fx.read("apps/web/.callsign/errors.json")).errors).toEqual({});
    expect(fx.read("apps/web/src/use.ts")).not.toContain("identify");
  });
});
