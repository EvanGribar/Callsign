import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const config = (namespace: string) => JSON.stringify({ namespace, include: ["src/**/*.ts"] });
const pkg = (name: string) => JSON.stringify({ name });
const throws = (message: string, fn = "f") => `export function ${fn}() {\n  throw new Error("${message}");\n}\n`;

/** A workspace of web (WEB) and api (API); extra projects can share a namespace. */
function workspace(namespaces: Record<string, string> = { web: "WEB", api: "API" }): Fixture {
  const f = fixture({}, null);
  f.write("package.json", JSON.stringify({ name: "root", private: true }));
  f.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
  for (const [dir, ns] of Object.entries(namespaces)) {
    f.write(`apps/${dir}/package.json`, pkg(dir));
    f.write(`apps/${dir}/callsign.config.json`, config(ns));
    f.write(`apps/${dir}/src/x.ts`, throws(`${dir} failed`));
  }
  return f;
}

const git = (f: Fixture, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: f.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("workspace root: commands that need one project", () => {
  it("annotate and setup report a workspace-root error, not a config error", async () => {
    fx = workspace();
    const a = await fx.cli("annotate", "--plan", "--json");
    expect(a.code).toBe(2);
    expect(a.json.error.type).toBe("workspace-root");
    expect(a.json.error.details.join("\n")).toContain("--cwd <package dir> annotate --plan");

    // No root config, several packages: setup and init ask for one package at a time.
    const s = await fx.cli("setup", "--json");
    expect(s.code).toBe(2);
    expect(s.json.error.type).toBe("workspace-root");
    expect(s.json.error.details.length).toBeGreaterThan(0);

    const i = await fx.cli("init", "--json");
    expect(i.code).toBe(2);
    expect(i.json.error.type).toBe("workspace-root");
    expect(i.json.error.details.join("\n")).toContain("--cwd apps/api init --namespace API");

    // --single-project allows creating a single root config.
    const single = await fx.cli("init", "--single-project", "--json");
    expect(single.code).toBe(0);
    expect(single.json.configCreated).toBe(true);
    expect(single.json.namespace).toBe("ROOT");
  });

  it("init infers namespace from package manifest and rejects conflicting --namespace", async () => {
    fx = fixture({ "package.json": JSON.stringify({ name: "@acme/billing-api" }), "src/a.ts": throws("boom") }, null);
    const created = await fx.cli("init", "--json");
    expect(created.code).toBe(0);
    expect(created.json.configCreated).toBe(true);
    expect(created.json.namespace).toBe("BILLINGAPI");

    const same = await fx.cli("init", "--namespace", "BILLINGAPI", "--json");
    expect(same.code).toBe(0);
    expect(same.json.configCreated).toBe(false);

    const conflict = await fx.cli("init", "--namespace", "OTHER", "--json");
    expect(conflict.code).toBe(2);
    expect(conflict.json.error.type).toBe("config-invalid");
    expect(conflict.json.error.message).toContain("BILLINGAPI");
    expect(conflict.json.error.message).toContain("OTHER");
  });

  it("exposure runs every project from the workspace root", async () => {
    fx = workspace();
    const r = await fx.cli("exposure", "--json");
    expect(r.code).toBe(0);
    expect(r.json.workspaces.map((w: any) => [w.dir, w.namespace])).toEqual([
      ["apps/api", "API"],
      ["apps/web", "WEB"],
    ]);
    expect(r.json.workspaces[0].summary).toBeDefined();
    const text = await fx.cli("exposure");
    expect(text.out).toContain("── apps/api (API)");
    expect(text.out).toContain("── apps/web (WEB)");
  });
});

describe("setup: reused retired codes", () => {
  it("does not mark generate as done while a retired code is reused", async () => {
    fx = fixture({});
    const withCode = (msg: string, fn = "beta") => `import { identify } from "@callsign/runtime";\nexport function ${fn}() {\n  throw identify(new Error("${msg}"), "APP-00000002");\n}\n`;
    fx.write("src/b.ts", withCode("beta"));
    await fx.cli("generate");
    fx.remove("src/b.ts");
    await fx.cli("generate"); // retires APP-00000002
    fx.write("src/other.ts", withCode("something else entirely", "unrelated"));

    const r = await fx.cli("setup", "--json", "--ci", "none", "--no-agents");
    expect(r.code).toBe(1);
    expect(r.json.steps.find((s: any) => s.id === "generate").status).toBe("failed");
    expect(r.json.generate.reused).toHaveLength(1);
    expect(r.json.nextSteps.length).toBeGreaterThan(0);
    expect(r.json.nextSteps.join("\n")).toContain("--fix-reused");
    const text = await fx.cli("setup", "--ci", "none", "--no-agents");
    expect(text.out).toContain("Could not finish generating identifiers");
    expect(text.out).toContain("APP-00000002");
    expect(text.out).toContain("Next steps:");
    expect(text.out).toContain("--fix-reused");
  });
});

describe("workspace diff", () => {
  it("compares the projects that have the release and reports the rest as skipped", async () => {
    fx = workspace();
    await fx.cli("generate");
    // Only web has a manifest for 1.0.0.
    const m = await fx.cli("--cwd", `${fx.root}/apps/web`, "manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    expect(m.code).toBe(0);
    fx.write("apps/web/src/y.ts", throws("new one", "g"));
    await fx.cli("generate");

    const r = await fx.cli("diff", "1.0.0", "current", "--json");
    expect(r.code).toBe(0);
    const byDir = Object.fromEntries(r.json.workspaces.map((w: any) => [w.dir, w]));
    expect(byDir["apps/web"].summary.added).toBe(1);
    expect(byDir["apps/api"].skipped).toMatchObject({ type: "diff-source-not-found" });
    expect(byDir["apps/api"].skipped.message).toContain("1.0.0");

    const text = await fx.cli("diff", "1.0.0");
    expect(text.code).toBe(0);
    expect(text.out).toContain("Skipped:");
    const md = await fx.cli("diff", "1.0.0", "--markdown");
    expect(md.out).toContain("### apps/api (API)\n\nSkipped:");
  });

  it("takes a manifest path relative to the workspace root, for the project it belongs to", async () => {
    fx = workspace();
    await fx.cli("generate");
    await fx.cli("--cwd", `${fx.root}/apps/web`, "manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    const r = await fx.cli("diff", "apps/web/callsign-manifest-1.0.0.json", "--json");
    expect(r.code).toBe(0);
    const byDir = Object.fromEntries(r.json.workspaces.map((w: any) => [w.dir, w]));
    expect(byDir["apps/web"].from.release).toBe("1.0.0");
    expect(byDir["apps/api"].skipped.message).toContain("namespace WEB");
  });

  it("still fails when no project can be compared", async () => {
    fx = workspace();
    await fx.cli("generate");
    const r = await fx.cli("diff", "9.9.9", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("diff-source-not-found");
  });
});

describe("inspect and context with a shared namespace", () => {
  it("find the project whose registry has the code", async () => {
    fx = workspace({ web: "SAME", api: "SAME" });
    await fx.cli("generate");
    const registry = (dir: string) => Object.keys(JSON.parse(fx.read(`apps/${dir}/.callsign/errors.json`)).errors);
    const [apiCode] = registry("api");
    const [webCode] = registry("web");
    expect(apiCode).not.toBe(webCode);

    for (const [code, dir] of [[webCode, "apps/web"], [apiCode, "apps/api"]] as const) {
      const i = await fx.cli("inspect", code!, "--json");
      expect(i.code, code).toBe(0);
      expect(i.json.workspace).toBe(dir);
      const c = await fx.cli("context", code!, "--json");
      expect(c.code, code).toBe(0);
      expect(c.json.workspace).toBe(dir);
    }
  });
});

describe("check at a workspace root prints what a single project prints", () => {
  it("shows the --changed scope, the --base confirmation and the fix tips", async () => {
    fx = workspace();
    await fx.cli("generate");
    git(fx, "init", "-q", "-b", "main");
    git(fx, "add", ".");
    git(fx, "commit", "-qm", "initial");

    const passed = await fx.cli("check", "--base", "HEAD");
    expect(passed.code).toBe(0);
    expect(passed.out).toContain("Registry history compared with HEAD");
    expect(passed.out).toContain("nothing lost or rewritten");

    // An unidentified error in api, and the same code twice in web.
    fx.write("apps/api/src/new.ts", throws("brand new", "n"));
    const changed = await fx.cli("check", "--changed");
    expect(changed.code).toBe(1);
    expect(changed.out).toMatch(/Callsign check failed \(2 projects\) \(\d+ changed files since HEAD/);
    expect(changed.out).toContain("Run `callsign generate` here to fix all of these.");

    await fx.cli("generate");
    const code = Object.keys(JSON.parse(fx.read("apps/web/.callsign/errors.json")).errors)[0]!;
    fx.write("apps/web/src/dup.ts", `import { identify } from "@callsign/runtime";\nexport function d() {\n  throw identify(new Error("dup"), "${code}");\n}\n`);
    const dup = await fx.cli("check");
    expect(dup.code).toBe(1);
    expect(dup.out).toContain("callsign generate --fix-duplicates --dry-run");
  });
});
