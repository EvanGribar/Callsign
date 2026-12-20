import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

const repo = resolve(import.meta.dirname, "../..");
const dirs = [];

/** A copy of just what scripts/pinned-release.mjs reads, so tests can tamper with it. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "pinned-release-"));
  dirs.push(root);
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "packages/cli"), { recursive: true });
  mkdirSync(join(root, "skills/callsign-setup"), { recursive: true });
  cpSync(join(repo, "scripts/pinned-release.mjs"), join(root, "scripts/pinned-release.mjs"));
  cpSync(join(repo, "packages/cli/package.json"), join(root, "packages/cli/package.json"));
  cpSync(join(repo, "skills/callsign-setup/SKILL.md"), join(root, "skills/callsign-setup/SKILL.md"));
  return root;
}
const run = (root, ...args) =>
  spawnSync(process.execPath, [join(root, "scripts/pinned-release.mjs"), ...args], { encoding: "utf8" });
const skill = (root) => join(root, "skills/callsign-setup/SKILL.md");
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("pinned release in the setup skill", () => {
  it("passes in the repository", () => {
    const r = run(sandbox());
    assert.equal(r.status, 0, r.stderr);
  });

  it("fails when the pinned version is not the package version", () => {
    const root = sandbox();
    writeFileSync(
      skill(root),
      readFileSync(skill(root), "utf8").replace(/Pinned release: \*\*v[^*]+\*\*/, "Pinned release: **v9.9.9**"),
    );
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /pins v9\.9\.9/);
  });

  it("fails on a malformed hash and on a URL for another version", () => {
    const root = sandbox();
    const text = readFileSync(skill(root), "utf8");
    writeFileSync(skill(root), text.replace(/`[0-9a-f]{64}`/, "`abc`"));
    assert.match(run(root).stderr, /no runtime row|no cli row/);
    writeFileSync(
      skill(root),
      text.replace(/releases\/download\/v[\d.]+\/callsign-cli/, "releases/download/v0.0.1/callsign-cli"),
    );
    assert.match(run(root).stderr, /cli URL is/);
  });

  it("--built fails when the hashes differ from the tarballs just built, and passes when equal", () => {
    const root = sandbox();
    const text = readFileSync(skill(root), "utf8");
    const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
    const sha = (k) => new RegExp(`\\| ${k} \\| \\S+ \\| \`([0-9a-f]{64})\``).exec(text)?.[1];
    mkdirSync(join(root, "built"));
    // Optional rows (cli-bundle, installer, python) exist from the releases that first shipped them; the built SHA256SUMS then lists them too.
    const installer = sha("installer") ? `${sha("installer")}  callsign-install.mjs\n` : "";
    const python = sha("python") ? `${sha("python")}  callsign_runtime-${version}-py3-none-any.whl\n` : "";
    const bundle = sha("cli-bundle") ? `${sha("cli-bundle")}  callsign-cli-bundle-${version}.mjs\n` : "";
    const sums = (cli, runtime) =>
      `${cli}  callsign-cli-${version}.tgz\n${runtime}  callsign-runtime-${version}.tgz\n${bundle}${installer}${python}`;
    writeFileSync(join(root, "built/SHA256SUMS"), sums("0".repeat(64), sha("runtime")));
    const bad = run(root, "--built", join(root, "built"));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /cli SHA-256/);
    writeFileSync(join(root, "built/SHA256SUMS"), sums(sha("cli"), sha("runtime")));
    assert.equal(run(root, "--built", join(root, "built")).status, 0);
  });

  it("--write pins the built tarballs, and never takes a leftover release folder", () => {
    const root = sandbox();
    const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
    mkdirSync(join(root, "built"));
    mkdirSync(join(root, "release"));
    writeFileSync(
      join(root, "release/SHA256SUMS"),
      `${"1".repeat(64)}  callsign-cli-${version}.tgz\n${"2".repeat(64)}  callsign-runtime-${version}.tgz\n`,
    );
    const before = readFileSync(skill(root), "utf8");
    assert.equal(run(root, "--write").status, 0);
    assert.equal(readFileSync(skill(root), "utf8"), before, "a stale ./release must not change the pin");
    writeFileSync(
      join(root, "built/SHA256SUMS"),
      `${"a".repeat(64)}  callsign-cli-${version}.tgz\n${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"c".repeat(64)}  callsign-install.mjs\n`,
    );
    assert.equal(run(root, "--write", "--built", join(root, "built")).status, 0);
    assert.match(readFileSync(skill(root), "utf8"), new RegExp(`\\| cli \\| \\S+ \\| \`${"a".repeat(64)}\``));
    assert.match(readFileSync(skill(root), "utf8"), new RegExp(`\\| installer \\| \\S+ \\| \`${"c".repeat(64)}\``));
    assert.equal(run(root, "--built", join(root, "built")).status, 0);
  });

  for (const [name, eol] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ]) {
    it(`checks and rewrites a ${name} checkout, keeping its line endings`, () => {
      const root = sandbox();
      const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
      const asEol = (t) => t.replace(/\r\n/g, "\n").replace(/\n/g, eol);
      writeFileSync(skill(root), asEol(readFileSync(skill(root), "utf8")));
      assert.equal(run(root).status, 0, "a checkout with this line ending must pass the check");
      // --write over the same pin changes nothing, not even the line endings.
      const before = readFileSync(skill(root), "utf8");
      assert.equal(run(root, "--write").status, 0);
      assert.equal(readFileSync(skill(root), "utf8"), before);
      // --write with new hashes changes the pin and leaves every line ending as it was.
      mkdirSync(join(root, "built"));
      writeFileSync(
        join(root, "built/SHA256SUMS"),
        `${"a".repeat(64)}  callsign-cli-${version}.tgz\n${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"c".repeat(64)}  callsign-install.mjs\n`,
      );
      assert.equal(run(root, "--write", "--built", join(root, "built")).status, 0);
      const after = readFileSync(skill(root), "utf8");
      assert.match(after, new RegExp(`\\| cli \\| \\S+ \\| \`${"a".repeat(64)}\``));
      assert.equal(after.replace(/\r\n/g, "\n").replace(/\n/g, eol), after, "mixed line endings after --write");
      assert.equal(after.includes("\r\n"), eol === "\r\n");
      assert.equal(run(root, "--built", join(root, "built")).status, 0);
    });
  }

  it("supports the optional cli-bundle row when present in SHA256SUMS", () => {
    const root = sandbox();
    const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
    mkdirSync(join(root, "built"));
    writeFileSync(
      join(root, "built/SHA256SUMS"),
      `${"a".repeat(64)}  callsign-cli-${version}.tgz\n${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"e".repeat(64)}  callsign-cli-bundle-${version}.mjs\n${"c".repeat(64)}  callsign-install.mjs\n`,
    );
    assert.equal(run(root, "--write", "--built", join(root, "built")).status, 0);
    assert.match(
      readFileSync(skill(root), "utf8"),
      new RegExp(`\\| cli-bundle \\| \\S+callsign-cli-bundle-${version}\\.mjs \\| \`${"e".repeat(64)}\``),
    );
    assert.equal(run(root, "--built", join(root, "built")).status, 0);

    // Mismatched cli-bundle hash must fail --built.
    writeFileSync(
      join(root, "built/SHA256SUMS"),
      `${"a".repeat(64)}  callsign-cli-${version}.tgz\n${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"f".repeat(64)}  callsign-cli-bundle-${version}.mjs\n${"c".repeat(64)}  callsign-install.mjs\n`,
    );
    const bad = run(root, "--built", join(root, "built"));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /cli-bundle SHA-256/);
  });

  it("supports the optional python wheel row when present in SHA256SUMS", () => {
    const root = sandbox();
    const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
    mkdirSync(join(root, "built"));
    writeFileSync(
      join(root, "built/SHA256SUMS"),
      `${"a".repeat(64)}  callsign-cli-${version}.tgz\n${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"c".repeat(64)}  callsign-install.mjs\n${"d".repeat(64)}  callsign_runtime-${version}-py3-none-any.whl\n`,
    );
    assert.equal(run(root, "--write", "--built", join(root, "built")).status, 0);
    assert.match(
      readFileSync(skill(root), "utf8"),
      new RegExp(`\\| python \\| \\S+callsign_runtime-${version}-py3-none-any\\.whl \\| \`${"d".repeat(64)}\``),
    );
    assert.equal(run(root, "--built", join(root, "built")).status, 0);
  });

  it("drops stale optional rows when --write --built omits them, and still fails on missing required rows", () => {
    const root = sandbox();
    const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
    mkdirSync(join(root, "built"));
    // First pin a release that includes the optional python wheel row.
    writeFileSync(
      join(root, "built/SHA256SUMS"),
      `${"a".repeat(64)}  callsign-cli-${version}.tgz\n${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"c".repeat(64)}  callsign-install.mjs\n${"d".repeat(64)}  callsign_runtime-${version}-py3-none-any.whl\n`,
    );
    assert.equal(run(root, "--write", "--built", join(root, "built")).status, 0);
    assert.match(readFileSync(skill(root), "utf8"), /\| python \|/);

    // Rewriting with SHA256SUMS that omits the wheel must drop the stale python row so --built succeeds.
    writeFileSync(
      join(root, "built/SHA256SUMS"),
      `${"a".repeat(64)}  callsign-cli-${version}.tgz\n${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"c".repeat(64)}  callsign-install.mjs\n`,
    );
    assert.equal(run(root, "--write", "--built", join(root, "built")).status, 0);
    assert.doesNotMatch(readFileSync(skill(root), "utf8"), /\| python \|/);
    assert.equal(run(root, "--built", join(root, "built")).status, 0);

    // Omitting a required artifact must still fail --write --built.
    writeFileSync(
      join(root, "built/SHA256SUMS"),
      `${"b".repeat(64)}  callsign-runtime-${version}.tgz\n${"c".repeat(64)}  callsign-install.mjs\n`,
    );
    const missing = run(root, "--write", "--built", join(root, "built"));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, new RegExp(`no SHA-256 for callsign-cli-${version}\\.tgz`));
  });
});
