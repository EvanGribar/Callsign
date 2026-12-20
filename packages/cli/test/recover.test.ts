import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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

  it("--dry-run writes nothing, not even the corrupt copy", async () => {
    await lifecycle();
    fx.write(REGISTRY, "not json");
    const r = await fx.cli("recover", "--dry-run", "--json");
    expect(r.json.dryRun).toBe(true);
    expect(r.json.recovered).toHaveLength(3);
    expect(fx.read(REGISTRY)).toBe("not json");
    expect(existsSync(join(fx.root, ".callsign/errors.json.corrupt"))).toBe(false);
  });

  it("skips bad revisions and other namespaces instead of failing or using them", async () => {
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
    expect(r.code).toBe(0);
    expect(r.json.skipped.map((s: any) => s.source).sort()).toEqual([
      "--upload-pack=evil",
      "callsign-manifest-9.json",
      "no-such-branch",
    ]);
    expect(Object.keys(errors())).toEqual(["APP-0000000A", "APP-0000000B", "APP-0000000C"]);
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
});
