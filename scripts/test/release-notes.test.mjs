import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  changelogSection,
  formatContributors,
  githubLogin,
  parseAuthors,
  previousReleaseTag,
  releaseContributors,
} from "../release-notes.mjs";

const repoRoot = resolve(import.meta.dirname, "../..");
const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
const tempDirs = [];

after(() => tempDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function git(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
}

function writeReleaseFixtureFiles(dir) {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(join(repoRoot, "scripts/release-notes.mjs"), join(dir, "scripts/release-notes.mjs"));
  cpSync(join(repoRoot, "scripts/python-wheel.mjs"), join(dir, "scripts/python-wheel.mjs"));
  cpSync(join(repoRoot, "CHANGELOG.md"), join(dir, "CHANGELOG.md"));
}

function commitAs(dir, message, name, email) {
  git(dir, ["commit", "-q", "--allow-empty", "-m", message], {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  });
}

function releaseFixture() {
  const dir = mkdtempSync(join(tmpdir(), "release-notes-"));
  tempDirs.push(dir);
  writeReleaseFixtureFiles(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "tag.gpgsign", "false"]);

  commitAs(
    dir,
    "chore: initial release",
    "github-actions[bot]",
    "41898282+github-actions[bot]@users.noreply.github.com",
  );
  git(dir, ["tag", "v1.0.0"]);

  commitAs(dir, "feat: from claude", "Claude", "noreply@anthropic.com");
  commitAs(
    dir,
    "chore: sync release pr",
    "github-actions[bot]",
    "41898282+github-actions[bot]@users.noreply.github.com",
  );
  commitAs(dir, "fix: evan noreply", "Evan Gribar", "100376868+EvanGribar@users.noreply.github.com");
  commitAs(dir, "fix: evan other email", "Evan Gribar", "evan@example.com");
  git(dir, ["tag", "v1.0.1"]);

  commitAs(
    dir,
    "chore(deps): bump",
    "dependabot[bot]",
    "49699333+dependabot[bot]@users.noreply.github.com",
  );
  commitAs(
    dir,
    "chore: sync",
    "github-actions[bot]",
    "41898282+github-actions[bot]@users.noreply.github.com",
  );
  commitAs(dir, "chore: capy", "capy-ai[bot]", "123+capy-ai[bot]@users.noreply.github.com");
  commitAs(
    dir,
    "chore: release please",
    "release-please[bot]",
    "123+release-please[bot]@users.noreply.github.com",
  );
  commitAs(dir, "chore: googleapis release please", "googleapis/release-please", "release-please@google.com");
  commitAs(dir, "fix: alice", "Alice", "alice@example.com");
  commitAs(dir, "fix: evan again", "Evan Gribar", "100376868+EvanGribar@users.noreply.github.com");
  commitAs(dir, "fix: nora", "Nora [Docs] `QA` ``Tools``", "nora@example.com");
  git(dir, ["tag", "v1.0.2"]);
  return dir;
}

function runNotes(dir, tag) {
  return execFileSync(process.execPath, [join(dir, "scripts/release-notes.mjs"), tag], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_REPOSITORY: "" },
  });
}

