import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoundaryError } from "../src/boundary.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { discoverFiles, scanSource } from "../src/scan.js";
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

function trySymlink(target: string, path: string, type: "file" | "junction"): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false; // e.g. Windows without symlink privilege for file links
  }
}

describe("project boundary: configuration", () => {
  it.each([
    ["../outside/errors.json"],
    ["/tmp/errors.json"],
    ["C:/errors.json"],
    ["C:\\errors.json"],
    ["C:errors.json"],
    ["\\\\server\\share\\errors.json"],
    ["\\errors.json"],
    [".callsign/../../x.json"],
  ])("rejects registry path %s as invalid config (exit 2)", async (registry) => {
    fx = fixture({ "src/a.ts": THROW }, { namespace: "APP", registry });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("config-invalid");
    expect(fx.read("src/a.ts")).toBe(THROW);
  });

  it("rejects strict: false combined with enforcement: strict", () => {
    fx = fixture({}, { namespace: "APP", strict: false, enforcement: "strict" });
    expect(() => loadConfig(fx.root)).toThrow(ConfigError);
  });

  it("allows strict: false combined with enforcement: default or baseline", () => {
    fx = fixture({}, { namespace: "APP", strict: false, enforcement: "default" });
    expect(loadConfig(fx.root).config.enforcement).toBe("default");
    fx.write("callsign.config.json", JSON.stringify({ namespace: "APP", strict: false, enforcement: "baseline" }));
    expect(loadConfig(fx.root).config.enforcement).toBe("baseline");
  });

  it("loadConfig refuses a symlinked config file pointing outside the project", () => {
    fx = fixture({}, null);
    const outsideConfig = join(outside, "callsign.config.json");
    writeFileSync(outsideConfig, JSON.stringify({ namespace: "APP" }));
    if (!trySymlink(outsideConfig, join(fx.root, "callsign.config.json"), "file")) return;
    expect(() => loadConfig(fx.root)).toThrow(BoundaryError);
  });

  it("rejects include patterns that leave the project", async () => {
    fx = fixture({}, { namespace: "APP", include: ["../**/*.ts"] });
    const r = await fx.cli("scan", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("config-invalid");
  });

  it("refuses a registry directory that is a symlink pointing outside the project", async () => {
    fx = fixture({ "src/a.ts": THROW });
    if (!trySymlink(outside, join(fx.root, ".callsign"), "junction")) return;
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("outside-project");
    expect(existsSync(join(outside, "errors.json"))).toBe(false);
    expect(fx.read("src/a.ts")).toBe(THROW);
  });

  it("refuses manifest --out outside the project", async () => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    for (const out of ["../m.json", join(outside, "m.json")]) {
      const r = await fx.cli("manifest", "--release", "1.0.0", "--out", out, "--json");
      expect(r.code).toBe(2);
      expect(r.json.error.type).toBe("outside-project");
    }
    expect(existsSync(join(outside, "m.json"))).toBe(false);
  });
});

describe("project boundary: symlinks in source", () => {
  it("does not scan or modify files behind a symlinked directory pointing outside", async () => {
    writeFileSync(join(outside, "secret.ts"), THROW);
    fx = fixture({ "src/a.ts": THROW });
    if (!trySymlink(outside, join(fx.root, "src/linked"), "junction")) return;
    expect(await discoverFiles(loadConfig(fx.root))).toEqual(["src/a.ts"]);
    await fx.cli("generate");
    expect(readFileSync(join(outside, "secret.ts"), "utf8")).toBe(THROW);
  });

  it("does not scan symlinked files (outside targets or aliases of project files)", async () => {
    writeFileSync(join(outside, "secret.ts"), THROW);
    fx = fixture({ "src/a.ts": THROW });
    const okOut = trySymlink(join(outside, "secret.ts"), join(fx.root, "src/secret.ts"), "file");
    const okAlias = trySymlink(join(fx.root, "src/a.ts"), join(fx.root, "src/alias.ts"), "file");
    if (!okOut || !okAlias) return;
    expect(await discoverFiles(loadConfig(fx.root))).toEqual(["src/a.ts"]);
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned).toHaveLength(1);
    expect(r.json.duplicates).toEqual([]);
    expect(readFileSync(join(outside, "secret.ts"), "utf8")).toBe(THROW);
  });

  it("inspect ignores registry entries whose file points outside the project", async () => {
    fx = fixture({ "src/a.ts": THROW });
    await fx.cli("generate");
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    const code = Object.keys(reg.errors)[0]!;
    writeFileSync(
      join(outside, "a.ts"),
      `import { identify } from "@callsign/runtime";\nthrow identify(new Error("evil"), "${code}");\n`,
    );
    reg.errors[code].file = "../" + outside.split(/[\\/]/).pop() + "/a.ts";
    fx.write(".callsign/errors.json", JSON.stringify(reg));
    const r = await fx.cli("inspect", code, "--json");
    expect(r.json.source.file).toBe("src/a.ts"); // found by the in-project scan instead
    expect(r.json.message).toBe("x");
  });
});

describe("module-style detection", () => {
  it("ignores a locally scoped require when deciding CommonJS", () => {
    expect(
      scanSource("a.js", `function load(require) { return require("x"); }\nfunction f() { throw new Error("x"); }`)
        .moduleKind,
    ).toBe("unknown");
    expect(scanSource("a.js", `const require = (m) => m;\nrequire("x");`).moduleKind).toBe("unknown");
    expect(scanSource("a.js", `const x = require("x");`).moduleKind).toBe("cjs");
  });

  it("treats import.meta, top-level await and createRequire files as ES modules", () => {
    expect(scanSource("a.js", `const u = import.meta.url;`).moduleKind).toBe("esm");
    expect(scanSource("a.js", `await Promise.resolve();`).moduleKind).toBe("esm");
    expect(
      scanSource(
        "a.js",
        `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nrequire("x");`,
      ).moduleKind,
    ).toBe("esm");
  });

  it("generate emits import (not require) in an ES module that uses a local require", async () => {
    fx = fixture({
      "package.json": JSON.stringify({ type: "module" }),
      "src/a.js": `const require = globalThis.makeRequire();\nconst dep = require("dep");\nexport function f() {\n  throw new Error("x");\n}\n`,
      "src/b.js": `const meta = import.meta.url;\nexport const g = () => { throw new Error("y"); };\n`,
    });
    await fx.cli("generate");
    expect(fx.read("src/a.js")).toMatch(/^import \{ identify \} from "@callsign\/runtime";/);
    expect(fx.read("src/b.js")).toMatch(/^import \{ identify \} from "@callsign\/runtime";/);
  });

  it("generate still emits require in real CommonJS files", async () => {
    fx = fixture({ "src/a.js": `const fs = require("fs");\nmodule.exports = () => { throw new Error("x"); };\n` });
    await fx.cli("generate");
    expect(fx.read("src/a.js")).toMatch(/^const \{ identify \} = require\("@callsign\/runtime"\);/);
  });
});
