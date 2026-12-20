#!/usr/bin/env node
// Callsign __VERSION__ installer. Callsign is not on the npm registry: this script installs the
// CLI (and runtime library for JS, Python or Go) from this release's GitHub artifacts and then
// runs `callsign setup`.
//
//   node callsign-install.mjs [--namespace APP] [--ci none] [--no-agents] [--no-setup] [--no-runtime] [--vendor-python]
//
// Run it in the project folder. It
//   1. downloads the release artifacts needed for this project and checks every SHA-256 hash below,
//   2. for JS/TS (package.json present): installs the verified tarballs with npm, pnpm, yarn or bun,
//      then records the release URL in package.json and the lockfile — keeping the integrity hash the
//      package manager computed from those verified bytes, so later installs fetch the URL but must
//      match that hash. (No package manager accepts a hash on `add`, so handing it the URL after the
//      SHA-256 check would fetch the tarballs a second, unverified time; installing the local files
//      avoids that, and rewriting the recorded `file:` specs restores the URL pinning.) Without
//      package.json it installs @callsign/cli into .callsign/cli/ so no package.json or node_modules
//      pollutes a non-JavaScript repository,
//   3. for Python or Go: installs the SHA-256-verified Python wheel into a project virtualenv (or
//      vendors callsign/__init__.py with --vendor-python) and adds the Go module with `go get`, or
//      prints the exact dependency line if no toolchain/venv is active; for Java, Kotlin, C#, PHP,
//      and Ruby: prints the manual runtime setup steps from `runtimes/`,
//   4. runs `callsign setup` with the arguments you gave.
// It changes nothing outside the project except a temporary download folder.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

const VERSION = "__VERSION__";
const BASE = process.env.CALLSIGN_RELEASE_BASE_URL?.replace(/\/+$/, "") || "__BASE__";
const FILES = {
  runtime: { name: `callsign-runtime-${VERSION}.tgz`, sha256: "__RUNTIME_SHA__" },
  cli: { name: `callsign-cli-${VERSION}.tgz`, sha256: "__CLI_SHA__" },
  python: { name: "__PYTHON_WHEEL__", sha256: "__PYTHON_WHEEL_SHA__" },
};
const GO_MODULE = "github.com/EvanGribar/Callsign/runtimes/go/callsign";
const PROJECT_FILES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

const fail = (msg) => {
  console.error(`callsign-install: ${msg}`);
  process.exit(1);
};
if (!isSupportedNodeVersion(process.versions.node)) {
  fail(`Node.js ^22.18.0 or >=24.11.0 is required (this is ${process.versions.node}).`);
}

const args = process.argv.slice(2);
const noSetup = args.includes("--no-setup");
const noRuntime = args.includes("--no-runtime");
const vendorPython = args.includes("--vendor-python");
const setupArgs = args.filter((a) => a !== "--no-setup" && a !== "--no-runtime" && a !== "--vendor-python");
if (setupArgs.some((a) => a === "-h" || a === "--help")) {
  console.log(
    [
      "Usage: node callsign-install.mjs [options]",
      "",
      "Options:",
      "  --namespace <ns>  Error code namespace passed to setup (default: derived from project name or APP)",
      "  --ci <mode>       CI setup mode passed to setup: auto (default) or none",
      "  --no-agents       Do not create or edit AGENTS.md or CLAUDE.md during setup",
      "  --no-setup        Install Callsign packages only; skip running setup afterwards",
      "  --no-runtime      Skip installing Python and Go runtime libraries",
      "  --vendor-python   Copy callsign/__init__.py into the project instead of installing the Python wheel",
      "  -h, --help        Display this help message",
    ].join("\n"),
  );
  process.exit(0);
}

const project = process.cwd();
const hasJs = existsSync(join(project, "package.json"));
const hasPython = !noRuntime && detectPython(project);
const hasGo = !noRuntime && detectGo(project);
const manualRuntimes = !noRuntime ? detectManualRuntimes(project) : [];
const hasPythonWheel = /^[0-9a-f]{64}$/.test(FILES.python.sha256);

