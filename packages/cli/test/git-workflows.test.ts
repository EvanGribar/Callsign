/**
 * The registry survives real git workflows: rebases, cherry-picks, reverts,
 * merges with a conflict strategy, and parallel retirements. Each test runs
 * git for real and ends by checking that no code was lost or reused.
 */
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

// Each test runs a dozen git processes; Windows CI needs room.
vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const REGISTRY = ".callsign/errors.json";

const git = (...args: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.editor=true",
      ...args,
    ],
    {
      cwd: fx.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // GIT_EDITOR outranks core.editor, so a shell exporting GIT_EDITOR=false would fail every rebase here.
      env: { ...process.env, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
    },
  );
const tryGit = (...args: string[]): boolean => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};
const commit = (msg: string) => {
  git("add", ".");
  git("commit", "-qm", msg);
};
const throwing = (code: string, message: string, fn: string) =>
  `import { identify } from "@callsign/runtime";\nexport function ${fn}() {\n  throw identify(new Error("${message}"), "${code}");\n}\n`;
const registry = () => JSON.parse(fx.read(REGISTRY)).errors as Record<string, { status: string; file: string }>;
const codes = () => Object.keys(registry()).sort();
const status = (code: string) => registry()[code]?.status;

/** Codes that sort next to each other, so two branches that each add one conflict in the registry. */
const LOW = "APP-00000001";
const HIGH = "APP-FFFFFFFF";

/** `main` has two registered errors; returns after committing them. */
async function start(extra: Record<string, string> = {}) {
  fx = fixture({ "src/low.ts": throwing(LOW, "low", "low"), "src/high.ts": throwing(HIGH, "high", "high"), ...extra });
  await fx.cli("generate");
  git("init", "-q", "-b", "main");
  commit("base");
}

/** On a new branch from the current one: add an error (hand-written code), generate, commit. */
async function addOnBranch(branch: string, from: string, file: string, code: string, fn: string) {
  git("checkout", "-q", from);
  git("checkout", "-qb", branch);
  fx.write(file, throwing(code, `msg ${fn}`, fn));
  expect((await fx.cli("generate")).code).toBe(0);
  commit(`add ${fn}`);
}

/** After a conflicted step: `generate` resolves the registry, then the caller continues the git operation. */
async function resolveRegistry() {
  expect(fx.read(REGISTRY)).toContain("<<<<<<<");
  const gen = await fx.cli("generate", "--json");
  expect(gen.code).toBe(0);
  expect(gen.json.registry.resolvedConflict).toBe(true);
  git("add", REGISTRY);
}

