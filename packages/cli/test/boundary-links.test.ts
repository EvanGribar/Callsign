import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aliasResolver } from "../src/aliases.js";
import { isInsideRoot } from "../src/boundary.js";
import { loadConfig } from "../src/config.js";
import { discoverFiles } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

const THROW = `export function f() { throw new Error("x"); }\n`;

let fx: Fixture;
let outside: string;
beforeEach(() => {
  outside = mkdtempSync(join(tmpdir(), "callsign-outside-"));
});
afterEach(() => {
  fx?.cleanup();
  rmSync(outside, { recursive: true, force: true });
});

function link(target: string, path: string, type: "file" | "junction"): boolean {
  mkdirSync(join(path, ".."), { recursive: true });
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false; // Windows without symlink privilege for file links
  }
}

describe("isInsideRoot", () => {
  it("accepts names that merely start with two dots", () => {
    fx = fixture();
    expect(isInsideRoot(fx.root, join(fx.root, "..hidden.ts"))).toBe(true);
    expect(isInsideRoot(fx.root, join(fx.root, "..dir", "a.ts"))).toBe(true);
    expect(isInsideRoot(fx.root, join(fx.root, ".."))).toBe(false);
    expect(isInsideRoot(fx.root, join(fx.root, "..", "a.ts"))).toBe(false);
  });

  it("rejects dangling links that point outside, directly or through another link", () => {
    fx = fixture();
    // Junctions work without privileges on Windows, and may dangle.
    if (!link(join(outside, "missing"), join(fx.root, "dangling"), "junction")) return;
    expect(isInsideRoot(fx.root, join(fx.root, "dangling"))).toBe(false);
    expect(isInsideRoot(fx.root, join(fx.root, "dangling", "a.json"))).toBe(false);
    link(join(fx.root, "dangling"), join(fx.root, "chain"), "junction");
    expect(isInsideRoot(fx.root, join(fx.root, "chain", "a.json"))).toBe(false);
  });

  it("accepts a dangling link whose target is inside", () => {
    fx = fixture();
    if (!link(join(fx.root, "later"), join(fx.root, "early"), "junction")) return;
    expect(isInsideRoot(fx.root, join(fx.root, "early", "a.json"))).toBe(true);
  });

  it("resolves a relative link target through the links it names", () => {
    fx = fixture();
    mkdirSync(join(outside, "sub"));
    if (!link(join(outside, "sub"), join(fx.root, "d"), "junction")) return;
    // POSIX follows d before applying "..", so this lands in `outside`, not in the root.
    if (process.platform === "win32" || !link("d/../x.json", join(fx.root, "l"), "file")) return;
    expect(isInsideRoot(fx.root, join(fx.root, "l"))).toBe(false);
  });

  it("rejects a link loop", () => {
    fx = fixture();
    if (!link(join(fx.root, "b"), join(fx.root, "a"), "junction")) return;
    link(join(fx.root, "a"), join(fx.root, "b"), "junction");
    expect(isInsideRoot(fx.root, join(fx.root, "a", "x.json"))).toBe(false);
  });
});

describe("writes through links that leave the project", () => {
  async function refuses(r: { code: number; json: any }) {
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("outside-project");
    expect(readdirSync(outside)).toEqual([]);
  }

  it("generate: dangling registry", async () => {
    fx = fixture({ "src/a.ts": THROW });
    if (!link(join(outside, "errors.json"), join(fx.root, ".callsign/errors.json"), "file")) return;
    await refuses(await fx.cli("generate", "--json"));
  });

  it("init: dangling config", async () => {
    fx = fixture({}, null);
    if (!link(join(outside, "c.json"), join(fx.root, "callsign.config.json"), "file")) return;
    await refuses(await fx.cli("init", "--json"));
  });

  it("setup: dangling AGENTS.md", async () => {
    fx = fixture({ "src/a.ts": THROW });
    if (!link(join(outside, "AGENTS.md"), join(fx.root, "AGENTS.md"), "file")) return;
    await refuses(await fx.cli("setup", "--ci", "none", "--json"));
  });

  it("setup: linked .github directory", async () => {
    fx = fixture({ "src/a.ts": THROW });
    if (!link(outside, join(fx.root, ".github"), "junction")) return;
    await refuses(await fx.cli("setup", "--no-agents", "--json"));
  });

  it("recover: dangling .corrupt copy", async () => {
    fx = fixture({ "src/a.ts": THROW, ".callsign/errors.json": "{ broken" });
    if (!link(join(outside, "copy"), join(fx.root, ".callsign/errors.json.corrupt"), "file")) return;
    await refuses(await fx.cli("recover", "--json"));
    expect(fx.read(".callsign/errors.json")).toBe("{ broken");
  });
});

describe("reads through links that leave the project", () => {
  it("recover skips a manifest behind a linked directory", async () => {
    fx = fixture({ "src/a.ts": THROW });
    writeFileSync(join(outside, "m.json"), "{}");
    if (!link(outside, join(fx.root, ".callsign/manifests"), "junction")) return;
    const r = await fx.cli("recover", "--dry-run", "--json");
    expect(r.json.skipped).toEqual([
      { source: ".callsign/manifests/m.json", reason: "resolves outside the project root" },
    ]);
  });

  it("does not read a linked tsconfig.json or extends target", () => {
    const aliases = JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } });
    writeFileSync(join(outside, "base.json"), aliases);
    fx = fixture({ "tsconfig.json": JSON.stringify({ extends: "./linked/base" }) });
    if (!link(outside, join(fx.root, "linked"), "junction")) return;
    expect(aliasResolver(fx.root, undefined)!("src/a.ts", "@/b")).toBeNull();
    expect(aliasResolver(fx.root, "linked/base.json")!("src/a.ts", "@/b")).toBeNull();
  });

  it("does not read a linked .git/info/exclude", async () => {
    writeFileSync(join(outside, "exclude"), "src/a.ts\n");
    fx = fixture({ "src/a.ts": THROW });
    if (!link(outside, join(fx.root, ".git/info"), "junction")) return;
    expect(await discoverFiles(loadConfig(fx.root))).toEqual(["src/a.ts"]);
  });
});