// 1. Download and verify artifacts needed for this project.
const scratch = mkdtempSync(join(tmpdir(), "callsign-install-"));
const downloaded = {};
try {
  const toFetch = ["cli", ...(hasJs ? ["runtime"] : []), ...(hasPython && hasPythonWheel ? ["python"] : [])];
  for (const key of toFetch) {
    const f = FILES[key];
    const res = await fetch(`${BASE}/${f.name}`);
    if (!res.ok) fail(`${BASE}/${f.name} answered ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== f.sha256) fail(`${f.name} does not match its SHA-256 (got ${sha}). Nothing was installed.`);
    const dest = join(scratch, f.name);
    writeFileSync(dest, bytes);
    downloaded[key] = {
      path: dest,
      sha512: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      sha1: createHash("sha1").update(bytes).digest("hex"),
    };
  }
  console.log(`Verified Callsign ${VERSION} (SHA-256).`);

  // 2. Install CLI (and JS runtime when package.json is present).
  const urls = {
    runtime: `${BASE}/${FILES.runtime.name}`,
    cli: `${BASE}/${FILES.cli.name}`,
    python: `${BASE}/${FILES.python.name}`,
  };
  if (hasJs) {
    const pm = detectPackageManager(project);
    const singleProject = args.includes("--single-project");
    const workspace = singleProject ? null : discoverWorkspacePackages(project);
    const wsPackages = workspace?.packages ?? [];
    const snapshot = snapshotProjectFiles(project, wsPackages);
    try {
      const wsFlag = workspaceRootFlag(project, pm);
      const runtimeFile = downloaded.runtime.path;
      const cliFile = downloaded.cli.path;
      const runtimeItem = {
        name: "@callsign/runtime",
        url: urls.runtime,
        localPath: runtimeFile,
        ...downloaded.runtime,
      };
      const cliItem = { name: "@callsign/cli", url: urls.cli, localPath: cliFile, ...downloaded.cli };
      if (wsPackages.length > 0) {
        // Workspace root: install @callsign/cli at the root and @callsign/runtime in each workspace package.
        const cliPlans = {
          npm: ["install", "--save-dev", cliFile],
          pnpm: ["add", "-D", ...wsFlag, cliFile],
          yarn: ["add", "-D", ...wsFlag, `@callsign/cli@file:${toPosix(cliFile)}`],
          bun: ["add", "-d", cliFile],
        };
        run(pm, cliPlans[pm]);
        if (pm === "npm" && workspace.source === "package.json") {
          run("npm", ["install", ...wsPackages.flatMap((p) => ["-w", p.dir]), runtimeFile]);
          rewriteRecordedWorkspaceSpecs(project, pm, wsPackages, cliItem, runtimeItem);
        } else if (pm === "npm") {
          rewriteRecordedSpecs(project, "npm", [cliItem]);
          for (const p of wsPackages) {
            const pkgDir = join(project, p.dir);
            run("npm", ["install", runtimeFile], pkgDir);
            rewriteRecordedSpecs(pkgDir, "npm", [runtimeItem]);
          }
        } else if (pm === "pnpm") {
          for (const step of pnpmWorkspaceAddPlan(
            wsPackages,
            runtimeFile,
            workspace.source === "pnpm-workspace.yaml",
          )) {
            run("pnpm", step.args, step.cwd ? join(project, step.cwd) : project);
          }
          rewriteRecordedWorkspaceSpecs(project, pm, wsPackages, cliItem, runtimeItem);
        } else if (pm === "yarn") {
          for (const p of wsPackages) {
            if (p.name) run("yarn", ["workspace", p.name, "add", `@callsign/runtime@file:${toPosix(runtimeFile)}`]);
            else run("yarn", ["--cwd", p.dir, "add", `@callsign/runtime@file:${toPosix(runtimeFile)}`]);
          }
          rewriteRecordedWorkspaceSpecs(project, pm, wsPackages, cliItem, runtimeItem);
        } else if (pm === "bun") {
          for (const p of wsPackages) run("bun", ["add", runtimeFile], join(project, p.dir));
          rewriteRecordedWorkspaceSpecs(project, pm, wsPackages, cliItem, runtimeItem);
        }
      } else {
        // Install the verified local tarballs, not their URLs: no package manager accepts an
        // integrity hash on `add` (URL fragments are ignored), so a URL install would download
        // them again unverified. Yarn needs an explicit name@file: spec (Berry rejects a bare
        // URL or path); the workspace-root flag is pnpm's -w or Classic Yarn's -W (Berry has
        // none and rejects -W).
        const plans = {
          npm: [
            ["install", runtimeFile],
            ["install", "--save-dev", cliFile],
          ],
          pnpm: [
            ["add", ...wsFlag, runtimeFile],
            ["add", "-D", ...wsFlag, cliFile],
          ],
          yarn: [
            ["add", ...wsFlag, `@callsign/runtime@file:${toPosix(runtimeFile)}`],
            ["add", "-D", ...wsFlag, `@callsign/cli@file:${toPosix(cliFile)}`],
          ],
          bun: [
            ["add", runtimeFile],
            ["add", "-d", cliFile],
          ],
        };
        for (const a of plans[pm]) run(pm, a);
        // Point package.json and the lockfile back at the release URLs, keeping the integrity
        // the package manager computed from the verified bytes.
        rewriteRecordedSpecs(project, pm, [runtimeItem, cliItem]);
      }
    } catch (e) {
      restoreProjectFiles(project, snapshot);
      fail(
        `installing @callsign/runtime/@callsign/cli failed; your package.json and lockfiles were restored unchanged. (${e.message})`,
      );
    }
  } else {
    installLocalCli(project, urls.cli, downloaded.cli);
  }

  // 3. Install Python and Go runtimes when detected, and print manual runtime steps for Java, Kotlin, C#, PHP, and Ruby.
  const runnerCmdForHints = hasJs
    ? runnerForPackageManager(detectPackageManager(project))
    : "node .callsign/cli/callsign.js";
  if (hasPython) installPythonRuntime(project, downloaded.python?.path, urls.python, vendorPython);
  if (hasGo) installGoRuntime(project);
  if (manualRuntimes.length > 0) printManualRuntimeGuidance(manualRuntimes, runnerCmdForHints);
} catch (e) {
  fail(e.message);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// 4. Set up.
const runnerCmd = hasJs ? runnerForPackageManager(detectPackageManager(project)) : "node .callsign/cli/callsign.js";
if (noSetup) {
  console.log(
    `Installed. Next: run \`${runnerCmd} setup\` (see https://github.com/EvanGribar/Callsign/blob/v${VERSION}/docs/cli.md).`,
  );
  process.exit(0);
}
const bin = findCli(project);
if (!bin) fail(`installed, but could not find @callsign/cli in node_modules. Run \`${runnerCmd} setup\` yourself.`);
const r = spawnCommand(process.execPath, [bin, "setup", ...setupArgs], { cwd: project, stdio: "inherit" });
process.exit(r.status ?? 1);

function spawnCommand(cmd, argv, options = {}) {
  const prepared = prepareSpawn(cmd, argv, { platform: process.platform, ...options });
  return spawnSync(prepared.cmd, prepared.argv, prepared.options);
}

function run(cmd, argv, cwd = project) {
  const r = spawnCommand(cmd, argv, { cwd, stdio: "inherit", windowsShell: true });
  if (r.status !== 0) throw new Error(`\`${cmd} ${argv[0]}\` failed (exit ${r.status}).`);
}

function renameWithRetry(from, to) {
  const retryable = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (!retryable.has(e?.code) || attempt >= 5) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

function writeFileAtomic(targetPath, bytes) {
  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true });
  const tmpPath = join(parent, `.callsign-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  try {
    writeFileSync(tmpPath, bytes);
    renameWithRetry(tmpPath, targetPath);
  } catch (e) {
    rmSync(tmpPath, { force: true, maxRetries: 3, retryDelay: 50 });
    throw e;
  }
}

function installLocalCli(dir, cliUrl, cliFile) {
  const callsignDir = join(dir, ".callsign");
  const cliDir = join(callsignDir, "cli");
  mkdirSync(callsignDir, { recursive: true });
  const stageDir = mkdtempSync(join(callsignDir, "cli-stage-"));
  const backupDir = join(
    callsignDir,
    `cli-backup-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
  );
  let movedToBackup = false;
  try {
    writeFileSync(join(stageDir, ".gitignore"), "node_modules/\n");
    // Record the verified local tarball first (see step 2): npm installs it without a second,
    // unverified download, then the recorded spec is rewritten to the release URL.
    writeFileSync(
      join(stageDir, "package.json"),
      JSON.stringify(
        { name: "callsign-cli-local", private: true, type: "module", dependencies: { "@callsign/cli": cliFile.path } },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(stageDir, "callsign.js"),
      '#!/usr/bin/env node\nimport "./node_modules/@callsign/cli/dist/bin.js";\n',
    );
    run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stageDir);
    rewriteRecordedSpecs(stageDir, "npm", [
      { name: "@callsign/cli", url: cliUrl, localPath: cliFile.path, ...cliFile },
    ]);

    if (existsSync(cliDir)) {
      renameWithRetry(cliDir, backupDir);
      movedToBackup = true;
    }
    renameWithRetry(stageDir, cliDir);
  } catch (e) {
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    if (movedToBackup && existsSync(backupDir) && !existsSync(cliDir)) {
      try {
        renameWithRetry(backupDir, cliDir);
      } catch {}
    }
    throw e;
  }
  if (movedToBackup) {
    rmSync(backupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  console.log("Installed @callsign/cli into .callsign/cli/ (run with `node .callsign/cli/callsign.js`).");
}

// installer-pure-helpers:start
// Pure string helpers for rewriting the specs a package manager recorded for the local
// tarballs back to their release URLs. Kept free of fs/process access so
// scripts/test/install-template.test.mjs can exercise them from this shipped single file.
function isSupportedNodeVersion(version) {
  const match = /^\s*v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/.exec(String(version ?? ""));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return (major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24;
}
function quoteWindowsShellArg(arg) {
  const s = String(arg);
  if (s === "") return '""';
  if (!/[\s"&^|<>()%!]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
function prepareSpawn(cmd, argv = [], { platform = "linux", windowsShell = false, ...rest } = {}) {
  const useShell = platform === "win32" && (Boolean(windowsShell) || /\.(?:cmd|bat)$/i.test(String(cmd)));
  if (useShell) {
    return {
      cmd: quoteWindowsShellArg(cmd),
      argv: argv.map(quoteWindowsShellArg),
      options: { ...rest, shell: true },
    };
  }
  return {
    cmd,
    argv: [...argv],
    options: { ...rest, shell: false },
  };
}
function toPosix(p) {
  return p.replaceAll("\\", "/");
}
function localSpecForms(absPath, relPath) {
  const abs = toPosix(absPath);
  const rel = toPosix(relPath);
  const forms = [`file:${abs}`, abs, absPath];
  if (rel && !rel.startsWith("/") && !/^[a-zA-Z]:/.test(rel)) forms.push(`file:${rel}`, `file:./${rel}`, rel);
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
}
function escapeJsonStringContent(s) {
  return JSON.stringify(s).slice(1, -1);
}
function replaceAllText(text, from, to) {
  return from ? text.split(from).join(to) : text;
}
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function yarnMajorFromVersion(text) {
  const m = /(\d+)\./.exec(text || "");
  return m ? Number(m[1]) : null;
}
function isBerryYarnLockText(text) {
  return /(^|\n)__metadata:/.test(text || "");
}
function workspaceRootFlagFor({ pm, berry, hasPnpmWorkspace, pkgWorkspaces }) {
  if (pm === "pnpm") return hasPnpmWorkspace ? ["-w"] : [];
  if (pm === "yarn" && !berry) return pkgWorkspaces ? ["-W"] : [];
  return [];
}
function pnpmWorkspaceAddPlan(wsPackages, runtimeFile, isPnpmWorkspace = true) {
  if (!isPnpmWorkspace) {
    return wsPackages.map((p) => ({ cwd: p.dir, args: ["add", runtimeFile] }));
  }
  const counts = new Map();
  for (const p of wsPackages) {
    if (typeof p.name === "string" && p.name.length > 0) {
      counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    }
  }
  const safeName = (name) =>
    typeof name === "string" &&
    name.length > 0 &&
    !name.startsWith(".") &&
    !/[*?{}^!,[\]\s]/.test(name) &&
    counts.get(name) === 1;
  // Prefer package-name filters over `./<dir>` location filters: on Windows (e.g. GitHub Actions),
  // cwd can use 8.3 short paths (`RUNNER~1`) while pnpm resolves workspaceDir to the long path,
  // causing location filters to match zero projects. Fall back to per-directory `pnpm add` for
  // unnamed or duplicate-named packages.
  const named = [];
  const byDir = [];
  for (const p of wsPackages) {
    if (safeName(p.name)) named.push(p);
    else byDir.push(p);
  }
  const steps = [];
  if (named.length > 0) {
    steps.push({ cwd: null, args: [...named.flatMap((p) => ["--filter", p.name]), "add", runtimeFile] });
  }
  for (const p of byDir) {
    steps.push({ cwd: p.dir, args: ["add", runtimeFile] });
  }
  return steps;
}
function runnerForPackageManager(pm) {
  if (pm === "pnpm") return "pnpm exec callsign";
  if (pm === "yarn") return "yarn callsign";
  if (pm === "bun") return "bun run callsign";
  return "npx --no -- callsign";
}
function packageJsonSpec(pkg, name) {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    if (typeof pkg?.[field]?.[name] === "string") return pkg[field][name];
  }
  return null;
}
function npmLockSpecStrings(lock, name) {
  const specs = [];
  for (const entry of Object.values(lock?.packages ?? {})) {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      if (typeof entry?.[field]?.[name] === "string") specs.push(entry[field][name]);
    }
  }
  for (const [key, entry] of Object.entries(lock?.packages ?? {})) {
    if (
      (key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) &&
      typeof entry?.resolved === "string"
    )
      specs.push(entry.resolved);
  }
  const legacy = lock?.dependencies?.[name];
  if (typeof legacy?.version === "string" && /^https?:|^file:/.test(legacy.version)) specs.push(legacy.version);
  return [...new Set(specs)];
}
function npmLockIntegrity(lock, name) {
  const entry = lock?.packages?.[`node_modules/${name}`];
  if (typeof entry?.integrity === "string") return entry.integrity;
  for (const [key, val] of Object.entries(lock?.packages ?? {})) {
    if (key.endsWith(`/node_modules/${name}`) && typeof val?.integrity === "string") return val.integrity;
  }
  return null;
}
function npmLockIntegrities(lock, name) {
  const out = [];
  for (const [key, val] of Object.entries(lock?.packages ?? {})) {
    if (
      (key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) &&
      typeof val?.integrity === "string"
    ) {
      out.push(val.integrity);
    }
  }
  return [...new Set(out)];
}
function parsePnpmWorkspaceText(text) {
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^packages\s*:/.test(l));
  if (start < 0) return [];
  const unquote = (s) =>
    s
      .trim()
      .replace(/\s+#.*$/, "")
      .replace(/^(['"])(.*)\1$/, "$2")
      .trim();
  const stripComment = (l) => l.replace(/^\s*#.*$/, "").replace(/\s+#.*$/, "");
  const inline = stripComment(lines[start].replace(/^packages\s*:/, "")).trim();
  if (inline.startsWith("[")) {
    let flow = inline;
    for (let i = start + 1; i < lines.length && !flow.includes("]"); i++) flow += ` ${stripComment(lines[i])}`;
    return flow
      .replace(/^\[|\].*$/g, "")
      .split(",")
      .map(unquote)
      .filter(Boolean);
  }
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line) && !/^-(\s|$)/.test(line)) break;
    const m = /^\s*-\s*(.+)$/.exec(line);
    if (m) out.push(unquote(m[1]));
  }
  return out.filter(Boolean);
}
function stripJsoncComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  let res = "";
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (ch === '"') {
      const start = j++;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      res += out.slice(start, j + 1);
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    res += ch;
  }
  return res;
}
function globToRegExp(pattern) {
  const clean = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  let rx = "^";
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === "*" && clean[i + 1] === "*") {
      if (clean[i + 2] === "/") {
        rx += "(?:.*/)?";
        i += 2;
      } else {
        rx += ".*";
        i += 1;
      }
    } else if (clean[i] === "*") {
      rx += "[^/]*";
    } else if (clean[i] === "?") {
      rx += "[^/]";
    } else {
      rx += escapeRegExp(clean[i]);
    }
  }
  return new RegExp(`${rx}$`);
}
function matchWorkspaceDirs(dirs, patterns) {
  const positive = patterns.filter((p) => !p.startsWith("!")).map(globToRegExp);
  const negative = patterns
    .filter((p) => p.startsWith("!"))
    .flatMap((p) => {
      const raw = p.slice(1).replace(/^\.\//, "");
      const dir = raw.replace(/\/+$/, "");
      const rxs = [globToRegExp(dir)];
      if (raw.endsWith("/") && !dir.endsWith("/**")) rxs.push(globToRegExp(`${dir}/**`));
      return rxs;
    });
  return dirs.filter((d) => positive.some((r) => r.test(d)) && !negative.some((r) => r.test(d)));
}
function findYarnBerryChecksum(text, header) {
  const at = text.indexOf(header);
  if (at === -1) return null;
  const m = /checksum:\s*(\S+)/.exec(text.slice(at, at + 1000));
  return m ? m[1] : null;
}
function rewriteTextLockfile(text, kind, item, forms) {
  let out = text;
  if (kind === "yarn-berry") {
    out = out.replace(new RegExp(`"${escapeRegExp(item.name)}@file:[^"]*"`, "g"), `"${item.name}@${item.url}"`);
  }
  if (kind === "npm") {
    for (const spec of item.specs ?? [])
      out = replaceAllText(out, escapeJsonStringContent(spec), escapeJsonStringContent(item.url));
    return out;
  }
  for (const form of forms) out = replaceAllText(out, form, item.url);
  // pnpm can record the tarball under a path none of the forms spell, such as a Windows 8.3 short
  // name (C:\Users\RUNNER~1) reached from the project's long name. Rewrite any file: path that ends
  // in this tarball's own file name; the lockfile's integrity check still has to match afterwards.
  if (kind === "pnpm" && item.localPath) out = out.replace(pnpmFileSpecPattern(item.localPath), item.url);
  return out;
}
/** A pnpm-lock.yaml `file:` path, quoted or not, that ends in the tarball's own file name. */
function pnpmFileSpecPattern(localPath) {
  return new RegExp(
    `file:[^'"\\n{},]*?(?<=^|[/\\\\:])${escapeRegExp(String(localPath).split(/[\\/]/).pop())}(?=['"\\s},]|$)`,
    "gm",
  );
}
function detectManualRuntimeIds(files) {
  const names = files.map((f) => f.split("/").pop());
  const hasPomOrGroovyGradle = names.some((n) => n === "pom.xml" || n === "build.gradle");
  const hasKotlinGradle = names.some((n) => n === "build.gradle.kts");
  const hasJavaSource = files.some((f) => /\.java$/i.test(f));
  const hasKotlinSource = files.some((f) => /\.kts?$/i.test(f) && !/build\.gradle\.kts$/i.test(f));
  const ids = [];
  if ((hasPomOrGroovyGradle && (hasJavaSource || !hasKotlinSource)) || (hasKotlinGradle && hasJavaSource))
    ids.push("java");
  if ((hasKotlinGradle && (hasKotlinSource || !hasJavaSource)) || (hasPomOrGroovyGradle && hasKotlinSource))
    ids.push("kotlin");
  if (names.some((n) => /\.(?:csproj|slnx?)$/i.test(n))) ids.push("csharp");
  if (names.some((n) => n === "composer.json")) ids.push("php");
  if (names.some((n) => n === "Gemfile" || /\.gemspec$/i.test(n))) ids.push("ruby");
  return ids;
}
function manualRuntimeGuidance(ids, runnerCmd = "node .callsign/cli/callsign.js") {
  const specs = {
    java: { label: "Java", dir: "runtimes/jvm", how: "`mvn install` in `runtimes/jvm` or copy the single source file" },
    kotlin: {
      label: "Kotlin",
      dir: "runtimes/jvm",
      how: "`mvn install` in `runtimes/jvm` or copy the single source file",
    },
    csharp: {
      label: "C#",
      dir: "runtimes/dotnet",
      how: "a `ProjectReference` to `runtimes/dotnet` or copy the single source file",
    },
    php: {
      label: "PHP",
      dir: "runtimes/php",
      how: "a Composer `path` repository pointing to `runtimes/php` or copy the single source file",
    },
    ruby: { label: "Ruby", dir: "runtimes/ruby", how: "`gem build` in `runtimes/ruby` or copy the single source file" },
  };
  const lines = [];
  for (const id of ids) {
    const s = specs[id];
    if (!s) continue;
    lines.push(
      `${s.label} runtime: not yet published to a package registry; add it from \`${s.dir}\` in the Callsign repository (${s.how}; see \`runtimes/examples\` and \`docs/languages.md\`).`,
    );
  }
  if (lines.length > 0) {
    lines.push(
      `\`callsign setup\` will skip rewriting source files until the runtime is added; once added, run \`${runnerCmd} generate\` and \`${runnerCmd} check\`.`,
    );
  }
  return lines;
}
function tokenizeGoModLine(line) {
  const tokens = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    if (line[i] === "/" && line[i + 1] === "/") break;
    if (line[i] === '"' || line[i] === "`") {
      const q = line[i++];
      let tok = "";
      while (i < line.length && line[i] !== q) {
        if (q === '"' && line[i] === "\\" && i + 1 < line.length) i++;
        tok += line[i++];
      }
      if (i < line.length && line[i] === q) i++;
      tokens.push(tok);
    } else if (line[i] === "=" && line[i + 1] === ">") {
      tokens.push("=>");
      i += 2;
    } else if (line[i] === "(" || line[i] === ")") {
      tokens.push(line[i++]);
    } else {
      let tok = "";
      while (
        i < line.length &&
        !/[\s()"`]/.test(line[i]) &&
        !(line[i] === "/" && line[i + 1] === "/") &&
        !(line[i] === "=" && line[i + 1] === ">")
      ) {
        tok += line[i++];
      }
      tokens.push(tok);
    }
  }
  return tokens;
}
function inspectGoMod(text, modulePath) {
  let requiredVersion = null;
  let replaceTarget = null;
  let block = null;
  for (const raw of (text || "").split(/\r?\n/)) {
    const tokens = tokenizeGoModLine(raw);
    if (tokens.length === 0) continue;
    if (block) {
      if (tokens[0] === ")") {
        block = null;
        continue;
      }
      if (block === "require" && tokens[0] === modulePath && tokens[1]) {
        requiredVersion = tokens[1];
      } else if (block === "replace" && tokens[0] === modulePath) {
        const arrow = tokens.indexOf("=>");
        if (arrow !== -1 && tokens[arrow + 1]) replaceTarget = tokens[arrow + 1];
      }
      continue;
    }
    if (tokens[0] === "require" || tokens[0] === "replace") {
      const kind = tokens[0];
      if (tokens[1] === "(") {
        if (!tokens.includes(")")) block = kind;
        continue;
      }
      if (kind === "require" && tokens[1] === modulePath && tokens[2]) {
        requiredVersion = tokens[2];
      } else if (kind === "replace" && tokens[1] === modulePath) {
        const arrow = tokens.indexOf("=>");
        if (arrow !== -1 && tokens[arrow + 1]) replaceTarget = tokens[arrow + 1];
      }
    }
  }
  return { requiredVersion, replaceTarget };
}
// installer-pure-helpers:end

function snapshotFiles(dir, files) {
  const snapshot = {};
  for (const f of files) {
    const p = join(dir, f);
    snapshot[f] = existsSync(p) ? readFileSync(p) : null;
  }
  return snapshot;
}

function restoreFiles(dir, snapshot) {
  for (const [f, data] of Object.entries(snapshot)) {
    const p = join(dir, f);
    if (data !== null) writeFileSync(p, data);
    else rmSync(p, { force: true });
  }
}

function snapshotProjectFiles(dir, wsPackages = []) {
  const files = [...PROJECT_FILES];
  for (const wsPkg of wsPackages) {
    files.push(`${wsPkg.dir}/package.json`, `${wsPkg.dir}/package-lock.json`);
  }
  return snapshotFiles(dir, files);
}

function restoreProjectFiles(dir, snapshot) {
  restoreFiles(dir, snapshot);
}

function collectDirsWithFile(root, targetFile, rel = "", out = []) {
  let entries;
  try {
    entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    if (e.name.startsWith(".") || /^(node_modules|dist|build|out|coverage|target|vendor)$/.test(e.name)) continue;
    const sub = rel ? `${rel}/${e.name}` : e.name;
    if (existsSync(join(root, sub, targetFile))) out.push(sub);
    collectDirsWithFile(root, targetFile, sub, out);
  }
  return out;
}

function readJsonObj(filePath, jsonc = false) {
  try {
    const raw = readFileSync(filePath, "utf8");
    const v = JSON.parse(jsonc ? stripJsoncComments(raw) : raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function discoverWorkspacePackages(dir) {
  let declared = null;
  const pnpmPath = join(dir, "pnpm-workspace.yaml");
  if (existsSync(pnpmPath)) {
    try {
      declared = { source: "pnpm-workspace.yaml", patterns: parsePnpmWorkspaceText(readFileSync(pnpmPath, "utf8")) };
    } catch {}
  }
  if (!declared) {
    const pkg = readJsonObj(join(dir, "package.json"));
    const ws = pkg?.workspaces;
    const list = Array.isArray(ws) ? ws : ws && typeof ws === "object" ? ws.packages : undefined;
    if (Array.isArray(list)) {
      declared = { source: "package.json", patterns: list.filter((p) => typeof p === "string" && p.length > 0) };
    }
  }
  if (!declared) {
    const lerna = readJsonObj(join(dir, "lerna.json"));
    if (lerna) {
      const pkgs = Array.isArray(lerna.packages)
        ? lerna.packages.filter((p) => typeof p === "string" && p.length > 0)
        : lerna.useWorkspaces === true
          ? null
          : ["packages/*"];
      if (pkgs) declared = { source: "lerna.json", patterns: pkgs };
    }
  }
  if (!declared) {
    const rush = readJsonObj(join(dir, "rush.json"), true);
    if (rush && Array.isArray(rush.projects)) {
      const folders = rush.projects.map((p) => p?.projectFolder).filter((p) => typeof p === "string" && p.length > 0);
      declared = { source: "rush.json", patterns: folders };
    }
  }
  if (!declared && existsSync(join(dir, "nx.json"))) {
    const nxDirs = collectDirsWithFile(dir, "project.json")
      .filter((d) => existsSync(join(dir, d, "package.json")))
      .sort();
    const packages = nxDirs.map((d) => ({
      dir: d,
      name:
        typeof readJsonObj(join(dir, d, "package.json"))?.name === "string"
          ? readJsonObj(join(dir, d, "package.json")).name
          : null,
    }));
    return packages.length > 0 ? { source: "nx.json", packages } : null;
  }
  if (!declared || declared.patterns.length === 0) return null;
  const allDirs = collectDirsWithFile(dir, "package.json");
  const matched = matchWorkspaceDirs(allDirs, declared.patterns).sort();
  const packages = matched.map((d) => {
    const pkg = readJsonObj(join(dir, d, "package.json"));
    return { dir: d, name: typeof pkg?.name === "string" ? pkg.name : null };
  });
  return packages.length > 0 ? { source: declared.source, packages } : null;
}

function isBerryYarn(dir) {
  try {
    const r = spawnCommand("yarn", ["--version"], { encoding: "utf8", windowsShell: true });
    const major = yarnMajorFromVersion(r.stdout || "");
    if (major) return major >= 2;
  } catch {}
  try {
    if (isBerryYarnLockText(readFileSync(join(dir, "yarn.lock"), "utf8"))) return true;
  } catch {}
  return existsSync(join(dir, ".yarnrc.yml"));
}

function workspaceRootFlag(dir, pm) {
  let pkgWorkspaces = false;
  try {
    pkgWorkspaces = Boolean(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).workspaces);
  } catch {}
  return workspaceRootFlagFor({
    pm,
    berry: pm === "yarn" && isBerryYarn(dir),
    hasPnpmWorkspace: existsSync(join(dir, "pnpm-workspace.yaml")),
    pkgWorkspaces,
  });
}

function rewriteRecordedSpecs(dir, pm, items) {
  const berry = pm === "yarn" && isBerryYarn(dir);
  const kind =
    pm === "npm" ? "npm" : pm === "pnpm" ? "pnpm" : pm === "bun" ? "bun" : berry ? "yarn-berry" : "yarn-classic";
  const lockName = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock", bun: "bun.lock" }[pm];
  if (pm === "bun" && !existsSync(join(dir, "bun.lock")) && existsSync(join(dir, "bun.lockb"))) {
    throw new Error(
      "bun.lockb is a binary lockfile and cannot be rewritten to the release URL safely; run `bun install` once to migrate it to bun.lock, then re-run the installer",
    );
  }
  const pkgPath = join(dir, "package.json");
  const lockPath = join(dir, lockName);
  let pkgText = readFileSync(pkgPath, "utf8");
  let lockText = readFileSync(lockPath, "utf8");
  const pkg = JSON.parse(pkgText);
  const lock = kind === "npm" ? JSON.parse(lockText) : null;
  const checksums = new Map();
  for (const item of items) {
    const spec = packageJsonSpec(pkg, item.name);
    if (!spec) throw new Error(`${lockName}: no ${item.name} spec recorded by ${pm}`);
    pkgText = replaceAllText(pkgText, escapeJsonStringContent(spec), escapeJsonStringContent(item.url));
    if (kind === "npm") {
      item.specs = npmLockSpecStrings(lock, item.name);
      const integrity = npmLockIntegrity(lock, item.name);
      if (!integrity) throw new Error(`package-lock.json: no integrity recorded for ${item.name}`);
      if (integrity !== item.sha512)
        throw new Error(`package-lock.json integrity for ${item.name} does not match the verified tarball`);
    }
    if (kind === "yarn-berry")
      checksums.set(
        item.name,
        findYarnBerryChecksum(lockText, `"${item.name}@file:`) ?? findYarnBerryChecksum(lockText, `"${item.name}@`),
      );
  }
  for (const item of items) {
    const forms = localSpecForms(item.localPath, relative(dir, item.localPath));
    item.forms = forms;
    lockText = rewriteTextLockfile(lockText, kind, item, forms);
  }
  // Verify before writing anything back: URL recorded, no local path left, integrity unchanged.
  const newPkg = JSON.parse(pkgText);
  for (const item of items) {
    if (packageJsonSpec(newPkg, item.name) !== item.url)
      throw new Error(`package.json: ${item.name} was not rewritten to its release URL`);
    if (!lockText.includes(item.url)) throw new Error(`${lockName}: ${item.name} was not rewritten to its release URL`);
    for (const form of item.forms) {
      if (lockText.includes(form))
        throw new Error(`${lockName}: local tarball path for ${item.name} remains after rewriting (${form})`);
    }
    if (kind === "pnpm" && pnpmFileSpecPattern(item.localPath).test(lockText)) {
      throw new Error(`${lockName}: a file: path for ${item.name} remains after rewriting`);
    }
    if (kind === "yarn-berry") {
      if (new RegExp(`"${escapeRegExp(item.name)}@file:`).test(lockText))
        throw new Error(`${lockName}: a file: descriptor for ${item.name} remains after rewriting`);
      const after = findYarnBerryChecksum(lockText, `"${item.name}@${item.url}"`);
      if (!after || after !== checksums.get(item.name))
        throw new Error(`${lockName}: checksum for ${item.name} changed while rewriting`);
    } else if (kind === "pnpm" && !lockText.includes(`integrity: ${item.sha512}`)) {
      throw new Error(`${lockName}: no integrity for ${item.name} matching the verified tarball`);
    } else if (kind === "bun" && !lockText.includes(item.sha512)) {
      throw new Error(`${lockName}: no integrity for ${item.name} matching the verified tarball`);
    } else if (kind === "yarn-classic" && !lockText.includes(`${item.url}#${item.sha1}`)) {
      throw new Error(`${lockName}: ${item.name} is not pinned to the verified tarball's SHA-1`);
    }
  }
  if (kind === "npm") {
    const newLock = JSON.parse(lockText);
    for (const item of items) {
      if (npmLockIntegrity(newLock, item.name) !== item.sha512)
        throw new Error(`package-lock.json integrity for ${item.name} changed while rewriting`);
      if (npmLockSpecStrings(newLock, item.name).some((s) => s !== item.url))
        throw new Error(`package-lock.json: a spec for ${item.name} does not point at its release URL`);
    }
  }
  writeFileSync(pkgPath, pkgText);
  writeFileSync(lockPath, lockText);
}

function rewriteRecordedWorkspaceSpecs(dir, pm, wsPackages, cliItem, runtimeItem) {
  const berry = pm === "yarn" && isBerryYarn(dir);
  const kind =
    pm === "npm" ? "npm" : pm === "pnpm" ? "pnpm" : pm === "bun" ? "bun" : berry ? "yarn-berry" : "yarn-classic";
  const lockName = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock", bun: "bun.lock" }[pm];
  if (pm === "bun" && !existsSync(join(dir, "bun.lock")) && existsSync(join(dir, "bun.lockb"))) {
    throw new Error(
      "bun.lockb is a binary lockfile and cannot be rewritten to the release URL safely; run `bun install` once to migrate it to bun.lock, then re-run the installer",
    );
  }
  const items = [cliItem, runtimeItem];
  const rootPkgPath = join(dir, "package.json");
  const lockPath = join(dir, lockName);
  let rootPkgText = readFileSync(rootPkgPath, "utf8");
  let lockText = readFileSync(lockPath, "utf8");
  const rootPkg = JSON.parse(rootPkgText);
  const lock = kind === "npm" ? JSON.parse(lockText) : null;
  const checksums = new Map();

  // Rewrite root package.json (@callsign/cli)
  const cliSpec = packageJsonSpec(rootPkg, cliItem.name);
  if (!cliSpec) throw new Error(`package.json: no ${cliItem.name} spec recorded by ${pm}`);
  rootPkgText = replaceAllText(rootPkgText, escapeJsonStringContent(cliSpec), escapeJsonStringContent(cliItem.url));
  const cliFormsSet = new Set(localSpecForms(cliItem.localPath, relative(dir, cliItem.localPath)));
  if (cliSpec !== cliItem.url) {
    cliFormsSet.add(cliSpec);
    cliFormsSet.add(toPosix(cliSpec));
  }

  // Rewrite each workspace package's package.json (@callsign/runtime)
  const rewrittenPkgs = [];
  const runtimeFormsSet = new Set(localSpecForms(runtimeItem.localPath, relative(dir, runtimeItem.localPath)));
  for (const wsPkg of wsPackages) {
    const pkgPath = join(dir, wsPkg.dir, "package.json");
    let pkgText = readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(pkgText);
    const spec = packageJsonSpec(pkg, runtimeItem.name);
    if (!spec) throw new Error(`${wsPkg.dir}/package.json: no ${runtimeItem.name} spec recorded by ${pm}`);
    pkgText = replaceAllText(pkgText, escapeJsonStringContent(spec), escapeJsonStringContent(runtimeItem.url));
    if (spec !== runtimeItem.url) {
      runtimeFormsSet.add(spec);
      runtimeFormsSet.add(toPosix(spec));
    }
    for (const form of localSpecForms(runtimeItem.localPath, relative(join(dir, wsPkg.dir), runtimeItem.localPath))) {
      runtimeFormsSet.add(form);
    }
    rewrittenPkgs.push({ dir: wsPkg.dir, path: pkgPath, text: pkgText });
  }

  for (const item of items) {
    if (kind === "npm") {
      item.specs = npmLockSpecStrings(lock, item.name);
      const integrities = npmLockIntegrities(lock, item.name);
      if (integrities.length === 0) throw new Error(`package-lock.json: no integrity recorded for ${item.name}`);
      if (integrities.some((i) => i !== item.sha512))
        throw new Error(`package-lock.json integrity for ${item.name} does not match the verified tarball`);
    }
    if (kind === "yarn-berry")
      checksums.set(
        item.name,
        findYarnBerryChecksum(lockText, `"${item.name}@file:`) ?? findYarnBerryChecksum(lockText, `"${item.name}@`),
      );
  }

  cliItem.forms = [...cliFormsSet].sort((a, b) => b.length - a.length);
  runtimeItem.forms = [...runtimeFormsSet].sort((a, b) => b.length - a.length);
  for (const item of items) {
    lockText = rewriteTextLockfile(lockText, kind, item, item.forms);
  }

  // Verify before writing anything back: URLs recorded, no local path left, integrity unchanged.
  if (packageJsonSpec(JSON.parse(rootPkgText), cliItem.name) !== cliItem.url) {
    throw new Error(`package.json: ${cliItem.name} was not rewritten to its release URL`);
  }
  for (const p of rewrittenPkgs) {
    if (packageJsonSpec(JSON.parse(p.text), runtimeItem.name) !== runtimeItem.url) {
      throw new Error(`${p.dir}/package.json: ${runtimeItem.name} was not rewritten to its release URL`);
    }
  }
  for (const item of items) {
    if (!lockText.includes(item.url)) throw new Error(`${lockName}: ${item.name} was not rewritten to its release URL`);
    for (const form of item.forms) {
      if (lockText.includes(form))
        throw new Error(`${lockName}: local tarball path for ${item.name} remains after rewriting (${form})`);
    }
    if (kind === "pnpm" && pnpmFileSpecPattern(item.localPath).test(lockText)) {
      throw new Error(`${lockName}: a file: path for ${item.name} remains after rewriting`);
    }
    if (kind === "yarn-berry") {
      if (new RegExp(`"${escapeRegExp(item.name)}@file:`).test(lockText))
        throw new Error(`${lockName}: a file: descriptor for ${item.name} remains after rewriting`);
      const after = findYarnBerryChecksum(lockText, `"${item.name}@${item.url}"`);
      if (!after || after !== checksums.get(item.name))
        throw new Error(`${lockName}: checksum for ${item.name} changed while rewriting`);
    } else if (kind === "pnpm" && !lockText.includes(`integrity: ${item.sha512}`)) {
      throw new Error(`${lockName}: no integrity for ${item.name} matching the verified tarball`);
    } else if (kind === "bun" && !lockText.includes(item.sha512)) {
      throw new Error(`${lockName}: no integrity for ${item.name} matching the verified tarball`);
    } else if (kind === "yarn-classic" && !lockText.includes(`${item.url}#${item.sha1}`)) {
      throw new Error(`${lockName}: ${item.name} is not pinned to the verified tarball's SHA-1`);
    }
  }
  if (kind === "npm") {
    const newLock = JSON.parse(lockText);
    for (const item of items) {
      const integrities = npmLockIntegrities(newLock, item.name);
      if (integrities.length === 0 || integrities.some((i) => i !== item.sha512)) {
        throw new Error(`package-lock.json integrity for ${item.name} changed while rewriting`);
      }
      if (npmLockSpecStrings(newLock, item.name).some((s) => s !== item.url)) {
        throw new Error(`package-lock.json: a spec for ${item.name} does not point at its release URL`);
      }
    }
  }
  writeFileSync(rootPkgPath, rootPkgText);
  for (const p of rewrittenPkgs) writeFileSync(p.path, p.text);
  writeFileSync(lockPath, lockText);
}

function detectPython(dir) {
  const markers = [
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "Pipfile",
    "uv.lock",
    "poetry.lock",
    "pdm.lock",
  ];
  if (markers.some((m) => existsSync(join(dir, m)))) return true;
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && (/^requirements.*\.txt$/i.test(e.name) || /\.pyw?$/i.test(e.name))))
      return true;
    for (const e of entries) {
      if (
        !e.isDirectory() ||
        e.name.startsWith(".") ||
        /^(node_modules|venv|__pycache__|dist|build|target|vendor)$/.test(e.name)
      )
        continue;
      if (readdirSync(join(dir, e.name)).some((f) => /\.pyw?$/i.test(f))) return true;
    }
  } catch {}
  return false;
}

function detectGo(dir) {
  if (existsSync(join(dir, "go.mod"))) return true;
  try {
    return readdirSync(dir).some((f) => f.endsWith(".go"));
  } catch {
    return false;
  }
}

function collectProjectFiles(dir, depth = 0, prefix = "") {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isFile()) out.push(rel);
    else if (
      e.isDirectory() &&
      depth < 2 &&
      !e.name.startsWith(".") &&
      !/^(node_modules|venv|__pycache__|dist|build|target|vendor|bin|obj)$/.test(e.name)
    ) {
      out.push(...collectProjectFiles(join(dir, e.name), depth + 1, rel));
    }
  }
  return out;
}

