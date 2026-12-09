#!/usr/bin/env node
// Callsign __VERSION__ installer. Callsign is not on the npm registry: this script installs the two
// packages from this release's GitHub tarballs and then runs `callsign setup`.
//
//   node callsign-install.mjs [--namespace APP] [--ci none] [--no-agents] [--no-setup]
//
// Run it in the project folder (where package.json is). It
//   1. downloads both tarballs and checks them against the SHA-256 hashes written below,
//   2. installs them by their release URLs with your package manager (npm, pnpm, yarn or bun,
//      from the lockfile), so package.json and the lockfile pin the exact release,
//   3. runs `callsign setup` with the arguments you gave, which writes the config, assigns codes,
//      adds the CI check and the agent instructions, and prints what is left.
// It changes nothing outside the project except a temporary folder. Hashes of the files it
// downloads are the only thing it trusts, so it works the same on any network.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const VERSION = "__VERSION__";
const BASE = process.env.CALLSIGN_RELEASE_BASE_URL?.replace(/\/+$/, "") || "__BASE__";
const FILES = {
  runtime: { name: `callsign-runtime-${VERSION}.tgz`, sha256: "__RUNTIME_SHA__" },
  cli: { name: `callsign-cli-${VERSION}.tgz`, sha256: "__CLI_SHA__" },
};

const fail = (msg) => {
  console.error(`callsign-install: ${msg}`);
  process.exit(1);
};
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) fail(`Node.js 22.12 or newer is required (this is ${process.versions.node}).`);

const args = process.argv.slice(2);
const noSetup = args.includes("--no-setup");
const setupArgs = args.filter((a) => a !== "--no-setup");
if (setupArgs.some((a) => a === "-h" || a === "--help")) {
  console.log("Usage: node callsign-install.mjs [--namespace APP] [--ci none] [--no-agents] [--no-setup]");
  process.exit(0);
}

const project = process.cwd();
if (!existsSync(join(project, "package.json"))) fail("no package.json here. Run this in the project folder.");

// 1. Download and verify.
const scratch = mkdtempSync(join(tmpdir(), "callsign-install-"));
try {
  for (const f of Object.values(FILES)) {
    const res = await fetch(`${BASE}/${f.name}`);
    if (!res.ok) fail(`${BASE}/${f.name} answered ${res.status}`);
    const sha = createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
    if (sha !== f.sha256) fail(`${f.name} does not match its SHA-256 (got ${sha}). Nothing was installed.`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`Verified Callsign ${VERSION} (SHA-256).`);

// 2. Install with the project's package manager.
const pm = detectPackageManager(project);
const urls = { runtime: `${BASE}/${FILES.runtime.name}`, cli: `${BASE}/${FILES.cli.name}` };
const inWorkspaceRoot = existsSync(join(project, "pnpm-workspace.yaml")) ? ["-w"] : [];
const plans = {
  npm: [["install", urls.runtime], ["install", "--save-dev", urls.cli]],
  pnpm: [["add", ...inWorkspaceRoot, urls.runtime], ["add", "-D", ...inWorkspaceRoot, urls.cli]],
  yarn: [["add", urls.runtime], ["add", "-D", urls.cli]],
  bun: [["add", urls.runtime], ["add", "-d", urls.cli]],
};
for (const a of plans[pm]) run(pm, a);

// 3. Set up.
if (noSetup) {
  console.log("Installed. Next: run `callsign setup` (see https://github.com/EvanGribar/Callsign/blob/v" + VERSION + "/docs/cli.md).");
  process.exit(0);
}
const bin = findCli(project);
if (!bin) fail("installed, but could not find @callsign/cli in node_modules. Run `callsign setup` yourself.");
const r = spawnSync(process.execPath, [bin, "setup", ...setupArgs], { cwd: project, stdio: "inherit" });
process.exit(r.status ?? 1);

function run(cmd, argv) {
  const r = spawnSync(cmd, argv, { cwd: project, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) fail(`\`${cmd} ${argv[0]}\` failed (exit ${r.status}).`);
}

function lockfileDirs(dir) {
  const dirs = [];
  for (let d = dir; ; d = dirname(d)) {
    dirs.push(d);
    if (existsSync(join(d, ".git")) || dirname(d) === d) return dirs;
  }
}

function detectPackageManager(dir) {
  const order = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]];
  for (const d of lockfileDirs(dir)) for (const [file, name] of order) if (existsSync(join(d, file))) return name;
  const declared = (() => {
    try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).packageManager?.split("@")[0]; } catch { return undefined; }
  })();
  return ["pnpm", "yarn", "bun", "npm"].includes(declared) ? declared : "npm";
}

function findCli(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const bin = join(d, "node_modules", "@callsign", "cli", "dist", "bin.js");
    if (existsSync(bin)) return bin;
    if (dirname(d) === d) return null;
  }
}
