import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codeOnly, importsModule } from "../src/wiring.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const byId = (json: any) => Object.fromEntries(json.checks.map((c: any) => [c.id, c]));
const pkgJson = (name: string, extra: object = {}) => JSON.stringify({ name, ...extra });

function withDeps(files: Record<string, string>, deps: Record<string, string>): Fixture {
  const f = fixture(files);
  f.write("package.json", JSON.stringify({ name: "app", dependencies: { "@callsign/runtime": "x", ...deps } }));
  return f;
}

describe("doctor: framework wiring is the adapter itself, not an import of the entry", () => {
  const generated = `import { identify } from "@callsign/runtime/next";\nexport function a() {\n  throw identify(new Error("a"), "APP-00000001");\n}\n`;

  it("does not count the identify import that generate adds as the Next.js adapter", async () => {
    fx = withDeps({ "src/a.ts": generated }, { next: "x" });
    let c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.framework).toMatchObject({ status: "warn", message: "Next.js error responses do not carry the code" });

    fx.write(
      "src/route.ts",
      `import { withCallsign } from "@callsign/runtime/next";\nexport const POST = withCallsign(async () => new Response("ok"));\n`,
    );
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.framework.status).toBe("pass");
  });

  it("accepts createOnRequestError as the other Next.js adapter", async () => {
    fx = withDeps(
      {
        "src/a.ts": generated,
        "instrumentation.ts": `import { createOnRequestError } from "@callsign/runtime/next";\nexport const onRequestError = createOnRequestError();\n`,
      },
      { next: "x" },
    );
    fx.write(
      "callsign.config.json",
      JSON.stringify({ namespace: "APP", include: ["src/**/*.ts", "instrumentation.ts"] }),
    );
    const c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.framework.status).toBe("pass");
  });

  it("is not fooled by an adapter named in a comment or a string", async () => {
    fx = withDeps(
      {
        "src/a.ts": generated,
        "src/notes.ts": [
          `import { identify } from "@callsign/runtime/next";`,
          `// TODO: wrap the handlers with withCallsign() from "@callsign/runtime/next"`,
          `/* createOnRequestError() goes in instrumentation.ts */`,
          `export const hint = "use withCallsign() and createOnRequestError()";`,
          "export const tpl = `withCallsign`;",
          `export const id = identify;`,
        ].join("\n"),
      },
      { next: "x" },
    );
    const c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.framework.status).toBe("warn");
  });

  it("does not count a comment as a monitoring helper either", async () => {
    fx = withDeps(
      {
        "src/m.ts": `import { errorAttributes } from "@callsign/runtime/observability";\n// sentryIntegration() should be added to Sentry.init\nexport const a = errorAttributes;\n`,
      },
      { "@sentry/node": "x", "posthog-node": "x" },
    );
    let c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.monitoring).toMatchObject({ status: "warn", message: "Sentry is not sending callsign.code" });

    fx.write(
      "src/m2.ts",
      `import { sentryIntegration } from "@callsign/runtime/observability";\nexport const i = sentryIntegration();\n`,
    );
    c = byId((await fx.cli("doctor", "--json")).json);
    expect(c.monitoring.status).toBe("pass");
  });
});

describe("doctor: an invalid configuration", () => {
  it("skips monitoring and framework instead of warning about a scan it did not run", async () => {
    fx = fixture({ "src/a.ts": `throw new Error("a");\n` }, { namespace: "lower" });
    fx.write("package.json", JSON.stringify({ name: "app", dependencies: { next: "x", "@sentry/node": "x" } }));
    const r = await fx.cli("doctor", "--json");
    const c = byId(r.json);
    expect(c.config.status).toBe("fail");
    expect(c.monitoring).toMatchObject({ status: "skip", message: "Skipped: the configuration is invalid" });
    expect(c.framework).toMatchObject({ status: "skip", message: "Skipped: the configuration is invalid" });
  });
});

describe("doctor: workspace namespace", () => {
  it("does not report a clash between a package's default namespace and the root's", async () => {
    fx = fixture({}, { namespace: "APP", include: ["packages/**/src/**/*.ts"] });
    fx.write("package.json", pkgJson("root", { private: true }));
    fx.write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
    fx.write("packages/a/package.json", pkgJson("a"));
    fx.write("packages/a/src/a.ts", `export const a = 1;\n`);
    const r = await fx.cli("--cwd", join(fx.root, "packages", "a"), "doctor", "--json");
    const c = byId(r.json);
    expect(c.config.status).toBe("warn"); // no config of its own
    expect(c.workspace.status).toBe("pass");
    expect(c.workspace.details).toContain("workspace root: APP");
  });

  it("still reports two configured projects that share a namespace", async () => {
    fx = fixture({}, null);
    fx.write("package.json", pkgJson("root", { private: true }));
    fx.write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
    for (const n of ["a", "b"]) {
      fx.write(`packages/${n}/package.json`, pkgJson(n));
      fx.write(`packages/${n}/callsign.config.json`, JSON.stringify({ namespace: "SAME", include: ["src/**/*.ts"] }));
    }
    const c = byId((await fx.cli("--cwd", join(fx.root, "packages", "a"), "doctor", "--json")).json);
    expect(c.workspace).toMatchObject({ status: "fail", message: expect.stringContaining("packages/b") });
  });
});