describe("changelog section extraction", () => {
  it("extracts the 1.0.2 section up to the next release heading", () => {
    const section = changelogSection(changelog, "1.0.2");
    assert.match(section, /^## \[1\.0\.2\]\(https:\/\/github\.com\/EvanGribar\/Callsign\/compare\/v1\.0\.1\.\.\.v1\.0\.2\) \(2026-12-27\)/);
    assert.match(section, /### Bug Fixes/);
    assert.match(section, /ignore tsconfig files that are not JSON objects/);
    assert.match(section, /### Performance Improvements/);
    assert.match(section, /minify the bundled CLI release tarball/);
    assert.doesNotMatch(section, /## \[1\.0\.1\]/);
    assert.doesNotMatch(section, /don't give codes to Callsign's own installer/);
  });

  it("extracts the 1.0.1 section", () => {
    const section = changelogSection(changelog, "1.0.1");
    assert.match(section, /^## \[1\.0\.1\]/);
    assert.match(section, /don't give codes to Callsign's own installer/);
    assert.doesNotMatch(section, /## \[1\.0\.0\]/);
    assert.doesNotMatch(section, /a tested promise that 1\.x releases/);
  });

  it("extracts the 1.0.0 section", () => {
    const section = changelogSection(changelog, "1.0.0");
    assert.match(section, /^## \[1\.0\.0\]/);
    assert.match(section, /### Features/);
    assert.match(section, /a tested promise that 1\.x releases/);
    assert.match(section, /### Bug Fixes/);
    assert.match(section, /stop corrupting Ruby, Python and Kotlin files/);
    assert.doesNotMatch(section, /## \[0\.8\.2\]/);
    assert.doesNotMatch(section, /keep codes through rewrites/);
  });

  it("throws when the version has no section", () => {
    assert.throws(() => changelogSection(changelog, "9.9.9"), /no section for 9\.9\.9/);
  });
});

describe("release contributors helpers", () => {
  it("finds the previous release tag below the target version", () => {
    const tags = ["v1.0.2", "v1.0.1", "v1.0.0", "v0.8.2", "runtimes/go/callsign/v1.0.1"];
    assert.equal(previousReleaseTag(tags, "v1.0.2"), "v1.0.1");
    assert.equal(previousReleaseTag(tags, "v1.0.1"), "v1.0.0");
    assert.equal(previousReleaseTag(tags, "v1.0.0"), "v0.8.2");
    assert.equal(previousReleaseTag(tags, "v0.1.0"), null);
  });

  it("extracts GitHub logins from noreply addresses", () => {
    assert.equal(githubLogin("100376868+EvanGribar@users.noreply.github.com"), "EvanGribar");
    assert.equal(githubLogin("EvanGribar@users.noreply.github.com"), "EvanGribar");
    assert.equal(githubLogin("noreply@anthropic.com"), null);
  });

  it("filters bots, deduplicates authors and sorts deterministically", () => {
    const authors = parseAuthors(
      [
        "Evan Gribar\u0000100376868+EvanGribar@users.noreply.github.com",
        "dependabot[bot]\u000049699333+dependabot[bot]@users.noreply.github.com",
        "github-actions[bot]\u000041898282+github-actions[bot]@users.noreply.github.com",
        "capy-ai[bot]\u0000123+capy-ai[bot]@users.noreply.github.com",
        "release-please[bot]\u0000123+release-please[bot]@users.noreply.github.com",
        "googleapis/release-please\u0000release-please@google.com",
        "Claude\u0000noreply@anthropic.com",
        "Evan Gribar\u0000evan@example.com",
        "alice\u0000alice@users.noreply.github.com",
      ].join("\n"),
    );
    assert.deepEqual(formatContributors(authors), ["@alice", "` Claude `", "@EvanGribar"]);
  });

  it("omits contributors when git history is shallow or unavailable", () => {
    assert.deepEqual(
      releaseContributors("v1.0.2", {
        run: (args) => {
          assert.deepEqual(args, ["rev-parse", "--is-shallow-repository"]);
          return "true\n";
        },
      }),
      [],
    );
    assert.deepEqual(
      releaseContributors("v1.0.2", {
        run: () => {
          throw new Error("not a git repository");
        },
      }),
      [],
    );
  });
});

describe("release notes contributors section", () => {
  let dir;
  before(() => {
    dir = releaseFixture();
  });

  it("lists v1.0.2 contributors with @-mentions and literal names, excluding bots", () => {
    const out = runNotes(dir, "v1.0.2");
    assert.equal(
      out.split("\n## Contributors\n\n")[1],
      "- ` Alice `\n- @EvanGribar\n- ``` Nora [Docs] `QA` ``Tools`` ```\n",
    );
    assert.doesNotMatch(out, /dependabot|github-actions|capy-ai|release-please/);
    assert.match(out, /^## Install\n/);
    assert.match(out, /### Bug Fixes\n\n\* \*\*cli:\*\* ignore tsconfig files that are not JSON objects/);
    assert.equal(runNotes(dir, "v1.0.2"), out, "output must be deterministic");
  });

  it("lists v1.0.1 contributors since v1.0.0", () => {
    const out = runNotes(dir, "v1.0.1");
    assert.match(out, /\n## Contributors\n\n- ` Claude `\n- @EvanGribar\n$/);
    assert.doesNotMatch(out, /github-actions/);
  });

  it("omits the section when there is no previous tag", () => {
    const out = runNotes(dir, "v1.0.0");
    assert.match(out, /### Features/);
    assert.doesNotMatch(out, /## Contributors/);
    assert.doesNotMatch(out, /github-actions/);
  });

  it("omits the section in a shallow checkout", () => {
    const shallow = mkdtempSync(join(tmpdir(), "release-notes-shallow-"));
    tempDirs.push(shallow);
    git(tmpdir(), [
      "clone",
      "--quiet",
      "--depth",
      "1",
      "--branch",
      "v1.0.2",
      pathToFileURL(dir).href,
      shallow,
    ]);
    writeReleaseFixtureFiles(shallow);
    const out = runNotes(shallow, "v1.0.2");
    assert.match(out, /### Bug Fixes/);
    assert.doesNotMatch(out, /## Contributors/);
  });
});
