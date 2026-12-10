#!/usr/bin/env node
// The Callsign GitHub Action. Installs this release's CLI from its GitHub Release tarball (never
// npm), checks the SHA-256 against the hash pinned in skills/callsign-setup/SKILL.md (the same
// table the setup skill uses), installs its dependencies from the shrinkwrap inside it, then runs `callsign check` and, on pull requests, `callsign diff`.
//
// The action's version is the release it installs: `uses: EvanGribar/Callsign@v0.3.1` runs CLI 0.3.1.
// Environment: INPUT_* from action.yml, GITHUB_* from the runner. CALLSIGN_ACTION_TARBALL_DIR
// (tests only) reads the tarball from a folder instead of the URL; the hash is still checked.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const flag = (name) => /^(true|1|yes)$/i.test(env[`INPUT_${name}`] ?? "");
const MARKER = "<!-- callsign-action -->";

const fail = (msg) => {
  console.error(`::error::${msg}`);
  process.exit(1);
};
const warn = (msg) => console.log(`::warning::${msg}`);
const out = (key, value) => env.GITHUB_OUTPUT && appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
const summary = (text) => env.GITHUB_STEP_SUMMARY && appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);

// ---- 1. the pinned CLI
const [major] = process.versions.node.split(".").map(Number);
if (major < 22) fail(`Callsign needs Node.js 22.12 or newer (this runner has ${process.versions.node}). Add actions/setup-node with node-version: 22 before this step.`);

const pinText = readFileSync(join(root, "skills/callsign-setup/SKILL.md"), "utf8");
const row = /^\| cli \| (\S+) \| `([0-9a-f]{64})` \|$/m.exec(pinText);
if (!row) fail("this action ref has no pinned CLI release (use a release tag such as EvanGribar/Callsign@v0.3.1, not a branch)");
const [, url, sha256] = row;