describe("doctor: CI in a monorepo", () => {
  /** A git repository with a pnpm workspace of two Callsign projects (packages/a, packages/b). */
  function repo(workflow: string | null, rootScripts: Record<string, string> = {}): Fixture {
    const f = fixture({}, null);
    f.write(".git/HEAD", "ref: refs/heads/main\n");
    f.write("package.json", pkgJson("root", { private: true, scripts: rootScripts }));
    f.write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
    for (const [n, ns] of [
      ["a", "AAA"],
      ["b", "BBB"],
    ] as const) {
      f.write(`packages/${n}/package.json`, pkgJson(n));
      f.write(`packages/${n}/callsign.config.json`, JSON.stringify({ namespace: ns, include: ["src/**/*.ts"] }));
      f.write(`packages/${n}/src/x.ts`, `export const x = 1;\n`);
    }
    if (workflow !== null) f.write(".github/workflows/ci.yml", workflow);
    return f;
  }
  const ciOf = async (f: Fixture, pkg: "a" | "b") =>
    byId((await f.cli("--cwd", join(f.root, "packages", pkg), "doctor", "--json")).json).ci.status;

  it("counts a check at the workspace root for every project in it", async () => {
    fx = repo("jobs:\n  t:\n    steps:\n      - run: npx --no -- callsign check\n");
    expect([await ciOf(fx, "a"), await ciOf(fx, "b")]).toEqual(["pass", "pass"]);
  });

  it("counts only the project a --cwd points at", async () => {
    fx = repo("jobs:\n  t:\n    steps:\n      - run: npx --no -- callsign --cwd packages/a check\n");
    expect([await ciOf(fx, "a"), await ciOf(fx, "b")]).toEqual(["pass", "warn"]);
  });

  it("counts only the project of a step's working-directory", async () => {
    fx = repo(
      "jobs:\n  t:\n    steps:\n      - name: check\n        working-directory: packages/b\n        run: npx --no -- callsign check\n",
    );
    expect([await ciOf(fx, "a"), await ciOf(fx, "b")]).toEqual(["warn", "pass"]);
  });

  it("counts only the project of a --filter", async () => {
    fx = repo("jobs:\n  t:\n    steps:\n      - run: pnpm --filter a exec callsign check\n");
    expect([await ciOf(fx, "a"), await ciOf(fx, "b")]).toEqual(["pass", "warn"]);
  });

  it("counts the GitHub Action only for its working-directory", async () => {
    fx = repo(
      "jobs:\n  t:\n    steps:\n      - uses: EvanGribar/Callsign@v0.5.0\n        with:\n          working-directory: packages/a\n",
    );
    expect([await ciOf(fx, "a"), await ciOf(fx, "b")]).toEqual(["pass", "warn"]);
  });

  it("follows a script of the workspace root's package.json", async () => {
    fx = repo("jobs:\n  t:\n    steps:\n      - run: pnpm run check:codes\n", { "check:codes": "callsign check" });
    expect([await ciOf(fx, "a"), await ciOf(fx, "b")]).toEqual(["pass", "pass"]);
    fx.write(
      "package.json",
      pkgJson("root", { private: true, scripts: { "check:codes": "callsign --cwd packages/b check" } }),
    );
    expect([await ciOf(fx, "a"), await ciOf(fx, "b")]).toEqual(["warn", "pass"]);
  });

  it("does not count a root script that is only run from another package's directory", async () => {
    fx = repo("jobs:\n  t:\n    steps:\n      - run: pnpm --filter a run check:codes\n", {
      "check:codes": "callsign check",
    });
    expect(await ciOf(fx, "b")).toBe("warn");
  });

  it("survives CI and instruction paths that are not regular files", async () => {
    fx = repo(null);
    // `.github/workflows` is a file, a workflow is a directory, AGENTS.md is a directory.
    fx.write(".github/workflows", "not a directory\n");
    let r = await fx.cli("--cwd", join(fx.root, "packages", "a"), "doctor", "--json");
    expect(r.json.checks.find((c: any) => c.id === "ci").status).toBe("warn");
    expect(r.json.error).toBeUndefined();

    fx.remove(".github/workflows");
    mkdirSync(join(fx.root, ".github", "workflows", "dir.yml"), { recursive: true });
    mkdirSync(join(fx.root, "AGENTS.md"), { recursive: true });
    mkdirSync(join(fx.root, "packages", "a", "CLAUDE.md"), { recursive: true });
    r = await fx.cli("--cwd", join(fx.root, "packages", "a"), "doctor", "--json");
    expect(r.code).not.toBe(2);
    const c = byId(r.json);
    expect(c.ci.status).toBe("warn");
    expect(c.agents.status).toBe("warn");
  });
});

