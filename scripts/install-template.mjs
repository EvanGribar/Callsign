#!/usr/bin/env node
// Callsign __VERSION__ installer. Callsign is not on the npm registry: this script installs the
// CLI (and runtime library for JS, Python or Go) from this release's GitHub artifacts and then
// runs `callsign setup`.
//
//   node callsign-install.mjs [--namespace APP] [--ci none] [--no-agents] [--no-setup] [--no-runtime] [--vendor-python]
//
// Run it in the project folder. It
//   1. downloads the release artifacts needed for this project and checks every SHA-256 hash below,
//   2. for JS/TS (package.json present): installs @callsign/runtime and @callsign/cli with npm,
//      pnpm, yarn or bun; otherwise installs @callsign/cli into .callsign/cli/ so no package.json
//      or node_modules pollutes a Python or Go repository,
//   3. for Python or Go: installs the SHA-256-verified Python wheel into a project virtualenv (or
//      vendors callsign/__init__.py with --vendor-python) and adds the Go module with `go get`, or
//      prints the exact dependency line if no toolchain/venv is active,
//   4. runs `callsign setup` with the arguments you gave.
// It changes nothing outside the project except a temporary download folder.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

const VERSION = "__VERSION__";
const BASE = process.env.CALLSIGN_RELEASE_BASE_URL?.replace(/\/+$/, "") || "__BASE__";
const FILES = {
  runtime: { name: `callsign-runtime-${VERSION}.tgz`, sha256: "__RUNTIME_SHA__" },
  cli: { name: `callsign-cli-${VERSION}.tgz`, sha256: "__CLI_SHA__" },
  python: { name: "__PYTHON_WHEEL__", sha256: "__PYTHON_WHEEL_SHA__" },
};
const GO_MODULE = "github.com/EvanGribar/Callsign/runtimes/go/callsign";

const fail = (msg) => {
  console.error(`callsign-install: ${msg}`);
  process.exit(1);
};
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) fail(`Node.js 22.12 or newer is required (this is ${process.versions.node}).`);

const args = process.argv.slice(2);
const noSetup = args.includes("--no-setup");
const noRuntime = args.includes("--no-runtime");
const vendorPython = args.includes("--vendor-python");
const setupArgs = args.filter((a) => a !== "--no-setup" && a !== "--no-runtime" && a !== "--vendor-python");
if (setupArgs.some((a) => a === "-h" || a === "--help")) {
  console.log("Usage: node callsign-install.mjs [--namespace APP] [--ci none] [--no-agents] [--no-setup] [--no-runtime] [--vendor-python]");
  process.exit(0);
}

const project = process.cwd();
const hasJs = existsSync(join(project, "package.json"));
const hasPython = !noRuntime && detectPython(project);
const hasGo = !noRuntime && detectGo(project);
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
    downloaded[key] = dest;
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
    const inWorkspaceRoot = existsSync(join(project, "pnpm-workspace.yaml")) ? ["-w"] : [];
    const plans = {
      npm: [["install", urls.runtime], ["install", "--save-dev", urls.cli]],
      pnpm: [["add", ...inWorkspaceRoot, urls.runtime], ["add", "-D", ...inWorkspaceRoot, urls.cli]],
      yarn: [["add", urls.runtime], ["add", "-D", urls.cli]],
      bun: [["add", urls.runtime], ["add", "-d", urls.cli]],
    };
    for (const a of plans[pm]) run(pm, a);
  } else {
    installLocalCli(project, urls.cli);
  }

  // 3. Install Python and Go runtimes when detected.
  if (hasPython) installPythonRuntime(project, downloaded.python, urls.python, vendorPython);
  if (hasGo) installGoRuntime(project);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// 4. Set up.
const runnerCmd = hasJs ? "callsign" : "node .callsign/cli/callsign.js";
if (noSetup) {
  console.log(`Installed. Next: run \`${runnerCmd} setup\` (see https://github.com/EvanGribar/Callsign/blob/v${VERSION}/docs/cli.md).`);
  process.exit(0);
}
const bin = findCli(project);
if (!bin) fail("installed, but could not find @callsign/cli in node_modules. Run `callsign setup` yourself.");
const r = spawnSync(process.execPath, [bin, "setup", ...setupArgs], { cwd: project, stdio: "inherit" });
process.exit(r.status ?? 1);

