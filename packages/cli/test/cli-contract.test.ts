import { execFileSync } from "node:child_process";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/cli.js";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const REGISTRY = ".callsign/errors.json";
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: fx.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
const commit = (msg: string) => {
  git("add", ".");
  git("commit", "-qm", msg);
};
const throwing = (code: string, message: string, fn: string) =>
  `import { identify } from "@callsign/runtime";\nexport function ${fn}() {\n  throw identify(new Error("${message}"), "${code}");\n}\n`;
const errors = () =>
  JSON.parse(fx.read(REGISTRY)).errors as Record<string, { status: string; file: string; message: string | null }>;

describe("context --event", () => {
  it("reports a missing or oversized event file as event-invalid (exit 2), not internal", async () => {
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    await fx.cli("generate");
    const missing = await fx.cli("context", "--event", "missing.json", "--json");
    expect(missing.code).toBe(2);
    expect(missing.json.cliVersion).toBe(VERSION);
    expect(missing.json.error.type).toBe("event-invalid");
    expect(missing.json.error.message).toContain("does not exist");

    fx.write("dir.json/x", "");
    const dir = await fx.cli("context", "--event", "dir.json", "--json");
    expect(dir.code).toBe(2);
    expect(dir.json.error.type).toBe("event-invalid");

    // Refused from the file size, before the file is read.
    writeFileSync(join(fx.root, "big.json"), Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
    const big = await fx.cli("context", "--event", "big.json", "--json");
    expect(big.code).toBe(2);
    expect(big.json.error.type).toBe("event-invalid");
    expect(big.json.error.message).toContain("8 MB");
  });

  it("rejects an empty identifier argument instead of blaming the event", async () => {
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    await fx.cli("generate");
    writeFileSync(join(fx.root, "plain.json"), JSON.stringify({ tags: { env: "x" } }));
    const r = await fx.cli("context", "", "--event", "plain.json", "--json");
    expect(r.code).toBe(1);
    expect(r.json.error.type).toBe("invalid-identifier");
    // Without an argument, an event with no code is still `no-code`.
    expect((await fx.cli("context", "--event", "plain.json", "--json")).json.error.type).toBe("no-code");
  });
});

describe("usage errors with --json", () => {
  it("emit the exit-2 JSON envelope on stdout, with nothing on stderr", async () => {
    fx = fixture({});
    const missingOption = await fx.cli("manifest", "--json");
    expect(missingOption.code).toBe(2);
    expect(missingOption.err).toBe("");
    expect(missingOption.json).toMatchObject({
      schemaVersion: 1,
      cliVersion: VERSION,
      command: "manifest",
      ok: false,
      error: { type: "usage" },
    });
    expect(missingOption.json.error.message).toContain("--release");

    const unknown = await fx.cli("check", "--bad", "--json");
    expect(unknown.code).toBe(2);
    expect(unknown.json).toMatchObject({ cliVersion: VERSION, command: "check", ok: false, error: { type: "usage" } });
    expect(unknown.json.error.message).toContain("--bad");

    const missingArg = await fx.cli("inspect", "--json");
    expect(missingArg.code).toBe(2);
    expect(missingArg.json.cliVersion).toBe(VERSION);
    expect(missingArg.json.command).toBe("inspect");
  });

  it("keep plain text on stderr without --json, and --help still exits 0", async () => {
    fx = fixture({});
    const r = await fx.cli("manifest");
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("--release");
    const help = await fx.cli("check", "--help");
    expect(help.code).toBe(0);
  });
});

/** main: alpha and beta registered; beta is then retired. */
async function retiredBeta() {
  fx = fixture({
    "src/a.ts": throwing("APP-0000000A", "alpha", "alpha"),
    "src/b.ts": throwing("APP-0000000B", "beta", "beta"),
  });
  await fx.cli("generate");
  git("init", "-q", "-b", "main");
  commit("v1");
  fx.remove("src/b.ts");
  await fx.cli("generate");
  commit("retire beta");
}

describe("recover edge cases", () => {
  it("keeps a copy of a readable registry that belongs to another namespace before replacing it", async () => {
    await retiredBeta();
    const foreign = JSON.stringify({
      schemaVersion: 1,
      namespace: "XYZ",
      errors: { "XYZ-00000001": { status: "active", file: "x.ts", symbol: null, kind: null, message: null } },
    });
    fx.write(REGISTRY, foreign);
    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(0);
    expect(r.json.corruptCopy).toBe(".callsign/errors.json.corrupt");
    expect(fx.read(".callsign/errors.json.corrupt")).toBe(foreign);
    expect(r.json.skipped).toEqual([expect.objectContaining({ reason: expect.stringContaining("namespace is XYZ") })]);
    expect(Object.keys(errors())).toEqual(["APP-0000000A", "APP-0000000B"]);

    // A dry run writes no copy.
    fx.write(REGISTRY, foreign);
    fx.remove(".callsign/errors.json.corrupt");
    const dry = await fx.cli("recover", "--dry-run", "--json");
    expect(dry.json.corruptCopy).toBe(".callsign/errors.json.corrupt");
    expect(existsSync(join(fx.root, ".callsign/errors.json.corrupt"))).toBe(false);
  });

  it("reports a restored record that differs from the one on disk", async () => {
    await retiredBeta();
    const reg = JSON.parse(fx.read(REGISTRY));
    reg.errors["APP-0000000B"].message = "tampered";
    fx.write(REGISTRY, JSON.stringify(reg));
    const r = await fx.cli("recover", "--from", "main", "--json");
    expect(r.code).toBe(0);
    expect(r.json.registry.changed).toBe(true);
    expect(errors()["APP-0000000B"]!.message).toBe("beta");
    expect(r.json.recovered).toEqual([expect.objectContaining({ code: "APP-0000000B", status: "retired" })]);
    expect(r.json.registry.changes).toEqual([{ code: "APP-0000000B", change: "updated", fields: ["message"] }]);

    // Nothing left to recover the second time.
    const again = await fx.cli("recover", "--from", "main", "--json");
    expect(again.json.registry.changed).toBe(false);
    expect(again.json.recovered).toEqual([]);
    expect(again.json.registry.changes).toEqual([]);
  });

  it("reads release manifests newest version first, not in name order", async () => {
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    await fx.cli("generate");
    fx.remove("src/a.ts");
    const manifest = (release: string, message: string) =>
      JSON.stringify({
        schemaVersion: 1,
        namespace: "APP",
        release,
        commit: null,
        errors: { "APP-0000000A": { file: "src/a.ts", line: 1, symbol: "alpha", kind: "throw", message } },
      });
    fx.write("callsign-manifest-1.2.0.json", manifest("1.2.0", "from 1.2.0"));
    fx.write("callsign-manifest-1.10.0.json", manifest("1.10.0", "from 1.10.0"));
    fx.write(".callsign/manifests/1.9.0.json", manifest("1.9.0", "from 1.9.0"));
    // The newest release is the oldest file on disk: the version decides, not the modification time.
    const old = new Date(2020, 0, 1);
    utimesSync(join(fx.root, "callsign-manifest-1.10.0.json"), old, old);
    fx.remove(REGISTRY);
    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(0);
    expect(r.json.sources.map((s: any) => s.ref)).toEqual([
      "callsign-manifest-1.10.0.json",
      ".callsign/manifests/1.9.0.json",
      "callsign-manifest-1.2.0.json",
    ]);
    expect(r.json.recovered[0].from).toBe("callsign-manifest-1.10.0.json");
  });
});

describe("non-canonical registry paths", () => {
  it("find the registry in git and in the changed files however the path is spelled", async () => {
    // A backslash separates path segments only on Windows; elsewhere it is part of the file name.
    const spellings = [".callsign//errors.json", "././.callsign/errors.json", ".callsign/./errors.json"];
    if (process.platform === "win32") spellings.push(".callsign\\errors.json");
    for (const spelled of spellings) {
      fx = fixture(
        { "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") },
        { namespace: "APP", registry: spelled, include: ["src/**/*.ts"] },
      );
      await fx.cli("generate");
      git("init", "-q", "-b", "main");
      commit("base");

      // check --changed: an edited registry is a changed file even when its configured path is not canonical.
      const reg = JSON.parse(fx.read(REGISTRY));
      reg.errors["APP-0000000A"].message = "edited";
      fx.write(REGISTRY, JSON.stringify(reg));
      const changed = await fx.cli("check", "--changed", "--json");
      expect(changed.json.scope.changedFiles, spelled).toContain(".callsign/errors.json");
      expect(
        changed.json.issues.map((i: any) => i.type),
        spelled,
      ).toContain("registry-out-of-date");

      // recover reads the committed registry back with the same path.
      const r = await fx.cli("recover", "--from", "main", "--json");
      expect(r.json.skipped, spelled).toEqual([]);
      expect(
        r.json.sources.map((s: any) => s.kind),
        spelled,
      ).toContain("from");
      expect(errors()["APP-0000000A"]!.message, spelled).toBe("alpha");

      // diff and check --base read the base revision's registry.
      const d = await fx.cli("diff", "main", "current", "--json");
      expect(d.code, spelled).toBe(0);
      const b = await fx.cli("check", "--base", "main", "--json");
      expect(b.json.ok, spelled).toBe(true);
      fx.cleanup();
    }
  });
});