describe("wiring: codeOnly", () => {
  it("preserves module specifiers for from, require(, import(, and bare import", () => {
    const src = [
      `import { sentryIntegration } from "@callsign/runtime/observability";`,
      `import { callsignErrorHandler } from '@callsign/runtime/express';`,
      `const obs = require("@callsign/runtime/observability");`,
      `const dyn = import('@callsign/runtime/next');`,
      `import "@callsign/runtime/hono";`,
      `const msg = "not a specifier: @callsign/runtime/fastify";`,
    ].join("\n");
    const stripped = codeOnly(src);
    expect(importsModule(stripped, "@callsign/runtime/observability")).toBe(true);
    expect(importsModule(stripped, "@callsign/runtime/express")).toBe(true);
    expect(importsModule(stripped, "@callsign/runtime/next")).toBe(true);
    expect(importsModule(stripped, "@callsign/runtime/hono")).toBe(true);
    expect(stripped).not.toContain("@callsign/runtime/fastify");
  });

  it("preserves specifiers across comments and newlines between keywords, parens, and quotes", () => {
    const src = [
      `import { a } from /* block */ "@callsign/runtime/observability";`,
      `import { b } from // line comment\n  "@callsign/runtime/express";`,
      `const c = require /* c1 */ ( /* c2 */ "@callsign/runtime/next" );`,
      `const d = import\n  (\n    // comment\n    '@callsign/runtime/hono'\n  );`,
      `import\n  /* side-effect */\n  "@callsign/runtime/fastify";`,
    ].join("\n");
    const stripped = codeOnly(src);
    expect(importsModule(stripped, "@callsign/runtime/observability")).toBe(true);
    expect(importsModule(stripped, "@callsign/runtime/express")).toBe(true);
    expect(importsModule(stripped, "@callsign/runtime/next")).toBe(true);
    expect(importsModule(stripped, "@callsign/runtime/hono")).toBe(true);
    expect(importsModule(stripped, "@callsign/runtime/fastify")).toBe(true);
  });

  it("handles escaped quotes and always blanks template literals", () => {
    const src = [
      `const s = "escaped \\"quote\\" sentryIntegration()";`,
      `const s2 = 'escaped \\'quote\\' callsignErrorHandler()';`,
      `const t1 = from \`@callsign/runtime/observability\`;`,
      `const t2 = require(\`@callsign/runtime/express\`);`,
      `const t3 = import \`@callsign/runtime/next\`;`,
      `const t4 = \`multi\nline\nsentryIntegration()\`;`,
      `const ok = from "esc\\"mod";`,
    ].join("\n");
    const stripped = codeOnly(src);
    expect(stripped).not.toContain("sentryIntegration");
    expect(stripped).not.toContain("callsignErrorHandler");
    expect(stripped).not.toContain("@callsign/runtime/observability");
    expect(stripped).not.toContain("@callsign/runtime/express");
    expect(stripped).not.toContain("@callsign/runtime/next");
    expect(stripped).toContain(`from "esc\\"mod"`);
    // Line count is preserved across multiline template literals.
    expect(stripped.split("\n").length).toBe(src.split("\n").length);
  });

  it("matches JS word boundaries and blanks non-specifier consecutive or split forms", () => {
    expect(codeOnly(`$from "kept"`)).toBe(`$from "kept"`);
    expect(codeOnly(`$require("kept")`)).toBe(`$require("kept")`);
    expect(codeOnly(`foo_from "blanked"`)).toBe(`foo_from "       "`);
    expect(codeOnly(`my_require("blanked")`)).toBe(`my_require("       ")`);
    expect(codeOnly(`my_import("blanked")`)).toBe(`my_import("       ")`);
    expect(codeOnly(`import "first" "second"`)).toBe(`import "first" "      "`);
    expect(codeOnly(`fr/* */om "blanked"`)).toBe(`fr     om "       "`);
  });
});