function detectManualRuntimes(dir) {
  return detectManualRuntimeIds(collectProjectFiles(dir));
}

function printManualRuntimeGuidance(ids, runnerCmd) {
  for (const line of manualRuntimeGuidance(ids, runnerCmd)) console.log(line);
}

function findVenvPython(dir) {
  const sub = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  const candidates = [
    ...(process.env.CALLSIGN_PYTHON ? [process.env.CALLSIGN_PYTHON] : []),
    ...(process.env.VIRTUAL_ENV ? [join(process.env.VIRTUAL_ENV, ...sub)] : []),
    join(dir, ".venv", ...sub),
    join(dir, "venv", ...sub),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function installPythonRuntime(dir, wheelPath, wheelUrl, vendor) {
  const vendoredPath = join(dir, "callsign", "__init__.py");
  const topLevelPath = join(dir, "callsign.py");
  const isVendored = existsSync(vendoredPath);

  if (vendor || isVendored) {
    if (!wheelPath) {
      console.log(
        `Vendored Python runtime detected at callsign/__init__.py, but no wheel was downloaded.\n` +
          `  Update it manually from runtimes/python/src/callsign/__init__.py (v${VERSION}).`,
      );
      return;
    }
    const bytes = extractZipEntry(readFileSync(wheelPath), "callsign/__init__.py");
    if (isVendored) {
      const existing = readFileSync(vendoredPath);
      if (existing.equals(bytes)) {
        console.log(`Vendored Python runtime at callsign/__init__.py is already up to date (${VERSION}).`);
        return;
      }
      writeFileAtomic(vendoredPath, bytes);
      console.log(`Updated vendored Python runtime at callsign/__init__.py to ${VERSION}.`);
      return;
    }
    writeFileAtomic(vendoredPath, bytes);
    console.log("Vendored Python runtime at callsign/__init__.py.");
    return;
  }
  if (existsSync(topLevelPath)) {
    console.log(
      `Local callsign.py detected; leaving it unchanged.\n` +
        `  To update it to Callsign ${VERSION}, replace callsign.py manually from runtimes/python/src/callsign/__init__.py\n` +
        `  or re-run with --vendor-python to vendor callsign/__init__.py instead.`,
    );
    return;
  }
  if (!wheelPath) {
    console.log(
      `Python runtime: add to dependencies:\n  pip install "callsign-runtime @ git+https://github.com/EvanGribar/Callsign.git@v${VERSION}#subdirectory=runtimes/python"`,
    );
    return;
  }
  const venvPy = findVenvPython(dir);
  const uvOk = spawnCommand("uv", ["--version"], { stdio: "ignore", windowsShell: true }).status === 0;
  if (uvOk && (venvPy || existsSync(join(dir, "uv.lock")))) {
    const argv = ["pip", "install", "--no-deps", ...(venvPy ? ["--python", venvPy] : []), wheelPath];
    if (spawnCommand("uv", argv, { cwd: dir, stdio: "inherit", windowsShell: true }).status === 0) {
      console.log(`Installed callsign-runtime ${VERSION} into Python environment via uv.`);
      return;
    }
  }
  if (venvPy) {
    if (
      spawnCommand(venvPy, ["-m", "pip", "install", "--no-deps", "--quiet", wheelPath], { cwd: dir, stdio: "inherit" })
        .status === 0
    ) {
      console.log(`Installed callsign-runtime ${VERSION} into ${venvPy}.`);
      return;
    }
  }
  console.log(
    `Python runtime verified (${FILES.python.name}, SHA-256 ${FILES.python.sha256.slice(0, 12)}...).\n` +
      `  No active virtualenv was updated; install it into your environment or dependency file:\n` +
      `    pip install "${wheelUrl}"\n` +
      `  Or re-run with --vendor-python to write callsign/__init__.py directly into this repository.`,
  );
}

function installGoRuntime(dir) {
  const modPath = join(dir, "go.mod");
  if (!existsSync(modPath)) {
    console.log(`Go runtime: initialize a module (\`go mod init ...\`), then run \`go get ${GO_MODULE}@v${VERSION}\`.`);
    return;
  }
  const targetVersion = `v${VERSION}`;
  const replaceDir = process.env.CALLSIGN_GO_REPLACE;
  const state = inspectGoMod(readFileSync(modPath, "utf8"), GO_MODULE);
  const hasMatchingReplace = Boolean(
    replaceDir &&
      state.requiredVersion &&
      state.replaceTarget &&
      (state.replaceTarget === replaceDir || resolve(dir, state.replaceTarget) === resolve(dir, replaceDir)),
  );
  if (replaceDir ? hasMatchingReplace : state.requiredVersion === targetVersion && !state.replaceTarget) {
    console.log(
      replaceDir
        ? `Go runtime already wired in go.mod (${replaceDir}).`
        : `Go runtime already at ${GO_MODULE}@${targetVersion} in go.mod.`,
    );
    return;
  }
  const goBin = process.env.CALLSIGN_GO || "go";
  if (spawnCommand(goBin, ["version"], { stdio: "ignore", windowsShell: true }).status === 0) {
    const snapshot = snapshotFiles(dir, ["go.mod", "go.sum"]);
    try {
      if (replaceDir) {
        const editArgs = ["mod", "edit", `-require=${GO_MODULE}@v0.0.0`, `-replace=${GO_MODULE}=${replaceDir}`];
        const r = spawnCommand(goBin, editArgs, { cwd: dir, stdio: "inherit", windowsShell: true });
        if (r.status === 0) {
          console.log(`Wired Go runtime in go.mod (${replaceDir}).`);
          return;
        }
      } else {
        const getArgs = ["get", `${GO_MODULE}@${targetVersion}`];
        const r = spawnCommand(goBin, getArgs, { cwd: dir, stdio: "inherit", windowsShell: true });
        if (r.status === 0) {
          console.log(`${state.requiredVersion ? "Updated" : "Added"} ${GO_MODULE}@${targetVersion} in go.mod.`);
          return;
        }
      }
      restoreFiles(dir, snapshot);
    } catch (e) {
      restoreFiles(dir, snapshot);
      throw e;
    }
    console.log(
      `Go runtime update failed; restored go.mod and go.sum unchanged. Run manually:\n  go get ${GO_MODULE}@${targetVersion}`,
    );
    return;
  }
  console.log(
    `Go runtime: ${state.requiredVersion ? "update" : "add it to"} go.mod with:\n  go get ${GO_MODULE}@${targetVersion}`,
  );
}

/** Extract one entry from a ZIP archive via its central directory (used for --vendor-python). */
function extractZipEntry(zip, targetName) {
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) !== 0x06054b50) continue;
    const total = zip.readUInt16LE(i + 10);
    let pos = zip.readUInt32LE(i + 16);
    for (let n = 0; n < total && pos + 46 <= zip.length; n++) {
      if (zip.readUInt32LE(pos) !== 0x02014b50) break;
      const method = zip.readUInt16LE(pos + 10);
      const compSize = zip.readUInt32LE(pos + 20);
      const nameLen = zip.readUInt16LE(pos + 28);
      const extraLen = zip.readUInt16LE(pos + 30);
      const commentLen = zip.readUInt16LE(pos + 32);
      const localOff = zip.readUInt32LE(pos + 42);
      const name = zip.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
      pos += 46 + nameLen + extraLen + commentLen;
      if (name !== targetName) continue;
      const lName = zip.readUInt16LE(localOff + 26);
      const lExtra = zip.readUInt16LE(localOff + 28);
      const slice = zip.subarray(localOff + 30 + lName + lExtra, localOff + 30 + lName + lExtra + compSize);
      if (method === 0) return slice;
      if (method === 8) return inflateRawSync(slice);
      throw new Error(`unsupported zip compression method ${method}`);
    }
    break;
  }
  throw new Error(`${targetName} not found in archive`);
}

function lockfileDirs(dir) {
  const dirs = [];
  for (let d = dir; ; d = dirname(d)) {
    dirs.push(d);
    if (existsSync(join(d, ".git")) || dirname(d) === d) return dirs;
  }
}

function detectPackageManager(dir) {
  const order = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["package-lock.json", "npm"],
  ];
  for (const d of lockfileDirs(dir)) for (const [file, name] of order) if (existsSync(join(d, file))) return name;
  const declared = (() => {
    try {
      return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).packageManager?.split("@")[0];
    } catch {
      return undefined;
    }
  })();
  return ["pnpm", "yarn", "bun", "npm"].includes(declared) ? declared : "npm";
}

function findCli(dir) {
  const local = join(resolve(dir), ".callsign", "cli", "node_modules", "@callsign", "cli", "dist", "bin.js");
  if (existsSync(local)) return local;
  for (let d = resolve(dir); ; d = dirname(d)) {
    const bin = join(d, "node_modules", "@callsign", "cli", "dist", "bin.js");
    if (existsSync(bin)) return bin;
    if (dirname(d) === d) return null;
  }
}