describe("callsign list filters and --verbose", () => {
  it("filters by --search, --symbol, --kind, and --limit and formats --verbose without changing default text output", async () => {
    fx = fixture({
      "src/pay.ts": [
        `class PaymentDeclined extends Error {}`,
        `class InventoryEmpty extends Error {}`,
        `export function chargeCard() {`,
        `  throw new PaymentDeclined("Card declined by issuer");`,
        `}`,
        `export function reserveStock() {`,
        `  throw new InventoryEmpty("Out of stock");`,
        `}`,
      ].join("\n"),
      "src/auth.ts": `export function verifyToken() {\n  throw new TypeError("Token expired");\n}\n`,
    });
    await fx.cli("generate");

    const all = await fx.cli("list", "--json");
    expect(all.code).toBe(0);
    expect(all.json).toMatchObject({ schemaVersion: 1, cliVersion: VERSION, command: "list", ok: true, count: 3 });

    // --search across message, kind, symbol, file, code (case-insensitive)
    const byMsg = await fx.cli("list", "--search", "DECLINED", "--json");
    expect(byMsg.code).toBe(0);
    expect(byMsg.json.count).toBe(1);
    expect(byMsg.json.errors[0].symbol).toBe("chargeCard");

    const byCode = await fx.cli("list", "--search", all.json.errors[0].code.toLowerCase(), "--json");
    expect(byCode.json.count).toBe(1);

    // --symbol substring match (case-insensitive)
    const bySymbol = await fx.cli("list", "--symbol", "STOCK", "--json");
    expect(bySymbol.code).toBe(0);
    expect(bySymbol.json.count).toBe(1);
    expect(bySymbol.json.errors[0].symbol).toBe("reserveStock");

    // --kind exact case-insensitive match
    const byKind = await fx.cli("list", "--kind", "paymentdeclined", "--json");
    expect(byKind.code).toBe(0);
    expect(byKind.json.count).toBe(1);
    expect(byKind.json.errors[0].kind).toBe("PaymentDeclined");

    const partialKind = await fx.cli("list", "--kind", "Payment", "--json");
    expect(partialKind.code).toBe(0);
    expect(partialKind.json.count).toBe(0);

    // --limit positive integer cap
    const limited = await fx.cli("list", "--limit", "2", "--json");
    expect(limited.code).toBe(0);
    expect(limited.json.count).toBe(2);
    expect(limited.json.errors).toHaveLength(2);

    // Invalid --limit exits 2
    for (const bad of ["0", "-1", "1.5", "abc"]) {
      const r = await fx.cli("list", "--limit", bad, "--json");
      expect(r.code, bad).toBe(2);
      expect(r.json.error.type, bad).toBe("config-invalid");
    }

    // Default text output omits kind and message; --verbose appends them
    const plain = await fx.cli("list", "--kind", "PaymentDeclined");
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("src/pay.ts (chargeCard)");
    expect(plain.out).not.toContain("PaymentDeclined");
    expect(plain.out).not.toContain("Card declined by issuer");

    const verbose = await fx.cli("list", "--kind", "PaymentDeclined", "--verbose");
    expect(verbose.code).toBe(0);
    expect(verbose.out).toContain("src/pay.ts (chargeCard)");
    expect(verbose.out).toContain("PaymentDeclined");
    expect(verbose.out).toContain("Card declined by issuer");
  });

  it("applies all list filters and --limit consistently in monorepo workspace mode", async () => {
    fx = fixture({}, null);
    fx.write("package.json", JSON.stringify({ name: "root", private: true }));
    fx.write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    fx.write("apps/web/package.json", JSON.stringify({ name: "web" }));
    fx.write("apps/web/callsign.config.json", JSON.stringify({ namespace: "WEB", include: ["src/**/*.ts"] }));
    fx.write(
      "apps/web/src/checkout.ts",
      `class PaymentDeclined extends Error {}\nexport function checkout() {\n  throw new PaymentDeclined("card declined");\n}\n`,
    );
    fx.write("apps/api/package.json", JSON.stringify({ name: "api" }));
    fx.write("apps/api/callsign.config.json", JSON.stringify({ namespace: "API", include: ["src/**/*.ts"] }));
    fx.write(
      "apps/api/src/billing.ts",
      `class PaymentDeclined extends Error {}\nexport function charge() {\n  throw new PaymentDeclined("issuer declined");\n}\n`,
    );

    await fx.cli("generate");

    const byKind = await fx.cli("list", "--kind", "paymentdeclined", "--json");
    expect(byKind.code).toBe(0);
    expect(byKind.json.count).toBe(2);

    const bySearch = await fx.cli("list", "--search", "issuer", "--json");
    expect(bySearch.code).toBe(0);
    expect(bySearch.json.count).toBe(1);
    expect(bySearch.json.errors[0].workspace).toBe("apps/api");

    const bySymbol = await fx.cli("list", "--symbol", "check", "--json");
    expect(bySymbol.code).toBe(0);
    expect(bySymbol.json.count).toBe(1);
    expect(bySymbol.json.errors[0].workspace).toBe("apps/web");

    // --limit caps across the combined workspace entries
    const limited = await fx.cli("list", "--kind", "PaymentDeclined", "--limit", "1", "--json");
    expect(limited.code).toBe(0);
    expect(limited.json.count).toBe(1);
    expect(limited.json.errors).toHaveLength(1);

    const verbose = await fx.cli("list", "--search", "issuer", "--verbose");
    expect(verbose.code).toBe(0);
    expect(verbose.out).toContain("apps/api/src/billing.ts (charge)");
    expect(verbose.out).toContain("PaymentDeclined");
    expect(verbose.out).toContain("issuer declined");
  });
});