const work = join(env.RUNNER_TEMP || env.TMPDIR || "/tmp", "callsign-action");
mkdirSync(work, { recursive: true });
const tarball = join(work, basename(url));
if (env.CALLSIGN_ACTION_TARBALL_DIR) {
  writeFileSync(tarball, readFileSync(join(env.CALLSIGN_ACTION_TARBALL_DIR, basename(url))));
} else {
  // A one-off network reset must not fail a user's build: try up to 3 times.
  let data;
  for (let attempt = 1; attempt <= 3 && !data; attempt++) {
    try {
      const res = await fetch(url);
      if (res.ok) data = Buffer.from(await res.arrayBuffer());
      else if (res.status < 500 && res.status !== 429) fail(`downloading ${url} answered ${res.status}`);
      else warn(`downloading ${url} answered ${res.status} (attempt ${attempt} of 3)`);
    } catch (err) {
      warn(`downloading ${url} failed: ${err?.cause?.code ?? err?.message} (attempt ${attempt} of 3)`);
    }
    if (!data && attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  if (!data) fail(`could not download ${url} after 3 attempts`);
  writeFileSync(tarball, data);
}
const actual = createHash("sha256").update(readFileSync(tarball)).digest("hex");
if (actual !== sha256) fail(`${basename(url)} has SHA-256 ${actual}, expected ${sha256}. Not installing it.`);

// The tarball carries an npm-shrinkwrap.json with the exact version and SHA-512 of every
// dependency. Unpack it and run `npm ci` in the package folder, so npm enforces that lockfile
// (installing the tarball as a dependency would ignore it and resolve version ranges). Scripts are
// off, and the project being checked is never touched.
const pkgDir = join(work, "cli");
rmSync(pkgDir, { recursive: true, force: true });
mkdirSync(pkgDir, { recursive: true });
const unpack = spawnSync("tar", ["-xzf", tarball, "-C", pkgDir, "--strip-components=1"], { stdio: "inherit" });
if (unpack.status !== 0) fail("unpacking the Callsign CLI tarball failed");
// Releases before 0.5.0 have no shrinkwrap; the hash-pinned tarball is still verified, but npm
// resolves its few dependencies from version ranges.
const pinned = existsSync(join(pkgDir, "npm-shrinkwrap.json"));
if (!pinned) warn("this Callsign release has no npm-shrinkwrap.json, so its dependencies are resolved from version ranges (releases from 0.5.0 on pin them)");
const install = spawnSync("npm", [pinned ? "ci" : "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: pkgDir, stdio: "inherit", shell: process.platform === "win32" });
if (install.status !== 0) fail("installing the Callsign CLI's dependencies failed");
const bin = join(pkgDir, "dist/bin.js");
const workspace = resolve(env.GITHUB_WORKSPACE || ".");
const project = resolve(workspace, env.INPUT_WORKING_DIRECTORY || ".");
const rel = relative(workspace, project);
if (rel.startsWith("..") || isAbsolute(rel)) fail(`working-directory must stay inside the repository checkout, got "${env.INPUT_WORKING_DIRECTORY}"`);
// The CLI and git never need the token; keep it out of their environment.
const childEnv = { ...env };
delete childEnv.INPUT_GITHUB_TOKEN;
const callsign = (args, opts = {}) => spawnSync(process.execPath, [bin, "--cwd", project, ...args], { encoding: "utf8", env: childEnv, ...opts });

// ---- 2. which base, if this is a pull request
const base = env.GITHUB_BASE_REF || "";
const baseRef = base ? `origin/${base}` : "";
const git = (args) => spawnSync("git", args, { cwd: project, encoding: "utf8", env: childEnv });
function haveBase() {
  if (!baseRef) return false;
  if (git(["rev-parse", "--verify", "--quiet", baseRef]).status === 0 && git(["merge-base", baseRef, "HEAD"]).status === 0) return true;
  git(["fetch", "--no-tags", "--depth=1000", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
  return git(["rev-parse", "--verify", "--quiet", baseRef]).status === 0 && git(["merge-base", baseRef, "HEAD"]).status === 0;
}

// ---- 3. check
const args = ["check"];
if (env.INPUT_ENFORCEMENT) {
  if (!["default", "strict", "baseline"].includes(env.INPUT_ENFORCEMENT)) fail(`enforcement must be default, strict or baseline, not "${env.INPUT_ENFORCEMENT}"`);
  if (env.INPUT_ENFORCEMENT !== "default") args.push(`--${env.INPUT_ENFORCEMENT}`);
}
let scope = "the whole project";
if (flag("CHANGED_ONLY") && baseRef) {
  if (haveBase()) {
    args.push("--changed", baseRef);
    scope = `files changed from ${baseRef}`;
  } else {
    warn(`could not find ${baseRef}; checking the whole project (use actions/checkout with fetch-depth: 0)`);
  }
}
if (flag("REGISTRY_HISTORY") && baseRef) {
  if (haveBase()) {
    args.push("--base", baseRef);
    if (flag("ALLOW_IDENTIFIER_CHANGES")) args.push("--allow-identifier-changes");
    scope += `, registry history compared with ${baseRef}`;
  } else {
    warn(`could not find ${baseRef}, so the registry history was not compared (use actions/checkout with fetch-depth: 0)`);
  }
}
const check = callsign(args, { stdio: ["ignore", "pipe", "pipe"] });
process.stdout.write(check.stdout ?? "");
process.stderr.write(check.stderr ?? "");
const ok = check.status === 0;
out("ok", String(ok));

const lines = (check.stdout ?? "").trim().split("\n");
summary(`### Callsign check: ${ok ? "passed" : "failed"}\n\nChecked ${scope}.\n\n\`\`\`text\n${lines.slice(0, 60).join("\n")}\n\`\`\``);
if (!ok) console.log(`::error::callsign check failed (see the log above). Run \`callsign generate\` to fix what it can, then commit the source and registry together.`);

// ---- 4. diff (never fails the job)
if (flag("DIFF") && baseRef) {
  if (!haveBase()) {
    warn(`could not find ${baseRef}, so the diff was skipped (use actions/checkout with fetch-depth: 0)`);
  } else {
    const diff = callsign(["diff", baseRef, "--markdown"]);
    if (diff.status !== 0) {
      warn(`callsign diff failed: ${(diff.stderr || diff.stdout).trim().split("\n")[0]}`);
    } else {
      summary(diff.stdout);
      if (flag("COMMENT")) await comment(`${MARKER}\n${diff.stdout}`);
    }
  }
}
process.exit(ok ? 0 : 1);

/** Creates the pull request comment, or updates the one this action wrote before. */
async function comment(body) {
  const event = env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH) ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : {};
  const number = event.pull_request?.number;
  if (!number || !env.INPUT_GITHUB_TOKEN) return warn("no pull request or token, so no comment was posted");
  const api = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/issues`;
  const headers = { authorization: `Bearer ${env.INPUT_GITHUB_TOKEN}`, accept: "application/vnd.github+json", "content-type": "application/json" };
  try {
    const list = await fetch(`${api}/${number}/comments?per_page=100`, { headers });
    if (!list.ok) throw new Error(`listing comments answered ${list.status}`);
    const existing = (await list.json()).find((c) => c.user?.type === "Bot" && typeof c.body === "string" && c.body.startsWith(MARKER));
    const res = existing
      ? await fetch(`${api}/comments/${existing.id}`, { method: "PATCH", headers, body: JSON.stringify({ body }) })
      : await fetch(`${api}/${number}/comments`, { method: "POST", headers, body: JSON.stringify({ body }) });
    if (!res.ok) throw new Error(`saving the comment answered ${res.status}`);
  } catch (e) {
    warn(`could not post the comment: ${e.message} (the job needs permissions: pull-requests: write)`);
  }
}