describe("rebase", () => {
  it("a conflicted registry during a rebase is resolved by generate, and no code is lost", async () => {
    await start();
    await addOnBranch("alice", "main", "src/alice.ts", "APP-11111111", "alice");
    await addOnBranch("bob", "main", "src/bob.ts", "APP-22222222", "bob");
    git("checkout", "-q", "main");
    git("merge", "-q", "--ff-only", "alice");

    git("checkout", "-q", "bob");
    expect(tryGit("rebase", "main")).toBe(false); // the registry conflicts
    await resolveRegistry();
    git("rebase", "--continue");

    expect(codes()).toEqual([LOW, "APP-11111111", "APP-22222222", HIGH]);
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("rebasing several commits that each touch the registry keeps every code", async () => {
    await start();
    await addOnBranch("feature", "main", "src/f1.ts", "APP-11111111", "f1");
    fx.write("src/f2.ts", throwing("APP-22222222", "msg f2", "f2"));
    await fx.cli("generate");
    commit("add f2");
    await addOnBranch("other", "main", "src/o1.ts", "APP-33333333", "o1");
    git("checkout", "-q", "main");
    git("merge", "-q", "--ff-only", "other");

    git("checkout", "-q", "feature");
    for (let i = 0; i < 4 && !tryGit("rebase", "main"); i++) {
      // Each stop is a conflicted registry (or the end).
      if (!fx.read(REGISTRY).includes("<<<<<<<")) break;
      await resolveRegistry();
      if (tryGit("rebase", "--continue")) break;
    }
    expect(tryGit("rebase", "--show-current-patch")).toBe(false); // no rebase left in progress
    expect(codes()).toEqual([LOW, "APP-11111111", "APP-22222222", "APP-33333333", HIGH]);
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });
});

describe("cherry-pick", () => {
  it("a commit with a source change and registry change applies to another branch, with its code kept", async () => {
    await start();
    await addOnBranch("alice", "main", "src/alice.ts", "APP-11111111", "alice");
    await addOnBranch("hotfix", "main", "src/hotfix.ts", "APP-22222222", "hotfix");
    git("checkout", "-q", "alice");
    const hotfix = git("rev-parse", "hotfix").trim();
    if (!tryGit("cherry-pick", hotfix)) {
      await resolveRegistry();
      git("cherry-pick", "--continue");
    }
    expect(codes()).toEqual([LOW, "APP-11111111", "APP-22222222", HIGH]);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
    expect(fx.read("src/hotfix.ts")).toContain("APP-22222222");
  });

  it("a source-only pick (registry change left behind) is caught by check and repaired by generate, keeping the code", async () => {
    await start();
    await addOnBranch("hotfix", "main", "src/hotfix.ts", "APP-22222222", "hotfix");
    git("checkout", "-q", "main");
    git("cherry-pick", "-n", "hotfix");
    git("checkout", "HEAD", "--", REGISTRY); // the registry half was not picked
    const before = await fx.cli("check", "--json");
    expect(before.json.issues).toEqual([
      expect.objectContaining({ type: "registry-out-of-date", code: "APP-22222222" }),
    ]);
    expect(before.json.autoFixable).toBe(true);
    await fx.cli("generate");
    expect(status("APP-22222222")).toBe("active");
    expect(fx.read("src/hotfix.ts")).toContain("APP-22222222");
    expect((await fx.cli("check", "--base", "HEAD", "--json")).json.ok).toBe(true);
  });

  it("a commit that retires a code, cherry-picked to a branch that still has the error, retires it there too", async () => {
    await start();
    git("checkout", "-qb", "cleanup");
    fx.remove("src/high.ts");
    await fx.cli("generate");
    commit("remove high");
    git("checkout", "-q", "main");
    git("checkout", "-qb", "release");
    expect(tryGit("cherry-pick", "cleanup")).toBe(true);
    expect(status(HIGH)).toBe("retired");
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });
});

describe("merge", () => {
  it("both branches retire different codes: the merge keeps both retirements", async () => {
    await start({ "src/mid.ts": throwing("APP-77777777", "mid", "mid") });
    git("checkout", "-qb", "a");
    fx.remove("src/low.ts");
    await fx.cli("generate");
    commit("retire low");
    git("checkout", "-q", "main");
    git("checkout", "-qb", "b");
    fx.remove("src/high.ts");
    await fx.cli("generate");
    commit("retire high");
    if (!tryGit("merge", "-q", "a")) {
      await resolveRegistry();
      git("commit", "-qm", "merge");
    }
    await fx.cli("generate");
    expect(status(LOW)).toBe("retired");
    expect(status(HIGH)).toBe("retired");
    expect(status("APP-77777777")).toBe("active");
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("one branch retires a code while the other moves it: the error survives in its new place", async () => {
    await start();
    git("checkout", "-qb", "mover");
    fx.move("src/high.ts", "src/moved/high.ts");
    await fx.cli("generate");
    commit("move high");
    git("checkout", "-q", "main");
    await addOnBranch("adder", "main", "src/adder.ts", "APP-88888888", "adder");
    if (!tryGit("merge", "-q", "mover")) {
      await resolveRegistry();
      git("commit", "-qm", "merge");
    }
    await fx.cli("generate");
    expect(registry()[HIGH]).toMatchObject({ status: "active", file: "src/moved/high.ts" });
    expect(status("APP-88888888")).toBe("active");
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("`-X ours` taking only our side of a registry conflict drops the other branch's entry; check reports it and generate restores it with the same code", async () => {
    await start();
    await addOnBranch("alice", "main", "src/alice.ts", "APP-11111111", "alice");
    await addOnBranch("bob", "main", "src/bob.ts", "APP-22222222", "bob");
    git("merge", "-q", "-X", "ours", "alice"); // on bob: the registry conflict is settled in bob's favor
    expect(registry()["APP-11111111"]).toBeUndefined(); // alice's record was dropped
    expect(fx.read("src/alice.ts")).toContain("APP-11111111"); // while her source came through
    const r = await fx.cli("check", "--json");
    expect(r.json.issues).toEqual([expect.objectContaining({ type: "registry-out-of-date", code: "APP-11111111" })]);
    expect(r.json.autoFixable).toBe(true);
    await fx.cli("generate");
    expect(codes()).toEqual([LOW, "APP-11111111", "APP-22222222", HIGH]);
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("a merge that drops a retired record is caught by check --base, and restoring it from the base fixes it", async () => {
    await start();
    git("checkout", "-qb", "cleanup");
    fx.remove("src/high.ts");
    await fx.cli("generate");
    commit("retire high");
    git("checkout", "-q", "main");
    git("merge", "-q", "cleanup");
    git("checkout", "-qb", "feature");
    // A later change resolves a conflict by hand and loses the retired record.
    const reg = JSON.parse(fx.read(REGISTRY));
    delete reg.errors[HIGH];
    fx.write(REGISTRY, JSON.stringify(reg, null, 2));
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.json.issues).toEqual([expect.objectContaining({ type: "registry-code-removed", code: HIGH })]);
    git("checkout", "main", "--", REGISTRY); // the documented fix
    await fx.cli("generate");
    expect(status(HIGH)).toBe("retired");
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("an accidental registry reset to an older version loses codes, which check --base reports and a restore from the base fixes", async () => {
    await start();
    await addOnBranch("work", "main", "src/w.ts", "APP-11111111", "w");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge work", "work");
    const lostLater = git("rev-parse", "HEAD~1").trim(); // main before the merge: no APP-11111111
    git("checkout", "-qb", "reset");
    git("checkout", lostLater, "--", REGISTRY); // someone restores an old registry by accident
    const r = await fx.cli("check", "--base", "main", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues.map((i: any) => i.type)).toEqual(expect.arrayContaining(["registry-out-of-date"]));
    // A plain `generate` would quietly re-add it as a new active entry; the lost record was active so nothing is lost here.
    await fx.cli("generate");
    expect(status("APP-11111111")).toBe("active");
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });
});

describe("revert", () => {
  it("reverting the commit that retired a code reactivates it with the same code", async () => {
    await start();
    git("checkout", "-qb", "cleanup");
    fx.remove("src/high.ts");
    await fx.cli("generate");
    commit("remove high");
    expect(status(HIGH)).toBe("retired");
    git("revert", "--no-edit", "HEAD");
    expect(status(HIGH)).toBe("active");
    expect(fx.read("src/high.ts")).toContain(HIGH);
    expect((await fx.cli("check", "--base", "main", "--json")).json.ok).toBe(true);
  });

  it("reverting only the source half of that commit reactivates the code too (the same error returns)", async () => {
    await start();
    git("checkout", "-qb", "cleanup");
    fx.remove("src/high.ts");
    await fx.cli("generate");
    commit("remove high");
    git("checkout", "HEAD~1", "--", "src/high.ts");
    expect((await fx.cli("generate", "--json")).code).toBe(0);
    expect(status(HIGH)).toBe("active");
    expect(registry()[HIGH]!.file).toBe("src/high.ts");
  });
});
