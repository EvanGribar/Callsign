#!/usr/bin/env node
// Builds the release artifacts for GitHub Releases (and the exact tarballs published to npm):
//   release/callsign-cli-<version>.tgz
//   release/callsign-cli-bundle-<version>.mjs (standalone ESM bundle for the GitHub Action)
//   release/callsign-runtime-<version>.tgz
//   release/callsign_runtime-<version>-py3-none-any.whl
//   release/callsign-runtime-php-<version>.zip (Composer dist), callsign-runtime-<version>.gem (Ruby),
//   release/callsign-runtime-jvm-<version>.jar + .pom (Java/Kotlin), release/Callsign.Runtime.<version>.nupkg (C#)
//   release/callsign-install.mjs (installs both, then runs `callsign setup`)
//   release/callsign-{cli,runtime}-<version>.cdx.json (CycloneDX SBOMs, production dependencies)
//   release/callsign_runtime-<version>-py3-none-any.cdx.json (CycloneDX SBOM, Python wheel)
//   release/SHA256SUMS
// Run `pnpm build` first (`pnpm pack:release` does both).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rolldown } from "rolldown";
import { bundleCli, collectThirdPartyLicenses, stripRuntimeDependencies } from "./bundle-cli.mjs";
import { productionTree, sbomForPackage, sbomForPythonWheel } from "./sbom.mjs";
import { buildPythonWheel, wheelFilename } from "./python-wheel.mjs";
import { buildNativePackages } from "./native-packages.mjs";
import { validateTarballSourceMaps } from "./tarball-sourcemaps.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const out = join(repoRoot, "release");
const packages = ["runtime", "cli"];
const LICENSE_NOTICE_FILE = "THIRD-PARTY-LICENSES.txt";

const versions = new Set(
  packages.map((p) => JSON.parse(readFileSync(join(repoRoot, "packages", p, "package.json"), "utf8")).version),
);
if (versions.size !== 1) throw new Error(`Packages must share one version, found ${[...versions].join(", ")}`);
const [version] = versions;

const tag = process.env.RELEASE_TAG;
if (tag && tag !== `v${version}`) throw new Error(`Tag ${tag} does not match package version ${version}`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out);

// Capture the workspace production dependency trees before bundling/stripping @callsign-dev/cli's
// manifest so the CycloneDX SBOM and third-party license notices record every bundled package.
const depTrees = Object.fromEntries(packages.map((p) => [p, productionTree(join(repoRoot, "packages", p))]));

const cliDir = join(repoRoot, "packages", "cli");
const cliPkgPath = join(cliDir, "package.json");
const cliDistPath = join(cliDir, "dist");
const cliLicensePath = join(cliDir, LICENSE_NOTICE_FILE);
const originalCliPkgText = readFileSync(cliPkgPath, "utf8");
const stageRoot = mkdtempSync(join(tmpdir(), "callsign-pack-cli-"));
const distBackupPath = join(stageRoot, "dist-backup");
const bundledDistPath = join(stageRoot, "dist-bundled");
let distReplaced = false;

try {
  // Bundle @callsign-dev/cli runtime dependencies into dist/ and strip `dependencies` from the packed
  // manifest so direct tarball installs are self-contained and offline-capable.
  await bundleCli(cliDir, bundledDistPath);
  cpSync(cliDistPath, distBackupPath, { recursive: true });
  rmSync(cliDistPath, { recursive: true, force: true });
  cpSync(bundledDistPath, cliDistPath, { recursive: true });
  distReplaced = true;

  writeFileSync(cliLicensePath, collectThirdPartyLicenses(depTrees.cli));
  const strippedCliPkg = stripRuntimeDependencies(JSON.parse(originalCliPkgText), [LICENSE_NOTICE_FILE]);
  writeFileSync(cliPkgPath, JSON.stringify(strippedCliPkg, null, 2) + "\n");

  for (const p of packages) {
    execFileSync("pnpm", ["pack", "--pack-destination", out], {
      cwd: join(repoRoot, "packages", p),
      stdio: ["ignore", "ignore", "inherit"],
      shell: process.platform === "win32",
    });
    const scopedName = `callsign-dev-${p}-${version}.tgz`;
    const canonicalName = `callsign-${p}-${version}.tgz`;
    if (existsSync(join(out, scopedName)) && !existsSync(join(out, canonicalName))) {
      renameSync(join(out, scopedName), join(out, canonicalName));
    }
  }
} finally {
  writeFileSync(cliPkgPath, originalCliPkgText);
  rmSync(cliLicensePath, { force: true });
  if (distReplaced) {
    rmSync(cliDistPath, { recursive: true, force: true });
    cpSync(distBackupPath, cliDistPath, { recursive: true });
  }
  rmSync(stageRoot, { recursive: true, force: true });
}