function run(cmd, argv, cwd = project) {
  const r = spawnSync(cmd, argv, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) fail(`\`${cmd} ${argv[0]}\` failed (exit ${r.status}).`);
}

function installLocalCli(dir, cliUrl) {
  const cliDir = join(dir, ".callsign", "cli");
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(join(cliDir, ".gitignore"), "node_modules/\n");
  writeFileSync(
    join(cliDir, "package.json"),
    JSON.stringify({ name: "callsign-cli-local", private: true, type: "module", dependencies: { "@callsign/cli": cliUrl } }, null, 2) + "\n",
  );
  writeFileSync(join(cliDir, "callsign.js"), '#!/usr/bin/env node\nimport "./node_modules/@callsign/cli/dist/bin.js";\n');
  run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], cliDir);
  console.log("Installed @callsign/cli into .callsign/cli/ (run with `node .callsign/cli/callsign.js`).");
}

function detectPython(dir) {
  const markers = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile", "uv.lock", "poetry.lock", "pdm.lock"];
  if (markers.some((m) => existsSync(join(dir, m)))) return true;
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && (/^requirements.*\.txt$/i.test(e.name) || /\.pyw?$/i.test(e.name)))) return true;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || /^(node_modules|venv|__pycache__|dist|build|target|vendor)$/.test(e.name)) continue;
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
  if (vendor && wheelPath) {
    const bytes = extractZipEntry(readFileSync(wheelPath), "callsign/__init__.py");
    mkdirSync(join(dir, "callsign"), { recursive: true });
    writeFileSync(join(dir, "callsign", "__init__.py"), bytes);
    console.log("Vendored Python runtime at callsign/__init__.py.");
    return;
  }
  if (existsSync(join(dir, "callsign.py")) || existsSync(join(dir, "callsign", "__init__.py"))) {
    console.log("Python runtime already present locally.");
    return;
  }
  if (!wheelPath) {
    console.log(`Python runtime: add to dependencies:\n  pip install "callsign-runtime @ git+https://github.com/EvanGribar/Callsign.git@v${VERSION}#subdirectory=runtimes/python"`);
    return;
  }
  const venvPy = findVenvPython(dir);
  const uvOk = spawnSync("uv", ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).status === 0;
  if (uvOk && (venvPy || existsSync(join(dir, "uv.lock")))) {
    const argv = ["pip", "install", "--no-deps", ...(venvPy ? ["--python", venvPy] : []), wheelPath];
    if (spawnSync("uv", argv, { cwd: dir, stdio: "inherit", shell: process.platform === "win32" }).status === 0) {
      console.log(`Installed callsign-runtime ${VERSION} into Python environment via uv.`);
      return;
    }
  }
  if (venvPy) {
    if (spawnSync(venvPy, ["-m", "pip", "install", "--no-deps", "--quiet", wheelPath], { cwd: dir, stdio: "inherit" }).status === 0) {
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
  if (readFileSync(modPath, "utf8").includes(GO_MODULE)) {
    console.log("Go runtime already declared in go.mod.");
    return;
  }
  const goBin = process.env.CALLSIGN_GO || "go";
  if (spawnSync(goBin, ["version"], { stdio: "ignore" }).status === 0) {
    const replaceDir = process.env.CALLSIGN_GO_REPLACE;
    if (replaceDir) {
      const r = spawnSync(goBin, ["mod", "edit", `-require=${GO_MODULE}@v0.0.0`, `-replace=${GO_MODULE}=${replaceDir}`], { cwd: dir, stdio: "inherit" });
      if (r.status === 0) {
        console.log(`Wired Go runtime in go.mod (${replaceDir}).`);
        return;
      }
    } else if (spawnSync(goBin, ["get", `${GO_MODULE}@v${VERSION}`], { cwd: dir, stdio: "inherit" }).status === 0) {
      console.log(`Added ${GO_MODULE}@v${VERSION} to go.mod.`);
      return;
    }
  }
  console.log(`Go runtime: add it to go.mod with:\n  go get ${GO_MODULE}@v${VERSION}`);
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
  const order = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]];
  for (const d of lockfileDirs(dir)) for (const [file, name] of order) if (existsSync(join(d, file))) return name;
  const declared = (() => {
    try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).packageManager?.split("@")[0]; } catch { return undefined; }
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