describe("inspect --release alias", () => {
  it("resolves manifests identically to --manifest and rejects conflicting values with exit 2", async () => {
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    await fx.cli("generate");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");

    const viaManifest = await fx.cli("inspect", "APP-0000000A", "--manifest", "1.0.0", "--json");
    const viaRelease = await fx.cli("inspect", "APP-0000000A", "--release", "1.0.0", "--json");
    expect(viaManifest.code).toBe(0);
    expect(viaRelease.code).toBe(0);
    expect(viaRelease.json).toEqual(viaManifest.json);

    const viaFile = await fx.cli("inspect", "APP-0000000A", "--release", "callsign-manifest-1.0.0.json", "--json");
    expect(viaFile.code).toBe(0);
    expect(viaFile.json.manifest.release).toBe("1.0.0");

    const conflict = await fx.cli("inspect", "APP-0000000A", "--manifest", "1.0.0", "--release", "2.0.0", "--json");
    expect(conflict.code).toBe(2);
    expect(conflict.json.error.type).toBe("config-invalid");
  });
});

const ALL_SUBCOMMANDS = [
  "init",
  "setup",
  "doctor",
  "scan",
  "annotate",
  "generate",
  "check",
  "baseline",
  "recover",
  "inspect",
  "exposure",
  "context",
  "list",
  "manifest",
  "diff",
] as const;

