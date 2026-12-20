import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixHint } from "../src/hints.js";
import { VERSION } from "../src/cli.js";
import { fixture, type Fixture } from "./helpers.js";

const REGISTRY = ".callsign/errors.json";
const BASELINE = ".callsign/baseline.json";

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

function git(f: Fixture, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: f.root,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function withInstalledDeps(f: Fixture): void {
  f.write(
    "package.json",
    JSON.stringify({
      name: "demo",
      dependencies: { "@callsign/runtime": VERSION },
      devDependencies: { "@callsign/cli": VERSION },
    }),
  );
  f.write("node_modules/@callsign/cli/package.json", JSON.stringify({ version: VERSION }));
  f.write("node_modules/@callsign/runtime/package.json", JSON.stringify({ version: VERSION }));
}

describe("runner-aware CLI remediation commands", () => {
  const runners: { label: string; setup: (f: Fixture) => void; runner: string }[] = [
    {
      label: "pnpm",
      setup: (f) => {
        withInstalledDeps(f);
        f.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
      },
      runner: "pnpm exec callsign",
    },
    {
      label: "yarn",
      setup: (f) => {
        withInstalledDeps(f);
        f.write("yarn.lock", "");
      },
      runner: "yarn callsign",
    },
    {
      label: "bun",
      setup: (f) => {
        withInstalledDeps(f);
        f.write("bun.lock", "");
      },
      runner: "bun run callsign",
    },
    {
      label: "npm",
      setup: (f) => {
        withInstalledDeps(f);
        f.write("package-lock.json", "{}");
      },
      runner: "npx --no -- callsign",
    },
    {
      label: ".callsign/cli",
      setup: (f) => {
        f.write(".callsign/cli/callsign.js", "// stub\n");
      },
      runner: "node .callsign/cli/callsign.js",
    },
  ];

  for (const { label, setup, runner } of runners) {
    it(`formats check, doctor, setup, recover, and generate commands with ${label} runner (${runner})`, async () => {
      fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("boom");\n}\n` });
      setup(fx);

      // check (both JSON and text)
      const checkJson = await fx.cli("check", "--json");
      expect(checkJson.code).toBe(1);
      expect(checkJson.json.issues[0].fix.command).toBe(`${runner} generate --json`);
      expect(checkJson.json.issues[0].fix.instructions).toContain(`\`${runner} generate\``);

      const checkText = await fx.cli("check");
      expect(checkText.out).toContain(`Run \`${runner} check --fix\``);
      expect(checkText.out).toContain(`Or run: \`${runner} generate\``);

      // doctor (both JSON and text)
      const doctorJson = await fx.cli("doctor", "--json");
      const doctorCheck = doctorJson.json.checks.find((c: any) => c.id === "check");
      expect(doctorCheck.fix.command).toBe(`${runner} generate --json`);
      expect(doctorCheck.fix.instructions).toContain(`\`${runner} generate\``);
      expect(doctorCheck.fix.instructions).toContain(`\`${runner} doctor --fix\``);

      const doctorText = await fx.cli("doctor");
      expect(doctorText.out).toContain(`Run \`${runner} doctor --fix\``);

      // generate (parse error guidance)
      fx.write("src/broken.ts", "export function (");
      const genText = await fx.cli("generate");
      expect(genText.code).toBe(1);
      expect(genText.out).toContain(`\`${runner} generate\``);
      fx.remove("src/broken.ts");

      // recover (next steps without --json)
      await fx.cli("generate");
      fx.remove(REGISTRY);
      const recJson = await fx.cli("recover", "--json");
      expect(recJson.code).toBe(0);
      expect(recJson.json.nextSteps.join("\n")).toContain(`Run \`${runner} check\``);
      expect(recJson.json.nextSteps.join("\n")).not.toContain("--json");

      // setup (with --no-agents so agents check appears in nextSteps)
      const setupText = await fx.cli("setup", "--ci", "none", "--no-agents");
      expect(setupText.code).toBe(0);
      expect(setupText.out).toContain(runner);
      expect(setupText.out).not.toMatch(/^\s+\d+\.\s+.*:\s*$/m);
    });
  }
});

