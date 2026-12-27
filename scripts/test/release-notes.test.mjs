import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { changelogSection } from "../release-notes.mjs";

const repoRoot = resolve(import.meta.dirname, "../..");
const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");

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
