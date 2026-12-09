#!/usr/bin/env node
// Builds the release artifacts that GitHub Releases serves instead of the npm registry:
//   release/callsign-cli-<version>.tgz
//   release/callsign-runtime-<version>.tgz
//   release/callsign-install.mjs (installs both, then runs `callsign setup`)
//   release/SHA256SUMS
// Run `pnpm build` first (`pnpm pack:release` does both).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
for (const p of packages) {
  execFileSync("pnpm", ["pack", "--pack-destination", out], {
    cwd: join(repoRoot, "packages", p),
    stdio: ["ignore", "ignore", "inherit"],
    shell: process.platform === "win32",
  });
}

const files = readdirSync(out).filter((f) => f.endsWith(".tgz")).sort();
const expected = packages.map((p) => `callsign-${p}-${version}.tgz`).sort();
if (JSON.stringify(files) !== JSON.stringify(expected)) {
  throw new Error(`Expected ${expected.join(", ")}, got ${files.join(", ")}`);
}
const sha = (f) => createHash("sha256").update(readFileSync(join(out, f))).digest("hex");

// The one-command installer: the template with this release's version, URL and tarball hashes.
const repo = process.env.GITHUB_REPOSITORY || "EvanGribar/Callsign";
const installer = "callsign-install.mjs";
writeFileSync(
  join(out, installer),
  readFileSync(join(repoRoot, "scripts/install-template.mjs"), "utf8")
    .replaceAll("__VERSION__", version)
    .replaceAll("__BASE__", `https://github.com/${repo}/releases/download/v${version}`)
    .replaceAll("__RUNTIME_SHA__", sha(`callsign-runtime-${version}.tgz`))
    .replaceAll("__CLI_SHA__", sha(`callsign-cli-${version}.tgz`)),
);
const sums = [...files, installer].map((f) => `${sha(f)}  ${f}`);
writeFileSync(join(out, "SHA256SUMS"), sums.join("\n") + "\n");
console.log(`Callsign ${version}\n${sums.join("\n")}`);
