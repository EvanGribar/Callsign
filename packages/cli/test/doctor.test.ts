import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../src/cli.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const RUNTIME = `import { identify } from "@callsign/runtime";\n`;

/** A project with both packages declared and "installed" at the given versions. */
function installed(
  files: Record<string, string>,
  pkg: object = {},
  versions = { cli: VERSION, runtime: VERSION },
): Fixture {
  const f = fixture(files);
  f.write(
    "package.json",
    JSON.stringify({
      name: "app",
      dependencies: { "@callsign/runtime": "x" },
      devDependencies: { "@callsign/cli": "x" },
      ...pkg,
    }),
  );
  f.write("node_modules/@callsign/cli/package.json", JSON.stringify({ version: versions.cli }));
  f.write("node_modules/@callsign/runtime/package.json", JSON.stringify({ version: versions.runtime }));
  return f;
}

const byId = (json: any) => Object.fromEntries(json.checks.map((c: any) => [c.id, c]));

describe("doctor", () => {
  it("reports a healthy setup", async () => {
    fx = installed(
      {
        "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n`,
        ".github/workflows/ci.yml": "steps:\n  - run: npm run errors:check\n",
      },
      { scripts: { "errors:check": "callsign check" } },
    );
    fx.write("AGENTS.md", "# Agents\n\n## Error codes (Callsign)\n\nRules.\n");
    await fx.cli("generate");
    const r = await fx.cli("doctor", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ command: "doctor", ok: true, version: VERSION, fixed: [] });
    const c = byId(r.json);
    for (const id of ["config", "cli", "runtime", "check", "ambiguous", "ci", "agents"])
      expect(c[id].status, id).toBe("pass");
    expect(c.ci.details).toEqual([".github/workflows/ci.yml"]);
    expect(c.monitoring.status).toBe("skip");
    expect(c.framework.status).toBe("skip");
    expect(r.json.summary).toEqual({ passed: 7, warnings: 0, failed: 0, skipped: 4 });
  });

  it("recognizes the Callsign GitHub Action as the CI check", async () => {
    fx = installed({
      "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n`,
      ".github/workflows/ci.yml": "steps:\n  - uses: EvanGribar/Callsign@v0.3.1\n    with:\n      changed-only: true\n",
    });
    await fx.cli("generate");
    const c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.ci).toMatchObject({ status: "pass", details: [".github/workflows/ci.yml"] });
  });

  it("gives fixes a consumer can follow: pinned URLs, no repository-relative paths", async () => {
    // Everything unset up: every fix doctor can produce, with only the installed package to go on.
    fx = fixture({ "src/a.ts": `throw new Error("a");\n` }, null);
    fx.write("package.json", JSON.stringify({ name: "app", dependencies: { express: "x", "@sentry/node": "x" } }));
    const r = await fx.cli("doctor", "--json");
    const fixes = r.json.checks.map((c: any) => c.fix).filter(Boolean);
    expect(fixes.length).toBeGreaterThanOrEqual(5);
    for (const f of fixes) {
      expect(f.instructions, f.action).not.toMatch(/\bdocs\/[a-z-]+\.md/);
      expect(f.instructions, f.action).not.toMatch(/callsign-setup skill/);
      if (f.docs) {
        expect(f.docs, f.action).toMatch(
          /^https:\/\/github\.com\/EvanGribar\/Callsign\/blob\/v[^/]+\/docs\/[a-z-]+\.md$/,
        );
        expect(f.docs.includes(`/blob/v${VERSION}/`), f.action).toBe(true);
      }
    }
    const c = byId(r.json);
    expect(c.agents.fix.instructions).toContain("## Error codes (Callsign)");
    expect(c.agents.fix.instructions).toContain("npx --no -- callsign setup --ci none");
    expect(c.agents.fix.instructions).toContain("npx --no -- callsign context");
    expect(c.agents.fix.instructions).toContain("npx --no -- callsign check");
    expect(c.agents.fix.instructions).not.toContain("provisional previews");
    expect(c.agents.fix.instructions.length).toBeLessThan(500);
    expect(c.agents.fix.docs).toBe(`https://github.com/EvanGribar/Callsign/blob/v${VERSION}/docs/agents.md`);
    expect(c.cli.fix.instructions).toContain(`releases/tag/v${VERSION}`);
    expect(c.cli.fix.instructions).toContain(`callsign-cli-${VERSION}.tgz`);
  });

  it("adapts compact agents fix instructions to npm, pnpm, and .callsign/cli runners without embedding the full snippet", async () => {
    // npm project without callsign.config.json falls back to suggested namespace
    fx = fixture(
      { "package.json": JSON.stringify({ name: "@acme/billing-api" }), "src/a.ts": `export const x = 1;\n` },
      null,
    );
    let c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.agents).toMatchObject({
      status: "warn",
      fix: {
        action: "add-agent-instructions",
        command: null,
        autoFixable: false,
        docs: `https://github.com/EvanGribar/Callsign/blob/v${VERSION}/docs/agents.md`,
      },
    });
    expect(c.agents.fix.instructions).toContain("AGENTS.md");
    expect(c.agents.fix.instructions).toContain("## Error codes (Callsign)");
    expect(c.agents.fix.instructions).toContain("namespace BILLINGAPI");
    expect(c.agents.fix.instructions).toContain("npx --no -- callsign setup --ci none");
    expect(c.agents.fix.instructions).toContain("npx --no -- callsign context");
    expect(c.agents.fix.instructions).toContain("npx --no -- callsign check");
    expect(c.agents.fix.instructions).not.toContain("provisional previews");
    expect(c.agents.fix.instructions.length).toBeLessThan(500);

    // pnpm project with existing CLAUDE.md and configured namespace
    fx.cleanup();
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "app" }),
        "pnpm-lock.yaml": "",
        "CLAUDE.md": "# Notes\n",
        "src/a.ts": `export const x = 1;\n`,
      },
      { namespace: "PAY" },
    );
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.agents.fix.instructions).toContain("CLAUDE.md");
    expect(c.agents.fix.instructions).toContain("namespace PAY");
    expect(c.agents.fix.instructions).toContain("pnpm exec callsign setup --ci none");
    expect(c.agents.fix.instructions).toContain("pnpm exec callsign context");
    expect(c.agents.fix.instructions).toContain("pnpm exec callsign check");
    expect(c.agents.fix.instructions).not.toContain("npx --no --");
    expect(c.agents.fix.instructions).not.toContain("provisional previews");

    // Non-JS project with .callsign/cli/callsign.js and invalid config (loaded === null)
    fx.cleanup();
    fx = fixture(
      { ".callsign/cli/callsign.js": "// stub\n", "pyproject.toml": '[project]\nname = "orders-svc"\n' },
      { namespace: "lower" },
    );
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.config.status).toBe("fail");
    expect(c.agents.status).toBe("warn");
    expect(c.agents.fix.instructions).toContain("AGENTS.md");
    expect(c.agents.fix.instructions).toContain("namespace ORDERSSVC");
    expect(c.agents.fix.instructions).toContain("node .callsign/cli/callsign.js setup --ci none");
    expect(c.agents.fix.instructions).toContain("node .callsign/cli/callsign.js context");
    expect(c.agents.fix.instructions).toContain("node .callsign/cli/callsign.js check");
    expect(c.agents.fix.instructions).not.toContain("npx --no --");
  });

  it("warns, without failing, on a project that has not set Callsign up", async () => {
    fx = fixture({ "src/a.ts": `throw new Error("a");\n` }, null);
    const r = await fx.cli("doctor", "--json");
    const c = byId(r.json);
    expect(c.config).toMatchObject({ status: "warn", fix: { action: "create-config", autoFixable: false } });
    expect(c.cli.status).toBe("warn");
    expect(c.runtime.status).toBe("warn");
    expect(c.ci).toMatchObject({
      status: "warn",
      message: "No CI configuration found",
      fix: { action: "add-ci-check" },
    });
    expect(c.agents).toMatchObject({ status: "warn", fix: { action: "add-agent-instructions" } });
    // The missing identifier still fails.
    expect(c.check).toMatchObject({ status: "fail", fix: { action: "generate", autoFixable: true } });
    expect(r.code).toBe(1);
  });

  it("fails on an invalid config and skips the checks that need it", async () => {
    fx = fixture({}, { namespace: "lower" });
    const r = await fx.cli("doctor", "--json");
    expect(r.code).toBe(1);
    const c = byId(r.json);
    expect(c.config).toMatchObject({ status: "fail", fix: { action: "fix-config" } });
    expect(c.config.details.join("\n")).toContain("namespace");
    expect(c.check.status).toBe("skip");
    expect(c.ambiguous.status).toBe("skip");
  });

  it("--fix runs generate when that alone fixes check, and reports it", async () => {
    fx = installed({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    const before = await fx.cli("doctor", "--json");
    expect(byId(before.json).check.fix).toMatchObject({
      action: "generate",
      command: "npx --no -- callsign generate --json",
      autoFixable: true,
    });

    const r = await fx.cli("doctor", "--fix", "--json");
    expect(r.code).toBe(0);
    expect(r.json.fixed).toEqual([expect.objectContaining({ id: "check", action: "generate" })]);
    expect(byId(r.json).check.status).toBe("pass");
    expect(fx.read("src/a.ts")).toMatch(/identify\(new Error\("a"\), "APP-[0-9A-F]{8}"\)/);
  });

  it("--fix leaves problems that need a person alone", async () => {
    fx = installed({
      "src/a.ts": `${RUNTIME}export function a() {\n  throw identify(new Error("a"), "APP-11111111");\n}\nexport function b() {\n  throw identify(new Error("b"), "APP-11111111");\n}\n`,
    });
    const source = fx.read("src/a.ts");
    const r = await fx.cli("doctor", "--fix", "--json");
    expect(r.code).toBe(1);
    expect(r.json.fixed).toEqual([]);
    expect(byId(r.json).check).toMatchObject({
      status: "fail",
      fix: { action: "fix-check-issues", autoFixable: false },
    });
    expect(byId(r.json).check.details).toContain("2 duplicate-identifier");
    expect(fx.read("src/a.ts")).toBe(source);
  });

  it("fails when code uses identify() but the runtime is not a dependency", async () => {
    fx = fixture({ "src/a.ts": `${RUNTIME}throw identify(new Error("a"), "APP-11111111");\n` });
    fx.write("package.json", JSON.stringify({ devDependencies: { "@callsign/cli": "x" } }));
    const r = await fx.cli("doctor", "--json");
    expect(byId(r.json).runtime).toMatchObject({ status: "fail", fix: { action: "install-runtime" } });
    expect(r.code).toBe(1);
  });

  it("warns about a dev-dependency runtime and mismatched versions", async () => {
    fx = installed({}, { dependencies: {}, devDependencies: { "@callsign/cli": "x", "@callsign/runtime": "x" } });
    expect(byId((await fx.cli("doctor", "--json")).json).runtime.message).toContain("dev dependency");

    fx.cleanup();
    fx = installed({}, {}, { cli: VERSION, runtime: "0.0.1" });
    expect(byId((await fx.cli("doctor", "--json")).json).runtime).toMatchObject({
      status: "warn",
      fix: { action: "match-versions" },
    });
  });

  it("reports ambiguous locations by enforcement level", async () => {
    const files = { "src/a.ts": `import { make } from "some-lib";\nexport function a() {\n  throw make();\n}\n` };
    fx = installed(files);
    await fx.cli("generate");
    let c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.ambiguous).toMatchObject({ status: "warn", fix: { action: "choose-enforcement" } });

    fx.write(
      "callsign.config.json",
      JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" }),
    );
    await fx.cli("baseline");
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.ambiguous.status).toBe("pass");
    expect(c.check.status).toBe("pass");

    // A fixed location leaves a stale baseline entry, which --fix prunes.
    fx.write("src/a.ts", `export function a() {\n  return 1;\n}\n`);
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.check.fix).toMatchObject({ action: "prune-baseline", autoFixable: true });
    const r = await fx.cli("doctor", "--fix", "--json");
    expect(r.json.fixed).toEqual([expect.objectContaining({ action: "prune-baseline" })]);
    expect(byId(r.json).check.status).toBe("pass");
  });

  it("checks that monitoring SDKs send the code", async () => {
    fx = installed(
      { "src/a.ts": `export const x = 1;\n` },
      { dependencies: { "@callsign/runtime": "x", "@sentry/node": "x", pino: "x" } },
    );
    let c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.monitoring).toMatchObject({
      status: "warn",
      message: "Sentry, Pino are not sending callsign.code",
      fix: { action: "add-monitoring-helper" },
    });

    fx.write(
      "src/monitoring.ts",
      `import { sentryIntegration, pinoLogFormatter } from "@callsign/runtime/observability";\nexport const i = [sentryIntegration(), pinoLogFormatter()];\n`,
    );
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.monitoring).toMatchObject({ status: "pass", message: "Monitoring sends callsign.code (Sentry, Pino)" });
  });

  it("suggests the adapter for each web framework the project depends on", async () => {
    fx = installed(
      { "src/a.ts": `export const x = 1;\n` },
      { dependencies: { "@callsign/runtime": "x", express: "x", fastify: "x" } },
    );
    let c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.framework).toMatchObject({
      status: "warn",
      message: "Express, Fastify error responses do not carry the code",
      fix: { action: "add-framework-adapter", autoFixable: false, command: null },
    });
    expect(c.framework.fix.instructions).toContain("@callsign/runtime/express and add app.use(callsignErrorHandler())");

    fx.write(
      "src/server.ts",
      `import { callsignErrorHandler } from "@callsign/runtime/express";\nexport const h = callsignErrorHandler();\n`,
    );
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.framework).toMatchObject({ status: "warn", message: "Fastify error responses do not carry the code" });
    expect(c.framework.details).toEqual([
      "Express: @callsign/runtime/express in use",
      "Fastify: @callsign/runtime/fastify not found",
    ]);

    fx.write(
      "src/fastify.ts",
      `import { callsignErrorHandler } from "@callsign/runtime/fastify";\nexport const h = callsignErrorHandler();\n`,
    );
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.framework).toMatchObject({ status: "pass", message: "Error responses carry the code (Express, Fastify)" });
  });

  it("prints a readable report", async () => {
    fx = installed({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    const r = await fx.cli("doctor");
    expect(r.out).toContain("Callsign doctor");
    expect(r.out).toContain("✓ Configuration valid");
    expect(r.out).toContain("✗ callsign check fails with");
    expect(r.out).toContain("Run `npx --no -- callsign doctor --fix`");
    expect(r.out).toMatch(/\d+ checks passed · \d+ warnings · 1 failed/);
  });

  it("emits pnpm and .callsign/cli runner commands across doctor fix hints and command fields", async () => {
    fx = fixture(
      {
        "package.json": JSON.stringify({ name: "app" }),
        "pnpm-lock.yaml": "",
        "src/a.ts": `export function a(x: any) {\n  throw new Error("a");\n}\nexport function b(x: any) {\n  throw x.make();\n}\n`,
      },
      null,
    );
    const pnpmJson = await fx.cli("doctor", "--json");
    const pc = byId(pnpmJson.json);
    expect(pc.config.fix.command).toBe("pnpm exec callsign init --namespace <NAMESPACE> --json");
    expect(pc.check.fix.command).toBe("pnpm exec callsign generate --json");
    expect(pc.check.fix.instructions).toContain("pnpm exec callsign generate");
    expect(pc.ambiguous.details.join("\n")).toContain("pnpm exec callsign scan");
    expect(pc.ambiguous.fix.instructions).toContain("pnpm exec callsign baseline");

    const pnpmText = await fx.cli("doctor");
    expect(pnpmText.out).toContain("Run `pnpm exec callsign doctor --fix`");

    fx.cleanup();
    fx = fixture(
      {
        ".callsign/cli/callsign.js": "// stub\n",
        "src/a.py": `def f():\n    raise ValueError("a")\n`,
      },
      null,
    );
    const localNoCfg = byId((await fx.cli("doctor", "--json")).json);
    expect(localNoCfg.config.fix.command).toBe("node .callsign/cli/callsign.js init --namespace <NAMESPACE> --json");

    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP", include: ["src/**/*.py"] }));
    const localJson = await fx.cli("doctor", "--json");
    const lc = byId(localJson.json);
    expect(lc.check.fix.command).toBe("node .callsign/cli/callsign.js generate --json");
    const localText = await fx.cli("doctor");
    expect(localText.out).toContain("Run `node .callsign/cli/callsign.js doctor --fix`");
  });
});

