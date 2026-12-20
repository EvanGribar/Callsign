#!/usr/bin/env node
// The Callsign GitHub Action. Runs directly on GitHub's native node24 runtime, downloads this
// release's standalone CLI bundle from GitHub Releases (never npm), checks the SHA-256 against the
// hash pinned in skills/callsign-setup/SKILL.md (falling back to the pinned CLI tarball on older
// releases that predate the bundle, and only invoking npm when an older unbundled tarball still
// declares runtime dependencies), then runs `callsign check` and, on pull requests, `callsign diff`.
//
// The action's version is the release it runs: `uses: EvanGribar/Callsign@v0.6.0` runs CLI 0.6.0.
// Environment: INPUT_* from GitHub Actions, GITHUB_* from the runner. CALLSIGN_ACTION_TARBALL_DIR
// (tests only) reads the release asset from a folder instead of the URL; the hash is still checked.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  combineRawOutput,
  ensureBase,
  escapeWorkflowMessage,
  failureGuidance,
  formatCheckOutput,
  formatCheckSummary,
  formatCodeBlock,
  formatIssueAnnotations,
  markerFor,
  parseCheckJson,
  upsertComment,
} from "./lib.mjs";

export { formatCodeBlock };

export function runNode(args, env) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024 });
  if (result.error) {
    result.status = 1;
    result.stderr = result.error.message + "\n" + (result.stderr ?? "");
  }
  return result;
}

const root = resolve(import.meta.dirname, "..");
const env = process.env;

/** Reads a GitHub Action input, preferring native hyphenated INPUT_* keys with underscore fallbacks. */
export function getInput(name, processEnv = env) {
  const upper = String(name).toUpperCase();
  const hyphen = `INPUT_${upper.replace(/_/g, "-")}`;
  const under = `INPUT_${upper.replace(/-/g, "_")}`;
  return processEnv[hyphen] ?? processEnv[under] ?? "";
}

const flag = (name) => /^(true|1|yes)$/i.test(getInput(name));

const fail = (msg) => {
  console.error(`::error::${escapeWorkflowMessage(msg)}`);
  process.exit(1);
};
const warn = (msg) => console.log(`::warning::${escapeWorkflowMessage(msg)}`);
const out = (key, value) => env.GITHUB_OUTPUT && appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
const summary = (text) => env.GITHUB_STEP_SUMMARY && appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);

/** Returns whether a Node.js version string meets the ^22.18.0 || >=24.11.0 requirement. */
export function isSupportedNodeVersion(version) {
  const match = /^\s*v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/.exec(String(version ?? ""));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return (major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24;
}

/** Returns whether an unpacked CLI package manifest declares any runtime dependencies. */
export function hasRuntimeDependencies(pkg) {
  return Boolean(pkg?.dependencies && Object.keys(pkg.dependencies).length > 0);
}

/** Resolves symlinks for a path, walking up to the nearest existing ancestor when needed. */
function resolveReal(target) {
  let current = resolve(target);
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/** Resolves `workingDirectory` against `workspaceDir` and rejects paths escaping the checkout. */
export function resolveProjectDir(workspaceDir, workingDirectory) {
  const rawWorkspace = resolve(workspaceDir || ".");
  const workspace = resolveReal(rawWorkspace);
  const project = resolveReal(resolve(rawWorkspace, workingDirectory || "."));
  const rel = relative(workspace, project);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`working-directory must stay inside the repository checkout, got "${workingDirectory}"`);
  }
  return { workspace, project, rel };
}

/** Resolves `sarifFile` inside `project` and returns its absolute and workspace-relative POSIX paths. */
export function resolveSarifOutputPath(workspace, project, sarifFile) {
  const trimmed = String(sarifFile ?? "").trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed)) {
    throw new Error(`sarif-file must be a path relative to working-directory, got "${sarifFile}"`);
  }
  const realWorkspace = resolveReal(workspace);
  const realProject = resolveReal(project);
  const abs = resolveReal(resolve(realProject, trimmed));
  const relProject = relative(realProject, abs);
  if (relProject === "" || relProject === ".." || relProject.startsWith(`..${sep}`) || isAbsolute(relProject)) {
    throw new Error(`sarif-file must stay inside working-directory, got "${sarifFile}"`);
  }
  const relWorkspace = relative(realWorkspace, abs).replace(/\\/g, "/");
  return { input: trimmed, abs, relWorkspace };
}

/** Creates a unique temporary working directory for downloading and unpacking the CLI tarball. */
export function createWorkDir(processEnv = env) {
  const base = processEnv.RUNNER_TEMP || processEnv.TMPDIR || tmpdir();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "callsign-action-"));
}