const files = readdirSync(out).filter((f) => f.endsWith(".tgz")).sort();
const expected = packages.map((p) => `callsign-${p}-${version}.tgz`).sort();
if (JSON.stringify(files) !== JSON.stringify(expected)) {
  throw new Error(`Expected ${expected.join(", ")}, got ${files.join(", ")}`);
}
for (const f of files) validateTarballSourceMaps(join(out, f));
const sha = (f) => createHash("sha256").update(readFileSync(join(out, f))).digest("hex");

// Standalone CLI bundle for the native node24 GitHub Action (inlines VERSION and pure-JS deps).
const cliBundle = `callsign-cli-bundle-${version}.mjs`;
const bundle = await rolldown({
  input: join(repoRoot, "packages/cli/dist/bin.js"),
  platform: "node",
  transform: {
    define: {
      __CALLSIGN_VERSION__: JSON.stringify(version),
    },
  },
});
try {
  await bundle.write({
    file: join(out, cliBundle),
    format: "esm",
    codeSplitting: false,
    minify: true,
  });
} finally {
  await bundle.close();
}

// Python runtime wheel (pure Python, deterministic zip).
const pyWheel = wheelFilename(version);
writeFileSync(join(out, pyWheel), buildPythonWheel(repoRoot, version));

// Native runtime packages (PHP zip, Ruby gem, JVM jar + pom, NuGet package). A tagged release must
// have a JDK and the .NET SDK; a local build without them skips those two with a notice.
const nativePackages = buildNativePackages(repoRoot, out, version, { requireToolchains: Boolean(tag) });

// The one-command installer: the template with this release's version, URL and artifact hashes.
const repo = process.env.GITHUB_REPOSITORY || "EvanGribar/Callsign";
const installer = "callsign-install.mjs";
writeFileSync(
  join(out, installer),
  readFileSync(join(repoRoot, "scripts/install-template.mjs"), "utf8")
    .replaceAll("__VERSION__", version)
    .replaceAll("__BASE__", `https://github.com/${repo}/releases/download/v${version}`)
    .replaceAll("__RUNTIME_SHA__", sha(`callsign-runtime-${version}.tgz`))
    .replaceAll("__CLI_SHA__", sha(`callsign-cli-${version}.tgz`))
    .replaceAll("__PYTHON_WHEEL__", pyWheel)
    .replaceAll("__PYTHON_WHEEL_SHA__", sha(pyWheel)),
);
// SBOMs: what each package depends on at runtime (including bundled CLI dependencies), with hashes for every artifact and dependency.
const sboms = packages.map((p) => {
  const name = `callsign-${p}-${version}.cdx.json`;
  const bom = sbomForPackage(repoRoot, join(repoRoot, "packages", p), join(out, `callsign-${p}-${version}.tgz`), depTrees[p]);
  writeFileSync(join(out, name), JSON.stringify(bom, null, 2) + "\n");
  return name;
});
const pySbom = pyWheel.replace(/\.whl$/, ".cdx.json");
writeFileSync(join(out, pySbom), JSON.stringify(sbomForPythonWheel(repoRoot, join(out, pyWheel)), null, 2) + "\n");
sboms.push(pySbom);
const sums = [...files, cliBundle, pyWheel, ...nativePackages.sort(), installer, ...sboms.sort()].map((f) => `${sha(f)}  ${f}`);
writeFileSync(join(out, "SHA256SUMS"), sums.join("\n") + "\n");
console.log(`Callsign ${version}\n${sums.join("\n")}`);
