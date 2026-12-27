import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const SRC = `export function a() {\n  throw new Error("boom");\n}\n`;
const IDENTIFIED = `import { identify } from "@callsign/runtime";\nexport function a() {\n  throw identify(new Error("boom"), "APP-12345678");\n}\n`;
const EMPTY_REGISTRY = JSON.stringify({ schemaVersion: 1, namespace: "APP", errors: {} });

describe("filesystem errors", () => {
  it("reports a clean error when --sarif-file is a directory", async () => {
    fx = fixture({ "src/a.ts": SRC, "reports/keep": "" });
    const r = await fx.cli("check", "--sarif-file", "reports", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("usage");
    expect(r.json.error.message).toMatch(/^Cannot write reports: /);
    expect(r.json.error.hint).toContain("permission");
  });

  it("reports a clean error when manifest --out is a directory", async () => {
    fx = fixture({ "reports/keep": "" });
    const r = await fx.cli("manifest", "--release", "1.0.0", "--out", "reports", "--json");
    expect(r.code).toBe(2);
    expect(r.json.error.type).toBe("usage");
    expect(r.json.error.message).toMatch(/^Cannot write reports: /);
  });

  it.skipIf(process.platform === "win32")("reports a clean error when --sarif-file cannot be written", async () => {
    fx = fixture({ "src/a.ts": SRC, "ro/keep": "" });
    const ro = join(fx.root, "ro");
    chmodSync(ro, 0o555);
    try {
      const r = await fx.cli("check", "--sarif-file", "ro/out.sarif", "--json");
      expect(r.code).toBe(2);
      expect(r.json.error.type).toBe("usage");
      expect(r.json.error.message).toBe("Cannot write ro/out.sarif: permission denied");
    } finally {
      chmodSync(ro, 0o755);
    }
  });

  it.skipIf(process.platform === "win32")("reports a clean error when generate cannot write a source file", async () => {
    fx = fixture({ "src/a.ts": SRC });
    const src = join(fx.root, "src");
    chmodSync(src, 0o555);
    try {
      for (const args of [["generate", "--json"], ["check", "--fix", "--json"], ["doctor", "--fix", "--json"]]) {
        const r = await fx.cli(...args);
        expect(r.code, args.join(" ")).toBe(2);
        expect(r.json.error.type, args.join(" ")).toBe("usage");
        expect(r.json.error.message, args.join(" ")).toMatch(/^Cannot write .*src\/a\.ts: permission denied$/);
      }
    } finally {
      chmodSync(src, 0o755);
    }
  });

  it.skipIf(process.platform === "win32")("reports a clean error when generate cannot write the registry", async () => {
    fx = fixture({ "src/a.ts": IDENTIFIED, ".callsign/errors.json": EMPTY_REGISTRY });
    const dir = join(fx.root, ".callsign");
    chmodSync(dir, 0o555);
    try {
      for (const args of [["generate", "--json"], ["check", "--fix", "--json"], ["doctor", "--fix", "--json"]]) {
        const r = await fx.cli(...args);
        expect(r.code, args.join(" ")).toBe(2);
        expect(r.json.error.type, args.join(" ")).toBe("usage");
        expect(r.json.error.message, args.join(" ")).toMatch(/^Cannot write .*\.callsign\/errors\.json: permission denied$/);
      }
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  it.skipIf(process.platform === "win32")("reports a clean error when --cwd is unreadable", async () => {
    fx = fixture({ "src/a.ts": SRC });
    const locked = join(fx.root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const r = await fx.cli("--cwd", locked, "check", "--json");
      expect(r.code).toBe(2);
      expect(r.json.error.type).toBe("usage");
      expect(r.json.error.message).toBe(`Cannot access ${locked}: permission denied`);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it.skipIf(process.platform === "win32")("doctor reports an unreadable .github/workflows instead of crashing", async () => {
    fx = fixture({ ".github/workflows/ci.yml": "run: callsign check\n" });
    const workflows = join(fx.root, ".github/workflows");
    chmodSync(workflows, 0o000);
    try {
      const r = await fx.cli("doctor", "--json");
      expect(r.code).toBe(0);
      const ci = r.json.checks.find((c: any) => c.id === "ci");
      expect(ci).toMatchObject({
        status: "warn",
        message: "Cannot read CI configuration: .github/workflows",
        details: [".github/workflows: permission denied"],
        fix: { action: "add-ci-check", autoFixable: false },
      });
      expect(ci.fix.instructions).toContain("Make .github/workflows readable");
    } finally {
      chmodSync(workflows, 0o755);
    }
  });
});
