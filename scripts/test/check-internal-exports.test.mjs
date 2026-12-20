import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkInternalExports } from "../check-internal-exports.mjs";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT_PATH = fileURLToPath(new URL("../check-internal-exports.mjs", import.meta.url));

function withFixture(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "callsign-export-guard-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("check-internal-exports", () => {
  it("reports unimported internal value exports and exits 1 via CLI", () => {
    withFixture(
      {
        "packages/cli/package.json": JSON.stringify({
          exports: { ".": { default: "./dist/index.js", types: "./dist/index.d.ts" } },
        }),
        "packages/cli/src/index.ts": `export { usedHelper } from "./helper.js";\n`,
        "packages/cli/src/helper.ts": [
          "export function usedHelper() { return 1; }",
          "export const leakedConst = 42;",
          "export function leakedFn() { return leakedConst; }",
          "export class LeakedClass {}",
        ].join("\n"),
      },
      (dir) => {
        const { problems } = checkInternalExports(dir);
        assert.deepEqual(
          problems.map((p) => `${p.file}:${p.name}`),
          [
            "packages/cli/src/helper.ts:leakedConst",
            "packages/cli/src/helper.ts:leakedFn",
            "packages/cli/src/helper.ts:LeakedClass",
          ],
        );

        let exitCode = 0;
        let stderr = "";
        try {
          execFileSync(process.execPath, [SCRIPT_PATH, "--root", dir], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (err) {
          exitCode = err.status;
          stderr = err.stderr;
        }
        assert.equal(exitCode, 1);
        assert.match(stderr, /packages\/cli\/src\/helper\.ts:2: unimported internal value export "leakedConst"/);
        assert.match(stderr, /packages\/cli\/src\/helper\.ts:3: unimported internal value export "leakedFn"/);
        assert.match(stderr, /packages\/cli\/src\/helper\.ts:4: unimported internal value export "LeakedClass"/);
      },
    );
  });

  it("ignores type-only exports including export type { Class }", () => {
    withFixture(
      {
        "packages/cli/package.json": JSON.stringify({
          exports: { ".": "./dist/index.js" },
        }),
        "packages/cli/src/index.ts": `export { makeThing } from "./internal.js";\n`,
        "packages/cli/src/internal.ts": [
          "export type ExposureLevel = 'report' | 'strict';",
          "export interface Plan { kind: 'plan'; }",
          "interface LocalOnlyInterface { x: number; }",
          "export { LocalOnlyInterface };",
          "class InternalClass { value = 1; }",
          "export type { InternalClass };",
          "export function makeThing(): InternalClass { return new InternalClass(); }",
        ].join("\n"),
      },
      (dir) => {
        const { checkedFiles, problems } = checkInternalExports(dir);
        assert.equal(checkedFiles, 1);
        assert.deepEqual(problems, []);
      },
    );
  });

  it("excludes public entrypoints declared in exports and bin", () => {
    withFixture(
      {
        "packages/cli/package.json": JSON.stringify({
          bin: { callsign: "./dist/bin.js" },
          exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
        }),
        "packages/cli/src/index.ts": `export const publicApi = 1;\n`,
        "packages/cli/src/bin.ts": `export const cliMain = 2;\n`,
        "packages/runtime/package.json": JSON.stringify({
          exports: {
            ".": { import: { default: "./dist/esm/index.js" }, require: { default: "./dist/cjs/index.js" } },
            "./http": { default: { default: "./dist/esm/http.js" } },
          },
        }),
        "packages/runtime/src/index.ts": `export function identify() {}\n`,
        "packages/runtime/src/http.ts": `export function toProblemDetails() {}\n`,
        "packages/runtime/src/adapter.ts": `export function unusedInternal() {}\n`,
      },
      (dir) => {
        const { checkedFiles, problems } = checkInternalExports(dir);
        assert.equal(checkedFiles, 1);
        assert.deepEqual(
          problems.map((p) => `${p.file}:${p.name}`),
          ["packages/runtime/src/adapter.ts:unusedInternal"],
        );
      },
    );
  });

  it("counts dynamic import() references in tests without masking unimported siblings", () => {
    withFixture(
      {
        "packages/cli/package.json": JSON.stringify({
          exports: { ".": "./dist/index.js" },
        }),
        "packages/cli/src/index.ts": `export {};\n`,
        "packages/cli/src/annotate.ts": [
          "export function locate() { return 1; }",
          "export function cleanLabel() { return ''; }",
        ].join("\n"),
        "packages/cli/test/annotate.test.ts": [
          "async function run() {",
          "  const { locate } = await import('../src/annotate.js');",
          "  return locate();",
          "}",
          "void run();",
        ].join("\n"),
      },
      (dir) => {
        const { problems } = checkInternalExports(dir);
        assert.deepEqual(
          problems.map((p) => `${p.file}:${p.name}`),
          ["packages/cli/src/annotate.ts:cleanLabel"],
        );
      },
    );
  });

  it("passes on the Callsign repository with zero violations", () => {
    const { checkedFiles, problems } = checkInternalExports(REPO_ROOT);
    assert.ok(checkedFiles > 0);
    assert.deepEqual(problems, []);
    const out = execFileSync(process.execPath, [SCRIPT_PATH], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.match(out, /check-internal-exports: \d+ internal modules ok/);
  });
});
