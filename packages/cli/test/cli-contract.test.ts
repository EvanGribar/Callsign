import { execFileSync } from "node:child_process";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      command: "manifest",
      ok: false,
      error: { type: "usage" },
    });
    expect(missingOption.json.error.message).toContain("--release");

    const unknown = await fx.cli("check", "--bad", "--json");
    expect(unknown.code).toBe(2);
    expect(unknown.json).toMatchObject({ command: "check", ok: false, error: { type: "usage" } });
    expect(unknown.json.error.message).toContain("--bad");

    const missingArg = await fx.cli("inspect", "--json");
    expect(missingArg.code).toBe(2);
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
