import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

function git(...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: fx.root,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).toString();
}

function commitAll(message: string): void {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

const SOURCES = {
  "src/keep.ts": `export function keep() {\n  throw new Error("kept");\n}\n`,
  "src/move.ts": `export function moveMe() {\n  throw new Error("moving");\n}\n`,
  "src/edit.ts": `export function edit() {\n  throw new Error("old message");\n}\n`,
  "src/gone.ts": `export function gone() {\n  throw new Error("bye");\n}\n`,
};

/** Generate v1, release it, then relocate, modify, retire and add one error each. */
async function twoReleases(): Promise<Record<string, string>> {
  fx = fixture(SOURCES);
  await fx.cli("generate");
  await fx.cli("manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json");
  const codes: Record<string, string> = {};
  for (const name of ["keep", "move", "edit", "gone"])
    codes[name] = fx.read(`src/${name}.ts`).match(/APP-[0-9A-F]{8}/)![0];

  fx.write("src/moved/here.ts", fx.read("src/move.ts").replace("moveMe", "movedFn"));
  fx.remove("src/move.ts");
  fx.write("src/edit.ts", fx.read("src/edit.ts").replace("old message", "new message"));
  fx.remove("src/gone.ts");
  fx.write("src/keep.ts", `// a line that shifts the error\n${fx.read("src/keep.ts")}`);
  fx.write("src/new.ts", `export function fresh() {\n  throw new TypeError("hello | world");\n}\n`);
  await fx.cli("generate");
  return codes;
}

describe("callsign diff", () => {
  it("reports added, retired, relocated and modified codes against the working tree, ignoring line moves", async () => {
    const codes = await twoReleases();
    const r = await fx.cli("diff", "1.0.0", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ command: "diff", ok: true });
    expect(r.json.from).toMatchObject({ type: "manifest", release: "1.0.0", path: "callsign-manifest-1.0.0.json" });
    expect(r.json.to).toMatchObject({ type: "current", path: ".callsign/errors.json" });
    expect(r.json.summary).toEqual({ added: 1, retired: 1, relocated: 1, modified: 1, unchanged: 1 });
    expect(r.json.added[0]).toMatchObject({ file: "src/new.ts", symbol: "fresh", kind: "TypeError" });
    expect(r.json.retired).toEqual([expect.objectContaining({ code: codes.gone, file: "src/gone.ts" })]);
    expect(r.json.relocated).toEqual([
      expect.objectContaining({
        code: codes.move,
        changed: ["file", "symbol"],
        to: expect.objectContaining({ file: "src/moved/here.ts" }),
      }),
    ]);
    expect(r.json.modified).toEqual([
      expect.objectContaining({
        code: codes.edit,
        changed: ["message"],
        from: expect.objectContaining({ message: "old message" }),
      }),
    ]);
  });

  it("compares two release manifests", async () => {
    await twoReleases();
    await fx.cli("manifest", "--release", "2.0.0", "--out", ".callsign/manifests/2.0.0.json");
    const r = await fx.cli("diff", "v1.0.0", "2.0.0", "--json");
    expect(r.json.to).toMatchObject({ type: "manifest", release: "2.0.0" });
    expect(r.json.summary).toEqual({ added: 1, retired: 1, relocated: 1, modified: 1, unchanged: 1 });
  });

  it("prints text and escaped Markdown", async () => {
    await twoReleases();
    const text = await fx.cli("diff", "1.0.0");
    expect(text.out).toContain("Callsign diff: release 1.0.0 → working tree");
    expect(text.out).toContain("1 added, 1 retired, 1 relocated, 1 modified, 1 unchanged");
    expect(text.out).toContain('message "old message" → "new message"');

    const md = await fx.cli("diff", "1.0.0", "--markdown");
    expect(md.out).toContain("| 1 | 1 | 1 | 1 | 1 |");
    expect(md.out).toContain("#### Retired (1)");
    expect(md.out).toContain("hello \\| world");
  });

  it("diffs against a git revision's committed registry, using the merge base", async () => {
    fx = fixture(SOURCES);
    git("init", "-q", "-b", "main");
    commitAll("no callsign yet");
    await fx.cli("generate");
    commitAll("add codes");
    git("checkout", "-q", "-b", "feature");
    fx.remove("src/gone.ts");
    await fx.cli("generate");

    let r = await fx.cli("diff", "main", "--json");
    expect(r.json.from).toMatchObject({ type: "git", ref: "main" });
    expect(r.json.summary).toMatchObject({ added: 0, retired: 1, unchanged: 3 });

    // Work that landed on main after the branch point is not shown as removed.
    git("stash", "-q");
    git("checkout", "-q", "main");
    fx.write("src/later.ts", `throw new Error("later");\n`);
    await fx.cli("generate");
    commitAll("later on main");
    git("checkout", "-q", "feature");
    git("stash", "pop", "-q");
    r = await fx.cli("diff", "main", "--json");
    expect(r.json.summary).toMatchObject({ added: 0, retired: 1 });

    // Before Callsign was set up there was no registry: everything is added.
    r = await fx.cli("diff", "HEAD~1", "HEAD", "--json");
    expect(r.json.summary).toMatchObject({ added: 4, retired: 0 });
    expect(r.json.notes[0]).toContain("has no registry");
  });

  it("fails with exit code 2 when a side cannot be found", async () => {
    fx = fixture(SOURCES);
    const r = await fx.cli("diff", "9.9.9", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("diff-source-not-found");
  });
});
