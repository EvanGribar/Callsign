import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { discoverFiles } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const THROW = `export function f() { throw new Error("x"); }\n`;
const ALL = { namespace: "APP" };

describe(".gitignore-aware discovery", () => {
  it("respects root and nested .gitignore files, negations and anchored patterns", async () => {
    fx = fixture(
      {
        ".gitignore": "generated/\n*.gen.ts\n!keep.gen.ts\n/top-only.ts\n",
        "src/a.ts": THROW,
        "src/x.gen.ts": THROW,
        "src/keep.gen.ts": THROW,
        "generated/b.ts": THROW,
        "src/generated/c.ts": THROW,
        "top-only.ts": THROW,
        "src/top-only.ts": THROW,
        "pkg/.gitignore": "local.ts\n",
        "pkg/local.ts": THROW,
        "pkg/kept.ts": THROW,
        "local.ts": THROW,
      },
      ALL,
    );
    expect(await discoverFiles(loadConfig(fx.root))).toEqual([
      "local.ts",
      "pkg/kept.ts",
      "src/a.ts",
      "src/keep.gen.ts",
      "src/top-only.ts",
    ]);
  });

  it("applies the repository's .gitignore and exclude file when run from inside a subpackage", async () => {
    fx = fixture(
      {
        ".gitignore": "generated/\n/root-only.ts\n/apps/web/anchored.ts\n",
        ".git/info/exclude": "scratch.ts\n",
        "apps/.gitignore": "*.mid.ts\n",
        "apps/web/callsign.config.json": JSON.stringify(ALL),
        "apps/web/src/a.ts": THROW,
        "apps/web/src/generated/b.ts": THROW,
        "apps/web/src/scratch.ts": THROW,
        "apps/web/src/x.mid.ts": THROW,
        "apps/web/anchored.ts": THROW,
        "apps/web/root-only.ts": THROW,
      },
      null,
    );
    const web = join(fx.root, "apps/web");
    expect(await discoverFiles(loadConfig(web))).toEqual(["root-only.ts", "src/a.ts"]);
  });

  it("does not read ignore files above a project that is not in a repository", async () => {
    fx = fixture(
      { ".gitignore": "src/\n", "app/callsign.config.json": JSON.stringify(ALL), "app/src/a.ts": THROW },
      null,
    );
    expect(await discoverFiles(loadConfig(join(fx.root, "app")))).toEqual(["src/a.ts"]);
  });

  it("honors .git/info/exclude", async () => {
    fx = fixture({ "src/a.ts": THROW, "src/scratch.ts": THROW }, ALL);
    mkdirSync(join(fx.root, ".git/info"), { recursive: true });
    writeFileSync(join(fx.root, ".git/info/exclude"), "scratch.ts\n");
    expect(await discoverFiles(loadConfig(fx.root))).toEqual(["src/a.ts"]);
  });

  it("can be turned off with gitignore: false", async () => {
    fx = fixture({ ".gitignore": "src/x.ts\n", "src/a.ts": THROW, "src/x.ts": THROW }, { ...ALL, gitignore: false });
    expect(await discoverFiles(loadConfig(fx.root))).toEqual(["src/a.ts", "src/x.ts"]);
  });

  it("never scans node_modules or .git even without a .gitignore", async () => {
    fx = fixture({ "node_modules/dep/index.js": THROW, ".git/hooks/x.js": THROW, "src/a.ts": THROW }, ALL);
    expect(await discoverFiles(loadConfig(fx.root))).toEqual(["src/a.ts"]);
  });

  it("generate does not touch ignored files", async () => {
    fx = fixture({ ".gitignore": "dist-local/\n", "src/a.ts": THROW, "dist-local/b.ts": THROW }, ALL);
    await fx.cli("generate");
    expect(fx.read("dist-local/b.ts")).toBe(THROW);
    expect(fx.read("src/a.ts")).not.toBe(THROW);
  });
});

describe("manifest requires a consistent registry", () => {
  it("refuses when an error has no identifier", async () => {
    fx = fixture({ "src/a.ts": THROW });
    const r = await fx.cli("manifest", "--release", "1.0.0", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.error.type).toBe("registry-inconsistent");
    expect(r.json.issues.map((i: { type: string }) => i.type)).toEqual(["missing-identifier"]);
  });

  it("refuses when the registry is stale, and succeeds after generate", async () => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    fx.write("src/b.ts", fx.read("src/a.ts").replace("function f", "function g"));
    fx.remove("src/a.ts");
    const stale = await fx.cli("manifest", "--release", "1.0.0");
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("Cannot build a release manifest");

    await fx.cli("generate");
    const ok = await fx.cli("manifest", "--release", "1.0.0");
    expect(ok.code).toBe(0);
    const m = JSON.parse(ok.out);
    expect(Object.values(m.errors)).toEqual([expect.objectContaining({ file: "src/b.ts", symbol: "g" })]);
  });

  it("refuses on duplicate identifiers", async () => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    fx.write("src/copy.ts", fx.read("src/a.ts"));
    const r = await fx.cli("manifest", "--release", "1.0.0", "--json");
    expect(r.code).toBe(1);
    expect(r.json.issues.some((i: { type: string }) => i.type === "duplicate-identifier")).toBe(true);
  });

  it("does not write --out when inconsistent", async () => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("manifest", "--release", "1.0.0", "--out", "manifest.json");
    expect(() => fx.read("manifest.json")).toThrow();
  });
});
