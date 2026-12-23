import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const read = (p) => readFileSync(join(root, p), "utf8");

describe("native runtime version synchronization", () => {
  const expectedVersion = JSON.parse(read("package.json")).version;

  it("aligns JVM, .NET, Ruby, and Python manifests with root package.json", () => {
    assert.match(read("runtimes/python/pyproject.toml"), new RegExp(`^version\\s*=\\s*"${expectedVersion}"`, "m"));
    assert.match(read("runtimes/python/src/callsign/__init__.py"), new RegExp(`^__version__\\s*=\\s*"${expectedVersion}"`, "m"));
    assert.match(
      read("runtimes/jvm/pom.xml"),
      new RegExp(`<artifactId>callsign-runtime</artifactId>\\r?\\n\\s*<version>${expectedVersion}</version>`),
    );
    assert.match(
      read("runtimes/dotnet/src/Callsign.Runtime/Callsign.Runtime.csproj"),
      new RegExp(`<Version>${expectedVersion}</Version>`),
    );
    assert.match(read("runtimes/ruby/callsign-runtime.gemspec"), new RegExp(`spec\\.version\\s*=\\s*"${expectedVersion}"`));
    assert.match(read("runtimes/ruby/lib/callsign.rb"), new RegExp(`VERSION\\s*=\\s*"${expectedVersion}"`));
  });

  it("rebuilds the release PR even when the release notes do not change", () => {
    // A dependency bump changes the built files, so the pinned release hashes have to be rewritten.
    assert.equal(JSON.parse(read("release-please-config.json"))["always-update"], true);
  });

  it("lists all native runtime version files in release-please-config.json", () => {
    const config = JSON.parse(read("release-please-config.json"));
    const paths = new Set((config.packages?.["."]?.["extra-files"] ?? []).map((entry) => entry.path));
    for (const file of [
      "runtimes/python/pyproject.toml",
      "runtimes/python/src/callsign/__init__.py",
      "runtimes/jvm/pom.xml",
      "runtimes/dotnet/src/Callsign.Runtime/Callsign.Runtime.csproj",
      "runtimes/ruby/callsign-runtime.gemspec",
      "runtimes/ruby/lib/callsign.rb",
    ]) {
      assert.ok(paths.has(file), `release-please-config.json extra-files missing ${file}`);
    }
  });
});
