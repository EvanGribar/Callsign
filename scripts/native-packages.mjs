// Builds the release packages for the native runtime libraries that are not Python (wheel) or Go
// (submodule tag): PHP (Composer dist zip), Ruby (.gem), Java/Kotlin (.jar + .pom) and C# (.nupkg).
//
// PHP and Ruby are pure Node (deterministic zip, tar and gzip, like the Python wheel), so they need
// no toolchain. The JAR is compiled with `javac --release 8` and the NuGet package with
// `dotnet pack`, so those two need a JDK and the .NET SDK. Both are on GitHub's runner images; on a
// machine without them `buildNativePackages` skips them with a notice, unless `requireToolchains`
// is set (it is for a tagged release), in which case a missing toolchain is an error.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { buildZip } from "./python-wheel.mjs";

const lf = (text) => text.replace(/\r\n/g, "\n");
// 1980-01-02: the fixed timestamp RubyGems itself uses for reproducible builds.
const GEM_EPOCH = 315619200;
const GEM_DATE = "1980-01-02 00:00:00.000000000 Z";
const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

export const nativeFilenames = (version) => ({
  php: `callsign-runtime-php-${version}.zip`,
  ruby: `callsign-runtime-${version}.gem`,
  jar: `callsign-runtime-jvm-${version}.jar`,
  pom: `callsign-runtime-jvm-${version}.pom`,
  nupkg: `Callsign.Runtime.${version}.nupkg`,
});

function expectVersion(file, text, re, version) {
  const actual = re.exec(text)?.[1];
  if (actual !== version) throw new Error(`${file} version (${actual}) does not match ${version}`);
}

/** PHP: a Composer dist archive (`composer.json` with the release version, `src/`, LICENSE). */
export function buildPhpZip(repoRoot, version) {
  const dir = join(repoRoot, "runtimes/php");
  const composer = JSON.parse(readFileSync(join(dir, "composer.json"), "utf8"));
  composer.version = version;
  const entries = [
    ["composer.json", Buffer.from(JSON.stringify(composer, null, 2) + "\n")],
    ["LICENSE", Buffer.from(lf(readFileSync(join(repoRoot, "LICENSE"), "utf8")))],
    ["src/callsign.php", Buffer.from(lf(readFileSync(join(dir, "src/callsign.php"), "utf8")))],
  ];
  return buildZip(entries.sort(byName));
}

function tarEntry(name, data, mode = 0o644) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(mode.toString(8).padStart(7, "0") + "\0", 100);
  header.write("0000000\0", 108); // uid
  header.write("0000000\0", 116); // gid
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
  header.write(GEM_EPOCH.toString(8).padStart(11, "0") + "\0", 136);
  header.write("        ", 148); // checksum placeholder
  header.write("0", 156); // regular file
  header.write("ustar\0" + "00", 257);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, pad]);
}
const tar = (entries) => Buffer.concat([...entries.map(([n, d, m]) => tarEntry(n, d, m)), Buffer.alloc(1024)]);
const digest = (algo, data) => createHash(algo).update(data).digest("hex");

