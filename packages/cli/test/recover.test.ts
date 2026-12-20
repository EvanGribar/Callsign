import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { parseRegistryText } from "../src/registry.js";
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

/** main: alpha and beta registered; beta is then retired in a later commit; gamma added after. */
async function lifecycle() {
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
  fx.write("src/c.ts", throwing("APP-0000000C", "gamma", "gamma"));
  await fx.cli("generate");
  commit("add gamma");
}

describe("callsign recover", () => {
  it("restores a deleted registry from HEAD, keeping retired codes retired", async () => {
    await lifecycle();
    const before = fx.read(REGISTRY);
    fx.remove(REGISTRY);
    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(0);
    expect(r.json.recovered.map((c: any) => c.code)).toEqual(["APP-0000000A", "APP-0000000B", "APP-0000000C"]);
    expect(fx.read(REGISTRY)).toBe(before);
    expect(errors()["APP-0000000B"]!.status).toBe("retired");
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });

  it("copies an unreadable registry aside, then rebuilds it", async () => {
    await lifecycle();
    const before = fx.read(REGISTRY);
    fx.write(REGISTRY, '{ "schemaVersion": 1, "namespace": "APP", "errors": { "APP-0000000A": ');
    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(0);
    expect(r.json.corruptCopy).toBe(".callsign/errors.json.corrupt");
    expect(fx.read(".callsign/errors.json.corrupt")).toContain('"APP-0000000A": ');
    expect(fx.read(REGISTRY)).toBe(before);
    expect(r.json.skipped).toEqual([expect.objectContaining({ source: ".callsign/errors.json" })]);
  });

  it("an old registry committed over the new one loses a retired code; --history finds it again", async () => {
    await lifecycle();
    // "restore" an old version where beta was still active and gamma did not exist, then regenerate:
    git("checkout", "HEAD~2", "--", REGISTRY);
    await fx.cli("generate"); // beta is retired again from the old record, gamma is re-added
    // Lose beta completely, as a bad conflict resolution would.
    const reg = JSON.parse(fx.read(REGISTRY));
    delete reg.errors["APP-0000000B"];
    fx.write(REGISTRY, JSON.stringify(reg));
    commit("bad merge");
    expect(errors()["APP-0000000B"]).toBeUndefined();
    const shallow = await fx.cli("recover", "--dry-run", "--json");
    expect(shallow.json.recovered.map((c: any) => c.code)).not.toContain("APP-0000000B");
    const r = await fx.cli("recover", "--history", "--json");
    expect(r.json.recovered).toEqual([expect.objectContaining({ code: "APP-0000000B", status: "retired" })]);
    expect(r.json.sources.filter((s: any) => s.kind === "history").length).toBeGreaterThan(1);
    expect(errors()["APP-0000000B"]).toMatchObject({ status: "retired", file: "src/b.ts" });
  });

  it("--from restores a retired record that was rewritten, and the check hint's command fixes check --base", async () => {
    await lifecycle();
    git("checkout", "-qb", "work");
    const reg = JSON.parse(fx.read(REGISTRY));
    reg.errors["APP-0000000B"].message = "rewritten";
    delete reg.errors["APP-0000000A"];
    fx.write(REGISTRY, JSON.stringify(reg));
    const check = await fx.cli("check", "--base", "main", "--json");
    expect(check.code).toBe(1);
    const fix = check.json.issues.find((i: any) => i.type === "registry-code-removed").fix;
    expect(fix).toMatchObject({ command: "callsign recover --from main --json", autoFixable: true });
    const r = await fx.cli("recover", "--from", "main", "--json");
    expect(r.code).toBe(0);
    expect(errors()["APP-0000000B"]!.message).toBe("beta");
    expect(errors()["APP-0000000A"]!.status).toBe("active");
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("works without git, from release manifests", async () => {
    fx = fixture({
      "src/a.ts": throwing("APP-0000000A", "alpha", "alpha"),
      "src/b.ts": throwing("APP-0000000B", "beta", "beta"),
    });
    await fx.cli("generate");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    fx.remove("src/b.ts");
    fx.remove(REGISTRY);
    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(0);
    expect(r.json.sources).toEqual([expect.objectContaining({ kind: "manifest", codes: 2 })]);
    expect(errors()["APP-0000000A"]!.status).toBe("active");
    expect(errors()["APP-0000000B"]!.status).toBe("retired");
  });

  it("orders manifests by SemVer 2.0.0 pre-release precedence without capturing .json", async () => {
    const manifestJson = (release: string, message: string) =>
      JSON.stringify({
        schemaVersion: 1,
        namespace: "APP",
        release,
        commit: null,
        errors: {
          "APP-0000000A": { file: "src/a.ts", line: 3, symbol: "alpha", kind: "Error", message: "alpha" },
          "APP-0000000B": { file: "src/b.ts", line: 3, symbol: "beta", kind: "Error", message },
        },
      });
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    const releases = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.2",
      "1.0.0-alpha.10",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (const rel of releases) {
      fx.write(`callsign-manifest-${rel}.json`, manifestJson(rel, `from ${rel}`));
    }

    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(0);
    expect(r.json.sources.map((s: any) => s.ref)).toEqual([
      "callsign-manifest-1.0.0.json",
      "callsign-manifest-1.0.0-rc.1.json",
      "callsign-manifest-1.0.0-beta.json",
      "callsign-manifest-1.0.0-alpha.beta.json",
      "callsign-manifest-1.0.0-alpha.10.json",
      "callsign-manifest-1.0.0-alpha.2.json",
      "callsign-manifest-1.0.0-alpha.1.json",
      "callsign-manifest-1.0.0-alpha.json",
    ]);
    expect(errors()["APP-0000000B"]).toMatchObject({ status: "retired", message: "from 1.0.0" });
  });

  it("produces identical manifest ordering when filesystem mtimes are flipped", async () => {
    const manifestJson = (release: string, message: string) =>
      JSON.stringify({
        schemaVersion: 1,
        namespace: "APP",
        release,
        commit: null,
        errors: {
          "APP-0000000A": { file: "src/a.ts", line: 3, symbol: "alpha", kind: "Error", message: "alpha" },
          "APP-0000000B": { file: "src/b.ts", line: 3, symbol: "beta", kind: "Error", message },
        },
      });
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    const alphaFile = "callsign-manifest-1.0.0-alpha.1.json";
    const rcFile = "callsign-manifest-1.0.0-rc.1.json";
    fx.write(alphaFile, manifestJson("1.0.0-alpha.1", "from alpha.1"));
    fx.write(rcFile, manifestJson("1.0.0-rc.1", "from rc.1"));

    const older = new Date("2025-01-01T00:00:00Z");
    const newer = new Date("2026-01-01T00:00:00Z");

    // Make alpha.1 newer on disk; rc.1 must still win.
    utimesSync(join(fx.root, rcFile), older, older);
    utimesSync(join(fx.root, alphaFile), newer, newer);
    const first = await fx.cli("recover", "--json");
    expect(first.code).toBe(0);
    expect(first.json.sources.map((s: any) => s.ref)).toEqual([rcFile, alphaFile]);
    expect(errors()["APP-0000000B"]!.message).toBe("from rc.1");

    // Flip mtimes so rc.1 is newer on disk; result must be identical.
    fx.remove(REGISTRY);
    utimesSync(join(fx.root, alphaFile), older, older);
    utimesSync(join(fx.root, rcFile), newer, newer);
    const second = await fx.cli("recover", "--json");
    expect(second.code).toBe(0);
    expect(second.json.sources.map((s: any) => s.ref)).toEqual([rcFile, alphaFile]);
    expect(errors()["APP-0000000B"]!.message).toBe("from rc.1");
  });

  it("ranks semver manifests above non-semver names and breaks ties deterministically by UTF-16 path order", async () => {
    const manifestJson = (release: string, message: string) =>
      JSON.stringify({
        schemaVersion: 1,
        namespace: "APP",
        release,
        commit: null,
        errors: {
          "APP-0000000A": { file: "src/a.ts", line: 3, symbol: "alpha", kind: "Error", message: "alpha" },
          "APP-0000000B": { file: "src/b.ts", line: 3, symbol: "beta", kind: "Error", message },
        },
      });
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    const files = [
      ".callsign/manifests/1.0.0.json",
      "callsign-manifest-1.0.0+build.1.json",
      "callsign-manifest-1.0.0+build.2.json",
      "callsign-manifest-1.0.0.json",
      "callsign-manifest-B.json",
      "callsign-manifest-a.json",
    ];
    for (const file of files) {
      fx.write(file, manifestJson(file, `from ${file}`));
    }

    // Assign ascending mtimes in reverse of expected order to prove mtime is ignored.
    files.forEach((file, i) => {
      const t = new Date(Date.UTC(2025, 0, 1 + i));
      utimesSync(join(fx.root, file), t, t);
    });
    const first = await fx.cli("recover", "--json");
    expect(first.code).toBe(0);
    expect(first.json.sources.map((s: any) => s.ref)).toEqual(files);
    expect(errors()["APP-0000000B"]!.message).toBe("from .callsign/manifests/1.0.0.json");

    // Reverse mtimes and verify identical order.
    fx.remove(REGISTRY);
    files.forEach((file, i) => {
      const t = new Date(Date.UTC(2025, 0, 20 - i));
      utimesSync(join(fx.root, file), t, t);
    });
    const second = await fx.cli("recover", "--json");
    expect(second.code).toBe(0);
    expect(second.json.sources.map((s: any) => s.ref)).toEqual(files);
    expect(errors()["APP-0000000B"]!.message).toBe("from .callsign/manifests/1.0.0.json");
  });

  it("--dry-run writes nothing, not even the corrupt copy", async () => {
    await lifecycle();
    fx.write(REGISTRY, "not json");
    const r = await fx.cli("recover", "--dry-run", "--json");
    expect(r.json.dryRun).toBe(true);
    expect(r.json.recovered).toHaveLength(3);
    expect(fx.read(REGISTRY)).toBe("not json");
    expect(existsSync(join(fx.root, ".callsign/errors.json.corrupt"))).toBe(false);
  });

  it("fails and leaves the registry untouched on bad --from revisions while skipping other namespaces", async () => {
    await lifecycle();
    fx.remove(REGISTRY);
    fx.write(
      "callsign-manifest-9.json",
      JSON.stringify({
        schemaVersion: 1,
        namespace: "XYZ",
        release: "9",
        commit: null,
        errors: { "XYZ-00000001": { file: "x.ts", line: 1, symbol: null, kind: null, message: null } },
      }),
    );
    const r = await fx.cli("recover", "--from", "no-such-branch", "--from", "--upload-pack=evil", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.failures.map((f: any) => f.source).sort()).toEqual(["--upload-pack=evil", "no-such-branch"]);
    expect(r.json.skipped.map((s: any) => s.source).sort()).toEqual([
      "--upload-pack=evil",
      "callsign-manifest-9.json",
      "no-such-branch",
    ]);
    expect(existsSync(join(fx.root, REGISTRY))).toBe(false);
  });

  it("changes nothing when a file cannot be parsed", async () => {
    await lifecycle();
    fx.remove(REGISTRY);
    fx.write("src/broken.ts", "export function (");
    const r = await fx.cli("recover", "--json");
    expect(r.code).toBe(1);
    expect(r.json.problems).toHaveLength(1);
    expect(existsSync(join(fx.root, REGISTRY))).toBe(false);
  });

  it("never edits source files", async () => {
    await lifecycle();
    fx.write("src/new.ts", `export function n() {\n  throw new Error("no code yet");\n}\n`);
    fx.remove(REGISTRY);
    await fx.cli("recover");
    expect(fx.read("src/new.ts")).not.toContain("identify");
    expect((await fx.cli("check", "--json")).json.issues).toEqual([
      expect.objectContaining({ type: "missing-identifier" }),
    ]);
  });

  it("streams --history via one git log and one cat-file --batch in a subdirectory, matching sequential reads across deleted, corrupt, wrong-namespace, and duplicate-blob commits", async () => {
    fx = fixture({}, null);
    const pkg = join(fx.root, "packages/app");
    const pkgReg = join(pkg, REGISTRY);
    const writePkg = (rel: string, content: string) => {
      const full = join(pkg, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    };
    const gitPkg = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        {
          cwd: pkg,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

    writePkg("callsign.config.json", JSON.stringify({ namespace: "APP", include: ["src/**/*.ts"] }));
    writePkg("src/a.ts", throwing("APP-0000000A", "alpha", "alpha"));
    writePkg("src/b.ts", throwing("APP-0000000B", "beta", "beta"));
    git("init", "-q", "-b", "main");

    // Commit 1: alpha + beta
    const v1 =
      JSON.stringify(
        {
          schemaVersion: 1,
          namespace: "APP",
          errors: {
            "APP-0000000A": { status: "active", file: "src/a.ts", symbol: "alpha", kind: "Error", message: "alpha" },
            "APP-0000000B": { status: "active", file: "src/b.ts", symbol: "beta", kind: "Error", message: "beta" },
          },
        },
        null,
        2,
      ) + "\n";
    writePkg(REGISTRY, v1);
    commit("v1");

    // Commit 2: retire beta, add gamma (this blob will be duplicated in commit 6)
    rmSync(join(pkg, "src/b.ts"));
    writePkg("src/c.ts", throwing("APP-0000000C", "gamma", "gamma"));
    const v2 =
      JSON.stringify(
        {
          schemaVersion: 1,
          namespace: "APP",
          errors: {
            "APP-0000000A": { status: "active", file: "src/a.ts", symbol: "alpha", kind: "Error", message: "alpha" },
            "APP-0000000B": { status: "retired", file: "src/b.ts", symbol: "beta", kind: "Error", message: "beta" },
            "APP-0000000C": { status: "active", file: "src/c.ts", symbol: "gamma", kind: "Error", message: "gamma" },
          },
        },
        null,
        2,
      ) + "\n";
    writePkg(REGISTRY, v2);
    commit("v2");

    // Commit 3: delete the registry
    rmSync(pkgReg);
    commit("delete registry");

    // Commit 4: corrupt JSON registry
    writePkg(REGISTRY, '{ "schemaVersion": 1, "namespace": "APP", "errors": {');
    commit("corrupt registry");

    // Commit 5: wrong namespace registry
    writePkg(
      REGISTRY,
      JSON.stringify(
        {
          schemaVersion: 1,
          namespace: "OTHER",
          errors: {
            "OTHER-00000001": { status: "active", file: "src/x.ts", symbol: "x", kind: "Error", message: "x" },
          },
        },
        null,
        2,
      ) + "\n",
    );
    commit("wrong namespace");

    // Commit 6: revert to exact v2 blob (duplicate blob OID with Commit 2)
    writePkg(REGISTRY, v2);
    commit("revert to v2");
    const revertHash = gitPkg("rev-parse", "HEAD").trim();

    // Commit 7: bad merge losing beta, adding delta
    writePkg("src/d.ts", throwing("APP-0000000D", "delta", "delta"));
    const v7 =
      JSON.stringify(
        {
          schemaVersion: 1,
          namespace: "APP",
          errors: {
            "APP-0000000A": { status: "active", file: "src/a.ts", symbol: "alpha", kind: "Error", message: "alpha" },
            "APP-0000000C": { status: "active", file: "src/c.ts", symbol: "gamma", kind: "Error", message: "gamma" },
            "APP-0000000D": { status: "active", file: "src/d.ts", symbol: "delta", kind: "Error", message: "delta" },
          },
        },
        null,
        2,
      ) + "\n";
    writePkg(REGISTRY, v7);
    commit("bad merge losing beta");

    // Compute reference sequential git show expectations over the exact same history.
    const seqCommits = gitPkg("log", "--format=%H", "-n", "500", "--", `./${REGISTRY}`)
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(seqCommits).toHaveLength(7);
    const expectedHistorySources: { kind: string; ref: string; codes: number }[] = [];
    const expectedSkipped: { source: string; reason: string }[] = [];
    for (const c of seqCommits) {
      let text: string | null = null;
      try {
        text = gitPkg("show", `${c}:./${REGISTRY}`);
      } catch {
        text = null;
      }
      if (text === null) continue;
      const ref = c.slice(0, 12);
      try {
        const reg = parseRegistryText(text).registry;
        if (reg.namespace !== "APP")
          expectedSkipped.push({ source: ref, reason: `its namespace is ${reg.namespace}, not APP` });
        else expectedHistorySources.push({ kind: "history", ref, codes: Object.keys(reg.errors).length });
      } catch (err) {
        expectedSkipped.push({ source: ref, reason: (err as Error).message });
      }
    }

    // Intercept child_process to verify process counts and blob deduplication.
    const execCalls: string[][] = [];
    const spawnCalls: string[][] = [];
    let batchStdin = "";
    try {
      vi.resetModules();
      vi.doMock("node:child_process", () => ({
        ...childProcess,
        execFileSync: (file: string, args?: readonly string[], options?: any) => {
          if (file === "git" && args) execCalls.push([...args]);
          return childProcess.execFileSync(file, args, options);
        },
        spawn: (file: string, args?: readonly string[], options?: any) => {
          if (file === "git" && args) spawnCalls.push([...args]);
          const child = childProcess.spawn(file, args ?? [], options);
          if (file === "git" && args?.[0] === "cat-file" && child.stdin) {
            const origWrite = child.stdin.write.bind(child.stdin);
            child.stdin.write = ((chunk: any, ...rest: any[]) => {
              batchStdin += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
              return origWrite(chunk, ...rest);
            }) as typeof child.stdin.write;
          }
          return child;
        },
      }));

      const { recover } = await import("../src/recover.js");
      const res = await recover(loadConfig(pkg), { history: true });

      // Process count assertions: at most 1 git log and 1 git cat-file --batch for history;
      // git show is only called once for HEAD, never per history commit.
      const gitShowCalls = execCalls.filter((a) => a[0] === "show");
      const gitLogCalls = execCalls.filter((a) => a[0] === "log");
      const catFileCalls = spawnCalls.filter((a) => a[0] === "cat-file" && a[1] === "--batch");
      expect(gitShowCalls).toHaveLength(1);
      expect(gitShowCalls[0]![1]).toBe(`HEAD:./${REGISTRY}`);
      expect(gitLogCalls).toHaveLength(1);
      expect(catFileCalls).toHaveLength(1);

      // Deduplication assertion: 7 commits -> 1 deleted, 2 share the exact same v2 blob OID -> only 5 unique specs sent.
      const sentSpecs = batchStdin.trim().split("\n").filter(Boolean);
      expect(sentSpecs).toHaveLength(5);

      // Exact equivalence with sequential git show semantics.
      expect(res.sources.filter((s) => s.kind === "history")).toEqual(expectedHistorySources);
      expect(res.skipped).toEqual(expectedSkipped);
      expect(res.recovered).toEqual([{ code: "APP-0000000B", status: "retired", from: revertHash.slice(0, 12) }]);
      const finalReg = JSON.parse(readFileSync(pkgReg, "utf8"));
      expect(Object.keys(finalReg.errors).sort()).toEqual([
        "APP-0000000A",
        "APP-0000000B",
        "APP-0000000C",
        "APP-0000000D",
      ]);
      expect(finalReg.errors["APP-0000000B"]).toMatchObject({ status: "retired", file: "src/b.ts", message: "beta" });
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("fails cleanly on --history in a non-git directory without crashing or writing the registry", async () => {
    fx = fixture({ "src/a.ts": throwing("APP-0000000A", "alpha", "alpha") });
    await fx.cli("generate");
    await fx.cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
    fx.remove(REGISTRY);
    const r = await fx.cli("recover", "--history", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.failures).toEqual([expect.objectContaining({ source: "git history" })]);
    expect(r.json.skipped).toEqual([expect.objectContaining({ source: "git history" })]);
    expect(r.json.sources).toEqual([expect.objectContaining({ kind: "manifest", codes: 1 })]);
    expect(existsSync(join(fx.root, REGISTRY))).toBe(false);
  });

  it("handles git cat-file --batch exit errors without crashing or hanging", async () => {
    await lifecycle();
    fx.remove(REGISTRY);
    try {
      vi.resetModules();
      vi.doMock("node:child_process", () => ({
        ...childProcess,
        spawn: (file: string, args?: readonly string[], options?: any) => {
          if (file === "git" && args?.[0] === "cat-file") {
            const fake = new EventEmitter() as any;
            fake.stdin = new PassThrough();
            fake.stdout = new PassThrough();
            fake.stderr = new PassThrough();
            fake.exitCode = null;
            fake.signalCode = null;
            fake.kill = () => {};
            queueMicrotask(() => {
              fake.stderr.end("fatal: simulated batch failure\n");
              fake.stdout.end();
              fake.exitCode = 128;
              fake.emit("close", 128, null);
            });
            return fake;
          }
          return childProcess.spawn(file, args ?? [], options);
        },
      }));

      const { recover } = await import("../src/recover.js");
      const res = await recover(loadConfig(fx.root), { history: true });
      expect(res.problems).toEqual([]);
      expect(res.skipped).toContainEqual(
        expect.objectContaining({ source: "git history", reason: expect.stringContaining("simulated batch failure") }),
      );
      // Still recovered from HEAD cleanly despite batch failure.
      expect(res.registry.total).toBe(3);
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });
});