describe("multi-step auto-fix in check and doctor --fix", () => {
  it("handles missing-identifier + baseline-stale together in a pnpm project", async () => {
    fx = fixture(
      { "src/a.ts": `export function a(x: any) {\n  throw x.err();\n}\n` },
      { namespace: "APP", include: ["src/**/*.ts"], enforcement: "baseline" },
    );
    withInstalledDeps(fx);
    fx.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    await fx.cli("generate");
    await fx.cli("baseline");

    // Introduce both a missing identifier and a stale baseline entry.
    fx.write("src/a.ts", `export function a() {\n  throw new Error("fresh");\n}\n`);

    const checkJson = await fx.cli("check", "--json");
    expect(checkJson.code).toBe(1);
    expect(checkJson.json.autoFixable).toBe(true);
    expect(checkJson.json.autoFixActions).toEqual(["generate", "prune-baseline"]);

    const checkText = await fx.cli("check");
    expect(checkText.code).toBe(1);
    expect(checkText.out).toContain("Run `pnpm exec callsign check --fix` to fix all of these.");
    expect(checkText.out).toContain("Or run: `pnpm exec callsign generate && pnpm exec callsign baseline --prune`");

    const docBefore = await fx.cli("doctor", "--json");
    const docCheck = docBefore.json.checks.find((c: any) => c.id === "check");
    expect(docCheck.fix).toMatchObject({
      action: "fix-check-issues",
      actions: ["generate", "prune-baseline"],
      command: "pnpm exec callsign check --fix --json",
      autoFixable: true,
    });

    const docFixed = await fx.cli("doctor", "--fix", "--json");
    expect(docFixed.code).toBe(0);
    expect(docFixed.json.fixed).toEqual([
      expect.objectContaining({ id: "check", action: "generate", command: "pnpm exec callsign generate --json" }),
      expect.objectContaining({
        id: "check",
        action: "prune-baseline",
        command: "pnpm exec callsign baseline --prune --json",
      }),
    ]);
    expect(docFixed.json.checks.find((c: any) => c.id === "check").status).toBe("pass");
    expect(JSON.parse(fx.read(BASELINE)).entries).toEqual([]);

    const followUp = await fx.cli("check", "--json");
    expect(followUp.code).toBe(0);
    expect(followUp.json.ok).toBe(true);
  });

  it("never auto-runs destructive or manual actions in doctor --fix", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";\nexport function a() {\n  throw identify(new Error("a"), "APP-11111111");\n}\nexport function b() {\n  throw identify(new Error("b"), "APP-11111111");\n}\n`,
    });
    withInstalledDeps(fx);
    const original = fx.read("src/a.ts");

    const r = await fx.cli("doctor", "--fix", "--json");
    expect(r.code).toBe(1);
    expect(r.json.fixed).toEqual([]);
    expect(fx.read("src/a.ts")).toBe(original);
  });
});