/** Returns whether `argv1` refers to the same module as `moduleUrl`, resolving symlinks and Windows casing. */
export function isMainModule(argv1, moduleUrl, platform = process.platform) {
  if (!argv1) return false;
  const entryPath = resolveReal(argv1);
  const modulePath = resolveReal(fileURLToPath(moduleUrl));
  if (platform === "win32") {
    return entryPath.toLowerCase() === modulePath.toLowerCase();
  }
  return entryPath === modulePath;
}

const isMain = isMainModule(process.argv[1], import.meta.url);
if (isMain) {
  await main();
}

async function main() {
  // ---- 1. the pinned CLI
  if (!isSupportedNodeVersion(process.versions.node)) {
    fail(
      `Callsign needs Node.js ^22.18.0 or >=24.11.0 (this runner has ${process.versions.node}). Add actions/setup-node with node-version: 22 or 24 before this step.`,
    );
  }

  const pinText = readFileSync(join(root, "skills/callsign-setup/SKILL.md"), "utf8");
  const bundleRow = /^\| cli-bundle \| (\S+) \| `([0-9a-f]{64})` \|$/m.exec(pinText);
  const tarballRow = /^\| cli \| (\S+) \| `([0-9a-f]{64})` \|$/m.exec(pinText);
  if (!bundleRow && !tarballRow)
    fail(
      "this action ref has no pinned CLI release (use a release tag such as EvanGribar/Callsign@v0.6.0, not a branch)",
    );
  const useBundle = Boolean(bundleRow);
  const [, url, sha256] = bundleRow ?? tarballRow;

  const work = createWorkDir(env);
  process.on("exit", () => {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  });
  const assetPath = join(work, basename(url));
  if (env.CALLSIGN_ACTION_TARBALL_DIR) {
    writeFileSync(assetPath, readFileSync(join(env.CALLSIGN_ACTION_TARBALL_DIR, basename(url))));
  } else {
    // A one-off network reset must not fail a user's build: try up to 3 times.
    let data;
    for (let attempt = 1; attempt <= 3 && !data; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (res.ok) data = Buffer.from(await res.arrayBuffer());
        else if (res.status < 500 && res.status !== 429) fail(`downloading ${url} answered ${res.status}`);
        else warn(`downloading ${url} answered ${res.status} (attempt ${attempt} of 3)`);
      } catch (err) {
        warn(`downloading ${url} failed: ${err?.cause?.code ?? err?.message} (attempt ${attempt} of 3)`);
      }
      if (!data && attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
    if (!data) fail(`could not download ${url} after 3 attempts`);
    writeFileSync(assetPath, data);
  }
  const actual = createHash("sha256").update(readFileSync(assetPath)).digest("hex");
  if (actual !== sha256) fail(`${basename(url)} has SHA-256 ${actual}, expected ${sha256}. Not installing it.`);

  let bin;
  if (useBundle) {
    bin = assetPath;
  } else {
    // Older releases predate the standalone CLI bundle: unpack the verified CLI tarball.
    // Bundled tarballs declare no runtime dependencies and run directly without querying npm;
    // scripts are off and the project being checked is never touched.
    const pkgDir = join(work, "cli");
    rmSync(pkgDir, { recursive: true, force: true });
    mkdirSync(pkgDir, { recursive: true });
    // Relative names, run from the work folder: GNU tar (Git for Windows on PATH) reads "C:\..." as a remote host.
    const unpack = spawnSync("tar", ["-xzf", basename(assetPath), "-C", basename(pkgDir), "--strip-components=1"], {
      cwd: work,
      stdio: "inherit",
    });
    if (unpack.status !== 0) fail("unpacking the Callsign CLI tarball failed");
    const cliPkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    if (hasRuntimeDependencies(cliPkg)) {
      // Older unbundled releases still declare runtime dependencies. Releases before 0.5.0 also lack
      // an npm-shrinkwrap.json, so npm resolves their dependencies from version ranges.
      const pinned = existsSync(join(pkgDir, "npm-shrinkwrap.json"));
      if (!pinned)
        warn(
          "this Callsign release has no npm-shrinkwrap.json, so its dependencies are resolved from version ranges (releases from 0.5.0 on pin them)",
        );
      const install = spawnSync(
        "npm",
        [pinned ? "ci" : "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
        { cwd: pkgDir, stdio: "inherit", shell: process.platform === "win32" },
      );
      if (install.status !== 0) fail("installing the Callsign CLI's dependencies failed");
    }
    bin = join(pkgDir, "dist/bin.js");
  }
  let workspace, project, rel;
  try {
    ({ workspace, project, rel } = resolveProjectDir(
      env.GITHUB_WORKSPACE || ".",
      getInput("working-directory") || ".",
    ));
  } catch (err) {
    fail(err.message);
  }
  let sarifTarget = null;
  try {
    sarifTarget = resolveSarifOutputPath(workspace, project, getInput("sarif-file"));
  } catch (err) {
    fail(err.message);
  }
  // The CLI and git never need the token; keep it out of their environment.
  const childEnv = { ...env };
  delete childEnv["INPUT_GITHUB-TOKEN"];
  delete childEnv.INPUT_GITHUB_TOKEN;
  const callsign = (args) => runNode([bin, "--cwd", project, ...args], childEnv);

  // ---- 2. which base, if this is a pull request
  const base = env.GITHUB_BASE_REF || "";
  const baseRef = base ? `origin/${base}` : "";
  const haveBase = () => !!baseRef && ensureBase(project, base, childEnv);

  // ---- 3. check
  const args = ["check", "--json"];
  const enforcement = getInput("enforcement");
  if (enforcement) {
    if (!["default", "strict", "baseline"].includes(enforcement))
      fail(`enforcement must be default, strict or baseline, not "${enforcement}"`);
    if (enforcement !== "default") args.push(`--${enforcement}`);
  }
  let scope = "the whole project";
  if (flag("changed-only") && baseRef) {
    if (haveBase()) {
      args.push("--changed", baseRef);
      scope = `files changed from ${baseRef}`;
    } else {
      warn(`could not find ${baseRef}; checking the whole project (use actions/checkout with fetch-depth: 0)`);
    }
  }
  if (flag("registry-history") && baseRef) {
    if (haveBase()) {
      args.push("--base", baseRef);
      if (flag("allow-identifier-changes")) args.push("--allow-identifier-changes");
      scope += `, registry history compared with ${baseRef}`;
    } else {
      warn(
        `could not find ${baseRef}, so the registry history was not compared (use actions/checkout with fetch-depth: 0)`,
      );
    }
  }
  if (sarifTarget) {
    args.push("--sarif-file", sarifTarget.input);
  }
  const check = callsign(args);
  const parsedCheck = parseCheckJson(check.stdout);
  const rawCheckOutput = combineRawOutput(check.stdout, check.stderr);
  if (parsedCheck) {
    const readable = formatCheckOutput(parsedCheck);
    if (readable) process.stdout.write(`${readable}\n`);
    if (check.stderr) process.stderr.write(check.stderr);
  } else {
    process.stdout.write(check.stdout ?? "");
    process.stderr.write(check.stderr ?? "");
  }
  const ok = check.status === 0;
  out("ok", String(ok));
  if (sarifTarget && (check.status === 0 || check.status === 1) && existsSync(sarifTarget.abs)) {
    out("sarif-file", sarifTarget.relWorkspace);
  }

  const annotationsEnabled = getInput("annotations") === "" ? true : flag("annotations");

  summary(
    formatCheckSummary({
      ok,
      scope,
      parsed: parsedCheck,
      rawOutput: rawCheckOutput,
      exitCode: check.status ?? 1,
      annotations: annotationsEnabled,
    }),
  );
  if (!ok) {
    if (annotationsEnabled && parsedCheck && Array.isArray(parsedCheck.issues)) {
      const { annotations } = formatIssueAnnotations(parsedCheck.issues, { workingDir: rel, maxAnnotations: 10 });
      for (const annotation of annotations) {
        console.log(annotation);
      }
    }
    console.log(`::error::${escapeWorkflowMessage(failureGuidance(parsedCheck ?? rawCheckOutput))}`);
  }

  // ---- 4. diff (never fails the job)
  if (flag("diff") && baseRef) {
    if (!haveBase()) {
      warn(`could not find ${baseRef}, so the diff was skipped (use actions/checkout with fetch-depth: 0)`);
    } else {
      const diff = callsign(["diff", baseRef, "--markdown"]);
      if (diff.status !== 0) {
        warn(`callsign diff failed: ${(diff.stderr || diff.stdout).trim().split("\n")[0]}`);
      } else {
        summary(diff.stdout);
        if (flag("comment")) await comment(markerFor(rel), diff.stdout);
      }
    }
  } else if (flag("comment") && baseRef) {
    warn("comment: true requires diff: true on pull requests, so no pull request comment was posted");
  }
  process.exit(ok ? 0 : 1);
}

/** Creates the pull request comment, or updates the one this action wrote before for this project folder. */
async function comment(marker, text) {
  const event =
    env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH)
      ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
      : {};
  const number = event.pull_request?.number;
  const token = getInput("github-token");
  if (!number || !token) return warn("no pull request or token, so no comment was posted");
  const api = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/issues`;
  const res = await upsertComment({ api, number, token, marker, body: `${marker}\n${text}` });
  if (!res.ok) warn(`could not post the comment: ${res.message} (the job needs permissions: pull-requests: write)`);
}