describe("doctor: exposure", () => {
  it("is skipped without failure annotations and speaks of references, not visibility", async () => {
    const fx = fixture({
      "src/a.ts": `export function a() {\n  try { run(); } catch {\n    // callsign:failure[user-facing] Save failed\n    return "x";\n  }\n}\n`,
    });
    try {
      await fx.cli("generate");
      const r = await fx.cli("doctor", "--json");
      const c = r.json.checks.find((x: any) => x.id === "exposure");
      expect(c.status).toBe("warn");
      expect(c.message).toContain("code references");
      expect(JSON.stringify(c)).toContain("visibility is unverified");
      expect(JSON.stringify(c)).not.toMatch(/user sees|is visible to/i);
    } finally {
      fx.cleanup();
    }
  });

  it("does not say the analysis is complete when a file with annotations cannot be parsed", async () => {
    const fx = fixture({
      "src/a.ts": `export function a() {\n  try { run(); } catch {\n    // callsign:failure[user-facing] Save failed\n    return "x";\n  }\n}\n`,
      "src/broken.ts": `// callsign:failure Broken\nexport function b( {\n`,
    });
    try {
      const r = await fx.cli("doctor", "--json");
      const c = r.json.checks.find((x: any) => x.id === "exposure");
      expect(c.status).toBe("warn");
      expect(c.message).toContain("incomplete");
      expect(JSON.stringify(c)).toContain("src/broken.ts");
      expect(c.message).not.toMatch(/consistent/);
    } finally {
      fx.cleanup();
    }
  });

  it("notes a misspelled intent without failing", async () => {
    const fx = fixture({
      "src/a.ts": `export function a() {\n  try { run(); } catch {\n    // callsign:failure[internl] Save failed\n    return "x";\n  }\n}\n`,
    });
    try {
      await fx.cli("generate");
      const rep = await fx.cli("exposure", "--json");
      expect(rep.code).toBe(0);
      expect(rep.json.diagnostics[0]).toMatchObject({ type: "invalid-intent" });
      const r = await fx.cli("doctor", "--json");
      const c = r.json.checks.find((x: any) => x.id === "exposure");
      expect(c.status).toBe("warn");
      expect(JSON.stringify(c)).toContain("[internl]");
    } finally {
      fx.cleanup();
    }
  });
});