/** Ruby: a .gem (outer tar of metadata.gz, data.tar.gz, checksums.yaml.gz), read from the gemspec. */
export function buildGem(repoRoot, version) {
  const dir = join(repoRoot, "runtimes/ruby");
  const spec = lf(readFileSync(join(dir, "callsign-runtime.gemspec"), "utf8"));
  expectVersion("runtimes/ruby/callsign-runtime.gemspec", spec, /spec\.version\s*=\s*"([^"]+)"/, version);
  const rb = lf(readFileSync(join(dir, "lib/callsign.rb"), "utf8"));
  expectVersion("runtimes/ruby/lib/callsign.rb", rb, /^\s*VERSION\s*=\s*"([^"]+)"/m, version);
  const field = (key) => {
    const m = new RegExp(String.raw`spec\.${key}\s*=\s*\[?"([^"]+)"`).exec(spec);
    if (!m) throw new Error(`runtimes/ruby/callsign-runtime.gemspec has no ${key}`);
    return m[1];
  };
  const yamlStr = (s) => (/^[\w][\w .,'/:-]*$/.test(s) && !/^\d+(\.\d+)*$/.test(s) ? s : JSON.stringify(s));
  const rubyReq = field("required_ruby_version").replace(/^>=\s*/, "");
  const metadata = [
    "--- !ruby/object:Gem::Specification",
    `name: ${field("name")}`,
    "version: !ruby/object:Gem::Version",
    `  version: ${version}`,
    "platform: ruby",
    "authors:",
    `- ${field("authors")}`,
    "autorequire:",
    "bindir: bin",
    "cert_chain: []",
    `date: ${GEM_DATE}`,
    "dependencies: []",
    "description:",
    "email:",
    "executables: []",
    "extensions: []",
    "extra_rdoc_files: []",
    "files:",
    "- lib/callsign.rb",
    `homepage: ${field("homepage")}`,
    "licenses:",
    `- ${field("license")}`,
    "metadata: {}",
    "post_install_message:",
    "rdoc_options: []",
    "require_paths:",
    "- lib",
    "required_ruby_version: !ruby/object:Gem::Requirement",
    "  requirements:",
    '  - - ">="',
    "    - !ruby/object:Gem::Version",
    `      version: '${rubyReq}'`,
    "required_rubygems_version: !ruby/object:Gem::Requirement",
    "  requirements:",
    '  - - ">="',
    "    - !ruby/object:Gem::Version",
    "      version: '0'",
    "requirements: []",
    "rubygems_version: 3.0.0",
    "signing_key:",
    "specification_version: 4",
    `summary: ${yamlStr(field("summary"))}`,
    "test_files: []",
    "",
  ].join("\n");
  const metadataGz = gzipSync(Buffer.from(metadata), { level: 9 });
  const dataGz = gzipSync(tar([["lib/callsign.rb", Buffer.from(rb)]]), { level: 9 });
  const sums = (algo) => `  metadata.gz: ${digest(algo, metadataGz)}\n  data.tar.gz: ${digest(algo, dataGz)}\n`;
  const checksumsGz = gzipSync(Buffer.from(`---\nSHA256:\n${sums("sha256")}SHA512:\n${sums("sha512")}`), { level: 9 });
  return tar([
    ["metadata.gz", metadataGz],
    ["data.tar.gz", dataGz],
    ["checksums.yaml.gz", checksumsGz],
  ]);
}

/** The pom Maven needs next to the jar: coordinates and licence, no build section or test dependencies. */
export function buildPom(repoRoot, version) {
  const pom = lf(readFileSync(join(repoRoot, "runtimes/jvm/pom.xml"), "utf8"));
  expectVersion("runtimes/jvm/pom.xml", pom, /<artifactId>callsign-runtime<\/artifactId>\s*<version>([^<]+)<\/version>/, version);
  const pick = (tag) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(pom)?.[1];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">',
    "  <modelVersion>4.0.0</modelVersion>",
    `  <groupId>${pick("groupId")}</groupId>`,
    "  <artifactId>callsign-runtime</artifactId>",
    `  <version>${version}</version>`,
    "  <packaging>jar</packaging>",
    `  <name>${pick("name")}</name>`,
    `  <description>${pick("description")}</description>`,
    `  <url>${pick("url")}</url>`,
    "  <licenses>",
    "    <license>",
    "      <name>MIT</name>",
    "      <url>https://opensource.org/licenses/MIT</url>",
    "    </license>",
    "  </licenses>",
    "</project>",
    "",
  ].join("\n");
}

const sourcesUnder = (dir, ext) =>
  readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? sourcesUnder(join(dir, e.name), ext) : e.name.endsWith(ext) ? [join(dir, e.name)] : []))
    .sort();