describe("CLI help surface and concise typo errors", () => {
  it("groups all 15 subcommands in root --help and documents examples and 0/1/2 exit codes", async () => {
    fx = fixture({});
    const rootHelp = await fx.cli("--help");
    expect(rootHelp.code).toBe(0);
    expect(rootHelp.out).toContain("Setup and diagnostics");
    expect(rootHelp.out).toContain("Assign and validate");
    expect(rootHelp.out).toContain("Inspect and release");
    expect(rootHelp.out).toContain("Examples:");
    expect(rootHelp.out).toContain("Exit codes:");
    expect(rootHelp.out).toContain("0 = ok");
    expect(rootHelp.out).toContain("1 = check or command failed");
    expect(rootHelp.out).toContain("2 = usage, config, or registry error");

    for (const cmd of ALL_SUBCOMMANDS) {
      const subHelp = await fx.cli(cmd, "--help");
      expect(subHelp.code, cmd).toBe(0);
      expect(subHelp.out, cmd).toContain("Examples:");
      expect(subHelp.out, cmd).toContain("Exit codes:");
      expect(subHelp.out, cmd).toContain("--cwd <dir>");
      expect(subHelp.out, cmd).toContain("0 = ok");
      expect(subHelp.out, cmd).toContain("1 = check or command failed");
      expect(subHelp.out, cmd).toContain("2 = usage, config, or registry error");
    }
  });

  it("keeps unknown command typo errors concise on stderr (< 6 lines) and exits 2", async () => {
    fx = fixture({});
    const typo = await fx.cli("chek");
    expect(typo.code).toBe(2);
    expect(typo.out).toBe("");
    expect(typo.err).toContain("(Did you mean check?)");
    expect(typo.err).toContain("(run with --help for usage)");
    const lines = typo.err.trim().split(/\r?\n/);
    expect(lines.length).toBeLessThan(6);
  });
});

