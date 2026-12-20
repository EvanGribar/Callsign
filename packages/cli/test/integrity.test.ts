import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const throwing = (code: string, message: string, fn = "f") =>
  `import { identify } from "@callsign/runtime";\nexport function ${fn}() {\n  throw identify(new Error("${message}"), "${code}");\n}\n`;

const REGISTRY = ".callsign/errors.json";
const commit = (msg: string) => {
  git(fx.root, "add", ".");
  git(fx.root, "commit", "-qm", msg);
};
const types = (json: any) => json.issues.map((i: any) => i.type);

/** A repo on `main` with two registered errors, then a branch `work` off it. */
async function repo() {
  fx = fixture({
    "src/a.ts": throwing("APP-00000001", "a", "alpha"),
    "src/b.ts": throwing("APP-00000002", "b", "beta"),
  });
  await fx.cli("generate");
  git(fx.root, "init", "-q", "-b", "main");
  commit("base");
  git(fx.root, "checkout", "-qb", "work");
}

describe("check --base: registry history", () => {
  it("passes when history is intact, and says what it compared", async () => {
    await repo();
    fx.write("src/c.ts", throwing("APP-00000003", "c", "gamma"));
    await fx.cli("generate");
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.code).toBe(0);
    expect(r.json.integrity).toMatchObject({ base: "main", compared: true });
    expect(r.json.integrity.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("does not compare unless --base is given", async () => {
    await repo();
    const r = await fx.cli("check", "--json");
    expect(r.json.integrity).toBeNull();
  });

  it("reports a code deleted from the registry, even when source no longer uses it", async () => {
    await repo();
    fx.remove("src/b.ts");
    await fx.cli("generate"); // beta's code is retired
    const registry = JSON.parse(fx.read(REGISTRY));
    delete registry.errors["APP-00000002"];
    fx.write(REGISTRY, JSON.stringify(registry));
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues).toEqual([
      expect.objectContaining({
        type: "registry-code-removed",
        code: "APP-00000002",
        fix: expect.objectContaining({
          action: "restore-registry-history",
          command: "callsign recover --from main --json",
          autoFixable: true,
        }),
      }),
    ]);
  });

  it("reports a wholesale registry deletion as lost history", async () => {
    await repo();
    fx.remove(REGISTRY);
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(types(r.json)).toEqual(expect.arrayContaining(["registry-missing", "registry-code-removed"]));
    expect(r.json.issues.filter((i: any) => i.type === "registry-code-removed")).toHaveLength(2);
  });

  it("lists at most 20 removed codes, then sums up the rest", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++)
      files[`src/f${i}.ts`] = throwing(`APP-${(i + 1).toString(16).padStart(8, "0").toUpperCase()}`, `m${i}`, `fn${i}`);
    fx = fixture(files);
    await fx.cli("generate");
    git(fx.root, "init", "-q", "-b", "main");
    commit("base");
    git(fx.root, "checkout", "-qb", "work");
    for (let i = 0; i < 30; i++) fx.remove(`src/f${i}.ts`);
    fx.remove(REGISTRY);
    const removed = (await fx.cli("check", "--base", "main", "--json")).json.issues.filter(
      (i: any) => i.type === "registry-code-removed",
    );
    expect(removed).toHaveLength(21);
    expect(removed[20].message).toContain("10 more");
  });

  it("reports an edited retired record, never an edited active one", async () => {
    await repo();
    fx.remove("src/b.ts");
    await fx.cli("generate");
    commit("retire beta");
    git(fx.root, "checkout", "-q", "main");
    git(fx.root, "merge", "-q", "work");
    git(fx.root, "checkout", "-qb", "later");
    const registry = JSON.parse(fx.read(REGISTRY));
    registry.errors["APP-00000002"].message = "rewritten history";
    registry.errors["APP-00000001"].message = "an active record may change";
    fx.write(REGISTRY, JSON.stringify(registry));
    const r = await fx.cli("check", "--base", "main", "--json");
    const history = r.json.issues.filter((i: any) => i.type === "registry-history-modified");
    expect(history).toEqual([expect.objectContaining({ code: "APP-00000002" })]);
  });

  it("reports a changed namespace once, not once per code", async () => {
    await repo();
    const registry = JSON.parse(fx.read(REGISTRY));
    registry.namespace = "XYZ";
    fx.write(REGISTRY, JSON.stringify(registry));
    fx.write("callsign.config.json", JSON.stringify({ namespace: "XYZ", include: ["src/**/*.ts"] }));
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.json.issues.filter((i: any) => i.type === "registry-history-modified")).toHaveLength(1);
    expect(r.json.issues.some((i: any) => i.type === "registry-code-removed")).toBe(false);
  });

  it("reports an error whose code was swapped for a new one, and accepts it with --allow-identifier-changes", async () => {
    await repo();
    fx.write("src/a.ts", throwing("APP-0000AAAA", "a", "alpha")); // same error, new code
    await fx.cli("generate");
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues).toEqual([
      expect.objectContaining({
        type: "identifier-changed",
        code: "APP-0000AAAA",
        file: "src/a.ts",
        fix: expect.objectContaining({ action: "revert-identifier-change" }),
      }),
    ]);
    expect(r.json.issues[0].message).toContain("APP-00000001");
    expect((await fx.cli("check", "--base", "main", "--allow-identifier-changes", "--json")).code).toBe(0);
    // Without --base nothing can be said: the registry alone cannot tell a swap from a delete plus an add.
    expect((await fx.cli("check", "--json")).code).toBe(0);
  });

  it("does not call it a swap when the old code is still in source (a copy-paste is a duplicate, not a swap)", async () => {
    await repo();
    fx.write("src/c.ts", throwing("APP-00000001", "a", "alpha"));
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(types(r.json)).not.toContain("identifier-changed");
  });

  it("does not call a move, or a new error, a swap", async () => {
    await repo();
    fx.move("src/a.ts", "src/moved/a.ts");
    fx.write("src/new.ts", throwing("APP-0000BBBB", "brand new", "other"));
    await fx.cli("generate");
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.json.ok).toBe(true);
  });

  it("explains when the base cannot be read, instead of passing silently", async () => {
    await repo();
    const r = await fx.cli("check", "--base", "no-such-branch", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues).toEqual([
      expect.objectContaining({
        type: "integrity-base-unavailable",
        fix: expect.objectContaining({ action: "fetch-base-history" }),
      }),
    ]);
    expect(r.json.integrity).toEqual({ base: "no-such-branch", commit: null, compared: false });
  });

  it("is fine when the registry did not exist at the base (a new project)", async () => {
    fx = fixture({ "src/a.ts": throwing("APP-00000001", "a") });
    git(fx.root, "init", "-q", "-b", "main");
    commit("no registry yet");
    await fx.cli("generate");
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("--allow-identifier-changes needs --base", async () => {
    await repo();
    expect((await fx.cli("check", "--allow-identifier-changes")).code).toBe(2);
  });
});