/** Java/Kotlin: the library compiled for Java 8, as a deterministic jar. Throws when no JDK is found. */
export function buildJar(repoRoot, version) {
  const src = join(repoRoot, "runtimes/jvm/src/main/java");
  const tmp = mkdtempSync(join(tmpdir(), "callsign-jar-"));
  try {
    execFileSync("javac", ["--release", "8", "-Xlint:-options", "-encoding", "UTF-8", "-d", tmp, ...sourcesUnder(src, ".java")], { stdio: ["ignore", "ignore", "inherit"] });
    const entries = sourcesUnder(tmp, ".class").map((f) => [relative(tmp, f).split("\\").join("/"), readFileSync(f)]);
    entries.push(["META-INF/MANIFEST.MF", Buffer.from(`Manifest-Version: 1.0\r\nImplementation-Title: callsign-runtime\r\nImplementation-Version: ${version}\r\nImplementation-Vendor: Evan Gribar\r\n\r\n`)]);
    entries.push(["META-INF/LICENSE", Buffer.from(lf(readFileSync(join(repoRoot, "LICENSE"), "utf8")))]);
    // The manifest must be the first entry of a jar.
    const manifest = entries.splice(entries.findIndex(([n]) => n === "META-INF/MANIFEST.MF"), 1);
    return buildZip([...manifest, ...entries.sort(byName)]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** C#: `dotnet pack` (deterministic build). Returns the .nupkg bytes. Throws when no .NET SDK is found. */
export function buildNupkg(repoRoot, version) {
  const csproj = lf(readFileSync(join(repoRoot, "runtimes/dotnet/src/Callsign.Runtime/Callsign.Runtime.csproj"), "utf8"));
  expectVersion("Callsign.Runtime.csproj", csproj, /<Version>([^<]+)<\/Version>/, version);
  const tmp = mkdtempSync(join(tmpdir(), "callsign-nupkg-"));
  try {
    const project = join(tmp, "src");
    cpSync(join(repoRoot, "runtimes/dotnet/src/Callsign.Runtime"), project, { recursive: true, filter: (p) => !/[\\/](bin|obj)([\\/]|$)/.test(p) });
    cpSync(join(repoRoot, "LICENSE"), join(project, "LICENSE"));
    execFileSync("dotnet", ["pack", join(project, "Callsign.Runtime.csproj"), "-c", "Release", "-o", join(tmp, "out"), "--nologo", "-v", "q", "-p:ContinuousIntegrationBuild=true", "-p:Deterministic=true"], { stdio: ["ignore", "inherit", "inherit"] });
    return readFileSync(join(tmp, "out", nativeFilenames(version).nupkg));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// A missing tool can exit non-zero without an `error` (a shell on Windows, the macOS javac stub).
const has = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore", shell: process.platform === "win32" }).status === 0;

/**
 * Writes every native package into `out` and returns their file names. Without a JDK or .NET SDK
 * the jar and nupkg are skipped (with a notice) unless `requireToolchains` is set.
 */
export function buildNativePackages(repoRoot, out, version, { requireToolchains = false } = {}) {
  const names = nativeFilenames(version);
  const written = [];
  const put = (name, data) => {
    writeFileSync(join(out, name), data);
    written.push(name);
  };
  put(names.php, buildPhpZip(repoRoot, version));
  put(names.ruby, buildGem(repoRoot, version));
  const toolchain = (label, ok, build) => {
    if (!ok) {
      if (requireToolchains) throw new Error(`${label} is required to build the release packages but was not found`);
      console.warn(`pack-release: skipping ${label} packages (toolchain not found; a tagged release requires it)`);
      return;
    }
    build();
  };
  toolchain("the JDK (javac)", has("javac", ["-version"]), () => {
    put(names.jar, buildJar(repoRoot, version));
    put(names.pom, buildPom(repoRoot, version));
  });
  toolchain("the .NET SDK (dotnet)", has("dotnet", ["--version"]), () => put(names.nupkg, buildNupkg(repoRoot, version)));
  return written;
}
