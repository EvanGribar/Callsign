import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A copy of the action with a chosen pin, a fake tarball folder and an empty workspace. */
function sandbox(pinLine) {
  const root = mkdtempSync(join(tmpdir(), "callsign-action-"));
  dirs.push(root);
  mkdirSync(join(root, "action"), { recursive: true });
  mkdirSync(join(root, "skills/callsign-setup"), { recursive: true });
  mkdirSync(join(root, "tarballs"));
  mkdirSync(join(root, "work"));
  cpSync(join(repo, "action/run.mjs"), join(root, "action/run.mjs"));
  cpSync(join(repo, "action/lib.mjs"), join(root, "action/lib.mjs"));
  writeFileSync(join(root, "skills/callsign-setup/SKILL.md"), pinLine ?? "no pin here\n");
  writeFileSync(join(root, "tarballs/callsign-cli-1.0.0.tgz"), "not really a tarball");
  return root;
}
const run = (root, extra = {}) =>
  spawnSync(process.execPath, [join(root, "action/run.mjs")], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_WORKSPACE: join(root, "work"), RUNNER_TEMP: join(root, "tmp"), CALLSIGN_ACTION_TARBALL_DIR: join(root, "tarballs"), ...extra },
  });
const pin = (sha) => `| cli | https://example.com/v1.0.0/callsign-cli-1.0.0.tgz | \`${sha}\` |\n`;

describe("GitHub Action", () => {
  it("refuses a tarball whose SHA-256 differs from the pin, before installing anything", () => {
    const r = run(sandbox(pin("0".repeat(64))));
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /expected 0{64}\. Not installing it/);
  });

  it("refuses a ref that has no pinned release", () => {
    const r = run(sandbox());
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /no pinned CLI release/);
  });

  it("declares every input the script reads", () => {
    const yml = readFileSync(join(repo, "action.yml"), "utf8");
    const script = readFileSync(join(repo, "action/run.mjs"), "utf8");
    for (const [, name] of script.matchAll(/INPUT_([A-Z_]+)/g)) {
      assert.ok(yml.includes(`INPUT_${name}:`), `action.yml does not pass INPUT_${name}`);
    }
  });
});