describe("runner-aware runtime hints", () => {
  it("emits pnpm exec callsign hints across init, check, generate, annotate, and inspect", async () => {
    fx = fixture({
      "package.json": JSON.stringify({ name: "app" }),
      "pnpm-lock.yaml": "",
      "src/a.ts": `export function a() {\n  try { run(); } catch { return null; }\n  throw new Error("boom");\n}\n`,
    });

    const initRes = await fx.cli("init");
    expect(initRes.code).toBe(0);
    expect(initRes.out).toContain("Run `pnpm exec callsign generate --dry-run`");
    expect(initRes.out).toContain("`pnpm exec callsign generate`");

    const checkFail = await fx.cli("check");
    expect(checkFail.code).toBe(1);
    expect(checkFail.out).toContain("Run `pnpm exec callsign check --fix` to fix all of these.");

    const planRes = await fx.cli("annotate", "--plan");
    expect(planRes.code).toBe(0);
    expect(planRes.out).toContain("`pnpm exec callsign annotate --apply`");

    // Generate first so the original code is registered, then duplicate it to trigger --fix-duplicates hint.
    await fx.cli("generate");
    const [code] = Object.keys(errors());
    fx.write(
      "src/dup.ts",
      `import { identify } from "@callsign/runtime";\nexport function d2() { throw identify(new Error("b"), "${code}"); }\n`,
    );
    const genDup = await fx.cli("generate");
    expect(genDup.code).toBe(1);
    expect(genDup.out).toContain("Run `pnpm exec callsign generate --fix-duplicates`");

    // Missing source code for registered active error triggers runner-aware inspect check hint.
    fx.remove("src/dup.ts");
    fx.write("src/a.ts", "export const ok = 1;\n");
    const insp = await fx.cli("inspect", code!);
    expect(insp.code).toBe(0);
    expect(insp.out).toContain("Run `pnpm exec callsign check`.");
  });

  it("emits node .callsign/cli/callsign.js hints in non-JS projects", async () => {
    fx = fixture(
      {
        ".callsign/cli/callsign.js": "// stub\n",
        "src/a.py": `def f():\n    raise ValueError("boom")\n`,
      },
      { namespace: "APP", include: ["src/**/*.py"] },
    );

    const initRes = await fx.cli("init");
    expect(initRes.code).toBe(0);
    expect(initRes.out).toContain("Run `node .callsign/cli/callsign.js generate --dry-run`");

    const checkFail = await fx.cli("check");
    expect(checkFail.code).toBe(1);
    expect(checkFail.out).toContain("Run `node .callsign/cli/callsign.js check --fix` to fix all of these.");
  });
});
