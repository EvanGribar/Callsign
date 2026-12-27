import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { compareVersions, decidePromotion, promoteBody, promoteTitle } from "../promote.mjs";

const repo = resolve(import.meta.dirname, "../..");
const dirs = [];

const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
case "$1 $2" in
  "api repos/"*)
    case "$2" in
      *contents/.release-please-manifest.json*) printf '{".":"%s"}\\n' "$FAKE_MAIN_VERSION" ;;
      *git/matching-refs/tags/*)
        if [ "\${FAKE_TAG_EXISTS:-0}" = 1 ]; then
          printf '[{"ref":"refs/tags/%s"}]\\n' "\${2##*/}"
        else
          printf '[]\\n'
        fi ;;
      *) echo "unexpected gh api: $*" >&2; exit 1 ;;
    esac ;;
  "pr list"*)
    if [ -n "\${FAKE_OPEN_PR:-}" ]; then printf '[{"number":%s}]\\n' "$FAKE_OPEN_PR"; else printf '[]\\n'; fi ;;
  "pr create"*|"pr edit"*)
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--body-file" ]; then cp "$arg" "$FAKE_GH_BODY"; fi
      prev="$arg"
    done
    if [ "$2" = create ]; then printf 'https://github.com/example/repo/pull/99\\n'; fi ;;
  *) echo "unexpected gh: $*" >&2; exit 1 ;;
esac
`;

function sandbox({ nightlyVersion = "1.0.2", mainVersion = "1.0.1", tagExists = false, openPr = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "promote-"));
  dirs.push(root);
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  for (const file of ["promote.mjs", "release-notes.mjs", "python-wheel.mjs"]) {
    cpSync(join(repo, "scripts", file), join(root, "scripts", file));
  }
  writeFileSync(join(root, ".release-please-manifest.json"), JSON.stringify({ ".": nightlyVersion }));
  cpSync(join(repo, "CHANGELOG.md"), join(root, "CHANGELOG.md"));
  const gh = join(root, "bin/gh");
  writeFileSync(gh, fakeGh);
  chmodSync(gh, 0o755);
  const log = join(root, "gh.log");
  const body = join(root, "body.md");
  writeFileSync(log, "");
  return {
    log,
    body,
    run: () =>
      spawnSync(process.execPath, [join(root, "scripts/promote.mjs")], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(root, "bin")}:${process.env.PATH}`,
          GH_REPO: "example/repo",
          FAKE_GH_LOG: log,
          FAKE_GH_BODY: body,
          FAKE_MAIN_VERSION: mainVersion,
          FAKE_TAG_EXISTS: tagExists ? "1" : "0",
          FAKE_OPEN_PR: openPr,
        },
      }),
  };
}

after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("promotion decision", () => {
  it("builds the title and body", () => {
    assert.equal(promoteTitle("1.0.2"), "Promote 1.0.2 to main");
    const body = promoteBody("1.0.2", "## [1.0.2](url) (2026-12-27)\n\n### Bug Fixes\n\n* fix");
    assert.match(body, /Create a merge commit/);
    assert.match(body, /publishes `v1\.0\.2`/);
    assert.match(body, /release\.yml/);
    assert.match(body, /## \[1\.0\.2\]/);
  });

  it("compares versions numerically", () => {
    assert.equal(compareVersions("1.0.2", "1.0.1"), 1);
    assert.equal(compareVersions("1.0.2", "1.0.2"), 0);
    assert.equal(compareVersions("1.0.2", "1.1.0"), -1);
    assert.equal(compareVersions("1.10.0", "1.9.0"), 1);
  });

  it("skips when main is not behind or the tag exists, and creates or updates otherwise", () => {
    assert.equal(decidePromotion({ nightlyVersion: "1.0.2", mainVersion: "1.0.2", tagged: false }).action, "skip");
    assert.equal(decidePromotion({ nightlyVersion: "1.0.1", mainVersion: "1.0.2", tagged: false }).action, "skip");
    assert.equal(decidePromotion({ nightlyVersion: "1.0.2", mainVersion: "1.0.1", tagged: true }).action, "skip");
    assert.deepEqual(decidePromotion({ nightlyVersion: "1.0.2", mainVersion: "1.0.1", tagged: false }), { action: "create", number: undefined });
    assert.deepEqual(decidePromotion({ nightlyVersion: "1.0.2", mainVersion: "1.0.1", tagged: false, openPrNumber: 42 }), { action: "update", number: 42 });
  });
});

describe("promote script", () => {
  it("does nothing when main already has nightly's version", () => {
    const s = sandbox({ nightlyVersion: "1.0.2", mainVersion: "1.0.2" });
    const r = s.run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Nothing to promote/);
    assert.doesNotMatch(readFileSync(s.log, "utf8"), /pr (create|edit)/);
  });

  it("does nothing when the version is already tagged", () => {
    const s = sandbox({ nightlyVersion: "1.0.2", mainVersion: "1.0.1", tagExists: true });
    const r = s.run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /already tagged/);
    assert.doesNotMatch(readFileSync(s.log, "utf8"), /pr (create|edit)/);
  });

  it("opens a promotion PR with the release notes when none is open", () => {
    const s = sandbox({ nightlyVersion: "1.0.2", mainVersion: "1.0.1" });
    const r = s.run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Opened https:\/\/github\.com\/example\/repo\/pull\/99/);
    assert.match(readFileSync(s.log, "utf8"), /pr create --head nightly --base main --title Promote 1\.0\.2 to main --body-file/);
    const body = readFileSync(s.body, "utf8");
    assert.match(body, /publishes `v1\.0\.2`/);
    assert.match(body, /^## \[1\.0\.2\]/m);
    assert.match(body, /ignore tsconfig files that are not JSON objects/);
    assert.doesNotMatch(body, /## \[1\.0\.1\]/);
  });

  it("updates the open promotion PR's title and body", () => {
    const s = sandbox({ nightlyVersion: "1.0.2", mainVersion: "1.0.1", openPr: "42" });
    const r = s.run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Updated promotion PR #42/);
    const log = readFileSync(s.log, "utf8");
    assert.match(log, /pr edit 42 --title Promote 1\.0\.2 to main --body-file/);
    assert.doesNotMatch(log, /pr create/);
    assert.match(readFileSync(s.body, "utf8"), /^## \[1\.0\.2\]/m);
  });
});
