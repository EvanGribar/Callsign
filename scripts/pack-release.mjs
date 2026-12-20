#!/usr/bin/env node
// Builds the release artifacts that GitHub Releases serves instead of the npm registry:
//   release/callsign-cli-<version>.tgz
//   release/callsign-cli-bundle-<version>.mjs (standalone ESM bundle for the GitHub Action)
//   release/callsign-runtime-<version>.tgz
//   release/callsign-install.mjs (installs both, then runs `callsign setup`)
//   release/callsign-{cli,runtime}-<version>.cdx.json (CycloneDX SBOMs, production dependencies)
//   release/SHA256SUMS
// Run `pnpm build` first (`pnpm pack:release` does both).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { rolldown } from "rolldown";
import { productionTree, sbomForPackage } from "./sbom.mjs";
import { buildShrinkwrap, lockfileIntegrity, readManifest } from "./shrinkwrap.mjs";
import { buildPythonWheel, wheelFilename } from "./python-wheel.mjs";
import { validateTarballSourceMaps } from "./tarball-sourcemaps.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const out = join(repoRoot, "release");
const packages = ["runtime", "cli"];

const versions = new Set(
  packages.map((p) => JSON.parse(readFileSync(join(repoRoot, "packages", p, "package.json"), "utf8")).version),
);
if (versions.size !== 1) throw new Error(`Packages must share one version, found ${[...versions].join(", ")}`);
const [version] = versions;

const tag = process.env.RELEASE_TAG;
if (tag && tag !== `v${version}`) throw new Error(`Tag ${tag} does not match package version ${version}`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
// Pin the CLI's dependency versions and hashes inside its tarball (npm honours npm-shrinkwrap.json
// when it installs the tarball). Written only for the duration of `pnpm pack`.
const integrity = lockfileIntegrity(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
const shrinkwraps = [];
for (const p of packages) {
  const dir = join(repoRoot, "packages", p);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const sw = buildShrinkwrap(pkg, productionTree(dir), integrity, readManifest);
  if (sw) {
    const file = join(dir, "npm-shrinkwrap.json");
    writeFileSync(file, JSON.stringify(sw, null, 2) + "\n");
    shrinkwraps.push(file);
  }
}
try {
for (const p of packages) {
  execFileSync("pnpm", ["pack", "--pack-destination", out], {
    cwd: join(repoRoot, "packages", p),
    stdio: ["ignore", "ignore", "inherit"],
    shell: process.platform === "win32",
  });
}
} finally {
  for (const f of shrinkwraps) rmSync(f, { force: true });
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
  });
} finally {
  await bundle.close();
}

// Python runtime wheel (pure Python, deterministic zip).
const pyWheel = wheelFilename(version);
writeFileSync(join(out, pyWheel), buildPythonWheel(repoRoot, version));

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
// SBOMs: what each tarball depends on at runtime, with the lockfile's SHA-512 per dependency.
const sboms = packages.map((p) => {
  const name = `callsign-${p}-${version}.cdx.json`;
  const bom = sbomForPackage(repoRoot, join(repoRoot, "packages", p), join(out, `callsign-${p}-${version}.tgz`));
  writeFileSync(join(out, name), JSON.stringify(bom, null, 2) + "\n");
  return name;
});
const sums = [...files, cliBundle, pyWheel, installer, ...sboms.sort()].map((f) => `${sha(f)}  ${f}`);
writeFileSync(join(out, "SHA256SUMS"), sums.join("\n") + "\n");
console.log(`Callsign ${version}\n${sums.join("\n")}`);