describe("retired codes are never reused", () => {
  async function retiredBeta() {
    await repo();
    fx.remove("src/b.ts");
    await fx.cli("generate");
    commit("retire beta");
  }

  it("check reports a retired code on an unrelated error", async () => {
    await retiredBeta();
    fx.write("src/other.ts", throwing("APP-00000002", "something else entirely", "unrelated"));
    const r = await fx.cli("check", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues).toEqual([
      expect.objectContaining({
        type: "retired-code-reused",
        code: "APP-00000002",
        file: "src/other.ts",
        fix: expect.objectContaining({
          action: "replace-reused-identifier",
          command: "callsign generate --fix-reused --json",
        }),
      }),
    ]);
  });

  it("generate never overwrites the retired record, and exits 1", async () => {
    await retiredBeta();
    fx.write("src/other.ts", throwing("APP-00000002", "something else entirely", "unrelated"));
    const before = fx.read(REGISTRY);
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(1);
    expect(r.json.reused).toHaveLength(1);
    expect(fx.read(REGISTRY)).toBe(before);
    expect(JSON.parse(before).errors["APP-00000002"]).toMatchObject({ status: "retired", symbol: "beta" });
  });

  it("generate --fix-reused gives the error a new code and keeps the retired record", async () => {
    await retiredBeta();
    fx.write("src/other.ts", throwing("APP-00000002", "something else entirely", "unrelated"));
    const r = await fx.cli("generate", "--fix-reused", "--json");
    expect(r.code).toBe(0);
    expect(r.json.recodedReused).toEqual([expect.objectContaining({ from: "APP-00000002", file: "src/other.ts" })]);
    const newCode = r.json.recodedReused[0].code;
    expect(newCode).not.toBe("APP-00000002");
    expect(fx.read("src/other.ts")).toContain(newCode);
    expect(fx.read("src/other.ts")).not.toContain("APP-00000002");
    const registry = JSON.parse(fx.read(REGISTRY));
    expect(registry.errors["APP-00000002"]).toMatchObject({ status: "retired", file: "src/b.ts", symbol: "beta" });
    expect(registry.errors[newCode]).toMatchObject({ status: "active", file: "src/other.ts" });
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("allows the same error to come back (a revert), including in another file", async () => {
    await retiredBeta();
    fx.write("src/renamed.ts", throwing("APP-00000002", "b", "beta"));
    const r = await fx.cli("check", "--json");
    expect(types(r.json)).toEqual(["registry-out-of-date"]); // reactivated: generate brings the registry in step
    expect((await fx.cli("generate", "--json")).code).toBe(0);
    expect(JSON.parse(fx.read(REGISTRY)).errors["APP-00000002"]).toMatchObject({
      status: "active",
      file: "src/renamed.ts",
    });
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });

  it("uses the base's retired record even if the registry was edited to hide it", async () => {
    await retiredBeta();
    git(fx.root, "checkout", "-q", "main");
    git(fx.root, "merge", "-q", "work");
    git(fx.root, "checkout", "-qb", "sneaky");
    fx.write("src/other.ts", throwing("APP-00000002", "something else entirely", "unrelated"));
    const registry = JSON.parse(fx.read(REGISTRY));
    registry.errors["APP-00000002"] = {
      status: "active",
      file: "src/other.ts",
      symbol: "unrelated",
      kind: "Error",
      message: "something else entirely",
    };
    fx.write(REGISTRY, JSON.stringify(registry));
    expect(types((await fx.cli("check", "--json")).json)).toEqual([]); // alone, the registry looks consistent
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(types(r.json)).toEqual(expect.arrayContaining(["retired-code-reused"]));
  });

  it("uses the base's retired record even if the retired entry was rewritten to match the reuse", async () => {
    await retiredBeta();
    git(fx.root, "checkout", "-q", "main");
    git(fx.root, "merge", "-q", "work");
    git(fx.root, "checkout", "-qb", "sneaky");
    fx.write("src/other.ts", throwing("APP-00000002", "something else entirely", "unrelated"));
    const registry = JSON.parse(fx.read(REGISTRY));
    registry.errors["APP-00000002"] = {
      status: "retired",
      file: "src/other.ts",
      symbol: "unrelated",
      kind: "Error",
      message: "something else entirely",
    };
    fx.write(REGISTRY, JSON.stringify(registry));
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(types(r.json)).toEqual(expect.arrayContaining(["registry-history-modified", "retired-code-reused"]));
  });
});