describe("check --base revision interpolation in fix hints", () => {
  it("interpolates main into both fix.command and fix.instructions instead of <base>", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("alpha");\n}\n` });
    withInstalledDeps(fx);
    fx.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    await fx.cli("generate");
    git(fx, "init", "-q", "-b", "main");
    git(fx, "add", ".");
    git(fx, "commit", "-qm", "initial");

    // Remove the code from the registry on a branch while main still has it.
    const reg = JSON.parse(fx.read(REGISTRY));
    const code = Object.keys(reg.errors)[0]!;
    delete reg.errors[code];
    fx.write(REGISTRY, JSON.stringify(reg, null, 2) + "\n");

    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.code).toBe(1);
    const removed = r.json.issues.find((i: any) => i.type === "registry-code-removed");
    expect(removed).toBeDefined();
    expect(removed.fix.command).toBe("pnpm exec callsign recover --from main --json");
    expect(removed.fix.instructions).toContain("`pnpm exec callsign recover --from main`");
    expect(removed.fix.instructions).not.toContain("<base>");
  });

  it("keeps <base> only when no valid revision is available", () => {
    const hint = fixHint(
      { type: "registry-code-removed", message: "removed" },
      { registryFile: REGISTRY, baselineFile: BASELINE, base: "--bad-ref", runner: "pnpm exec callsign" },
    );
    expect(hint.command).toBeNull();
    expect(hint.instructions).toContain("`pnpm exec callsign recover --from <base>`");
  });
});

describe("recover failure handling", () => {
  it("exits non-zero and leaves an existing corrupt registry untouched when --from fails", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("alpha");\n}\n` });
    await fx.cli("generate");
    git(fx, "init", "-q", "-b", "main");
    git(fx, "add", ".");
    git(fx, "commit", "-qm", "initial");

    fx.write(REGISTRY, "{ not valid json");
    const r = await fx.cli("recover", "--from", "nonexistent-ref", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.failures).toEqual([expect.objectContaining({ source: "nonexistent-ref" })]);
    expect(r.json.registry.changed).toBe(false);
    expect(fx.read(REGISTRY)).toBe("{ not valid json");
    expect(existsSync(join(fx.root, ".callsign/errors.json.corrupt"))).toBe(false);
  });

  it("exits non-zero and leaves the registry untouched on --history outside git", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("alpha");\n}\n` });
    await fx.cli("generate");
    const original = fx.read(REGISTRY);

    const r = await fx.cli("recover", "--history", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.failures).toEqual([expect.objectContaining({ source: "git history" })]);
    expect(r.json.registry.changed).toBe(false);
    expect(fx.read(REGISTRY)).toBe(original);
  });
});

describe("diagnostic polish across setup, manifest, inspect, generate, recover, and init", () => {
  it("prints fix instructions for each issue in manifest when registry is inconsistent", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("unregistered");\n}\n` });
    withInstalledDeps(fx);
    fx.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    const r = await fx.cli("manifest", "--release", "1.0.0");
    expect(r.code).toBe(1);
    expect(r.err).toContain("pnpm exec callsign check");
    expect(r.err).toContain("Fix: Run `pnpm exec callsign generate`");
  });

  it("distinguishes a missing registry file from an unknown code in inspect", async () => {
    fx = fixture({ "src/a.ts": `export function a() {\n  throw new Error("a");\n}\n` });
    withInstalledDeps(fx);
    fx.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    const missing = await fx.cli("inspect", "APP-00000000", "--json");
    expect(missing.code).toBe(1);
    expect(missing.json.error.type).toBe("not-found");
    expect(missing.json.registryMissing).toBe(true);
    expect(missing.json.error.message).toContain("does not exist");
    expect(missing.json.error.message).toContain("pnpm exec callsign generate");

    await fx.cli("generate");
    const unknown = await fx.cli("inspect", "APP-00000000", "--json");
    expect(unknown.code).toBe(1);
    expect(unknown.json.error.type).toBe("not-found");
    expect(unknown.json.registryMissing).toBeUndefined();
    expect(unknown.json.error.message).toContain("is not in the registry");
  });

  it("prints syntax and exclude recovery guidance on parse errors in generate and recover", async () => {
    fx = fixture({ "src/broken.ts": "export function (" });
    withInstalledDeps(fx);
    fx.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    const gen = await fx.cli("generate");
    expect(gen.code).toBe(1);
    expect(gen.out).toContain("exclude");
    expect(gen.out).toContain("callsign.config.json");
    expect(gen.out).toContain("pnpm exec callsign generate");

    const rec = await fx.cli("recover");
    expect(rec.code).toBe(1);
    expect(rec.out).toContain("exclude");
    expect(rec.out).toContain("callsign.config.json");
    expect(rec.out).toContain("pnpm exec callsign recover");
  });

  it("suggests uppercase namespace when init receives a lowercase namespace", async () => {
    fx = fixture({}, null);
    const r = await fx.cli("init", "--namespace", "app", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.details.join("\n")).toContain('Did you mean "APP"?');
  });
});
