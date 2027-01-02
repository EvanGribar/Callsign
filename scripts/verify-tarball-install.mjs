#!/usr/bin/env node
// Proves that Callsign installs cleanly from release tarball URLs, without the npm registry
// publishing anything of ours and without the pnpm workspace.
//
// It copies examples/nextjs-app to a temporary directory outside the repository, points its
// @callsign/* dependencies at tarball URLs, then:
//   1. installs and writes a lockfile, and checks the lockfile pins each URL with an integrity hash;
//   2. deletes node_modules and reinstalls from the lockfile alone (npm ci / --frozen-lockfile);
//   3. runs `callsign check`, a Next.js production build and the demo's end-to-end test.
//
// Usage:
//   node scripts/verify-tarball-install.mjs --base-url <url> [--pm npm|pnpm|yarn|bun] [--keep]
//     Uses <url>/callsign-cli-<version>.tgz and <url>/callsign-runtime-<version>.tgz, for example
//     https://github.com/EvanGribar/Callsign/releases/download/v0.1.0
//   node scripts/verify-tarball-install.mjs --serve <dir> [--pm npm|pnpm|yarn|bun] [--keep]
//     Serves the tarballs in <dir> (from `pnpm pack:release`) over local HTTP, so the same
//     URL-based install can be tested before a release exists.
import { spawn } from "node:child_process";
import { cpSync, createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const repoRoot = resolve(import.meta.dirname, "..");
const { values: args } = parseArgs({
  options: {
    "base-url": { type: "string" },
    serve: { type: "string" },
    pm: { type: "string", default: "npm" },
    keep: { type: "boolean", default: false },
  },
});
if (!args["base-url"] === !args.serve) fail("Pass exactly one of --base-url <url> or --serve <dir>.");
if (!["npm", "pnpm", "yarn", "bun"].includes(args.pm)) fail(`--pm must be npm, pnpm, yarn or bun, got ${args.pm}`);

const version = JSON.parse(readFileSync(join(repoRoot, "packages/runtime/package.json"), "utf8")).version;
const tarballs = { cli: `callsign-cli-${version}.tgz`, runtime: `callsign-runtime-${version}.tgz` };

let server;
let baseUrl = args["base-url"]?.replace(/\/+$/, "");
if (args.serve) {
  const dir = resolve(args.serve);
  for (const file of Object.values(tarballs)) {
    if (!existsSync(join(dir, file))) fail(`${join(dir, file)} not found. Run \`pnpm pack:release\` first.`);
  }
  server = createServer((req, res) => {
    const file = join(dir, basename(decodeURIComponent(new URL(req.url, "http://x").pathname)));
    if (!file.endsWith(".tgz") || !existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": statSync(file).size });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}
const urls = { cli: `${baseUrl}/${tarballs.cli}`, runtime: `${baseUrl}/${tarballs.runtime}` };

const work = mkdtempSync(join(tmpdir(), "callsign-tarball-"));
const app = join(work, "app");
let ok = false;
try {
  log(`Copying the demo app to ${app}`);
  cpSync(join(repoRoot, "examples/nextjs-app"), app, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.next)([\\/]|$)/.test(src.slice(repoRoot.length)),
  });

  const pkgPath = join(app, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.name = "callsign-tarball-install-check";
  pkg.dependencies["@callsign-dev/runtime"] = urls.runtime;
  pkg.devDependencies["@callsign-dev/cli"] = urls.cli;
  pkg.scripts.callsign = "callsign";
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  log(`@callsign-dev/runtime -> ${urls.runtime}`);
  log(`@callsign-dev/cli     -> ${urls.cli}`);

  const pm = args.pm;
  log(`1. ${pm} install (writes the lockfile)`);
  await run(pm, ["install"]);
  checkLockfile(pm);

  log(`2. Clean reinstall from the lockfile only`);
  rmSync(join(app, "node_modules"), { recursive: true, force: true });
  if (pm === "npm") await run("npm", ["ci"]);
  else await run(pm, ["install", "--frozen-lockfile"]);
  const installed = JSON.parse(readFileSync(join(app, "node_modules/@callsign-dev/runtime/package.json"), "utf8"));
  if (installed.version !== version) fail(`Installed @callsign-dev/runtime ${installed.version}, expected ${version}`);
  const installedCli = JSON.parse(readFileSync(join(app, "node_modules/@callsign-dev/cli/package.json"), "utf8"));
  if (installedCli.version !== version) fail(`Installed @callsign-dev/cli ${installedCli.version}, expected ${version}`);
  if (installedCli.dependencies && Object.keys(installedCli.dependencies).length > 0) {
    fail(`Installed @callsign-dev/cli declares runtime dependencies: ${Object.keys(installedCli.dependencies).join(", ")}`);
  }

  log("3. callsign check, production build, end-to-end test");
  const checkArgs = pm === "yarn" ? ["callsign", "check"] : pm === "bun" ? ["run", "callsign", "check"] : ["exec", "callsign", "check"];
  await run(pm, checkArgs);
  await run(pm, ["run", "build"], { NODE_ENV: "production" });
  await run(process.execPath, ["--test", "scripts/e2e.test.mjs"]);

  ok = true;
  log(`OK: Callsign ${version} installs from tarball URLs with ${pm}, and the demo builds and passes e2e.`);
} finally {
  server?.close();
  if (args.keep || !ok) console.error(`[verify] Work directory kept at ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

function checkLockfile(pm) {
  const pairs = [["@callsign-dev/runtime", "runtime"], ["@callsign-dev/cli", "cli"]];
  if (pm === "npm") {
    const lock = JSON.parse(readFileSync(join(app, "package-lock.json"), "utf8"));
    for (const [name, key] of pairs) {
      const entry = lock.packages[`node_modules/${name}`];
      if (!entry) fail(`package-lock.json has no entry for ${name}`);
      if (entry.resolved !== urls[key]) fail(`${name} resolved to ${entry.resolved}, expected ${urls[key]}`);
      if (!/^sha512-/.test(entry.integrity ?? "")) fail(`${name} has no sha512 integrity in package-lock.json`);
      if (entry.version !== version) fail(`${name} locked at ${entry.version}, expected ${version}`);
      if (entry.dependencies && Object.keys(entry.dependencies).length > 0) {
        fail(`${name} has external dependencies in package-lock.json: ${Object.keys(entry.dependencies).join(", ")}`);
      }
    }
  } else if (pm === "pnpm") {
    // Each tarball dependency has its own entry under `packages:`, for example
    //   '@callsign-dev/cli@<url>':
    //     resolution: {integrity: sha512-..., tarball: <url>}
    // Check the integrity and tarball inside that entry, not just anywhere in the file.
    const lock = readFileSync(join(app, "pnpm-lock.yaml"), "utf8").split(/\r?\n/);
    for (const [, key] of pairs) {
      const header = `  '@callsign-dev/${key}@${urls[key]}':`;
      const at = lock.indexOf(header);
      if (at === -1) fail(`pnpm-lock.yaml has no package entry ${header.trim()}`);
      const entry = [];
      for (let i = at + 1; i < lock.length && lock[i].startsWith("    "); i++) entry.push(lock[i].trim());
      const resolution = entry.find((l) => l.startsWith("resolution:")) ?? "";
      if (!/integrity: sha512-[A-Za-z0-9+/=]+/.test(resolution)) fail(`@callsign-dev/${key} has no sha512 integrity in pnpm-lock.yaml`);
      if (!resolution.includes(`tarball: ${urls[key]}`)) fail(`@callsign-dev/${key} is not pinned to ${urls[key]} in pnpm-lock.yaml`);
      if (!entry.includes(`version: ${version}`)) fail(`@callsign-dev/${key} is not locked at ${version} in pnpm-lock.yaml`);
      const snapshotLine = `  '@callsign-dev/${key}@${urls[key]}': {}`;
      if (!lock.includes(snapshotLine)) {
        fail(`@callsign-dev/${key} snapshot in pnpm-lock.yaml is not dependency-free (expected "${snapshotLine.trim()}")`);
      }
    }
  } else if (pm === "yarn") {
    // Yarn Classic v1 records each tarball as
    //   "@callsign-dev/cli@<url>":
    //     version "X.Y.Z"
    //     resolved "<url>#<sha1>"
    const lock = readFileSync(join(app, "yarn.lock"), "utf8").split(/\r?\n/);
    if (!lock.includes("# yarn lockfile v1")) fail("yarn.lock is not a Yarn Classic v1 lockfile; install Yarn Classic (1.x) to run this check");
    for (const [name, key] of pairs) {
      const at = lock.indexOf(`"${name}@${urls[key]}":`);
      if (at === -1) fail(`yarn.lock has no package entry for ${name} at ${urls[key]}`);
      const entry = [];
      for (let i = at + 1; i < lock.length && lock[i].startsWith("  "); i++) entry.push(lock[i].trim());
      if (!entry.includes(`version "${version}"`)) fail(`${name} is not locked at ${version} in yarn.lock`);
      const resolved = entry.find((l) => l.startsWith(`resolved "${urls[key]}#`));
      if (!resolved || !/#[0-9a-f]{40}"$/.test(resolved)) fail(`${name} is not pinned to ${urls[key]} with a sha1 hash in yarn.lock`);
      if (entry.some((l) => l.startsWith("dependencies:") || l.startsWith("optionalDependencies:"))) {
        fail(`${name} has external dependencies in yarn.lock`);
      }
    }
  } else {
    // Bun's text lockfile (bun.lock) lists each package as
    //   "@callsign-dev/cli": ["@callsign-dev/cli@<url>", { ... }, "sha512-..."],
    // with trailing commas in JSON-like syntax.
    const raw = readFileSync(join(app, "bun.lock"), "utf8");
    let lock;
    try {
      lock = JSON.parse(raw.replace(/,\s*([}\]])/g, "$1"));
    } catch (err) {
      fail(`bun.lock is not the text lockfile format: ${err.message}`);
    }
    for (const [name, key] of pairs) {
      const entry = lock.packages?.[name];
      if (!Array.isArray(entry)) fail(`bun.lock has no package entry for ${name}`);
      const [descriptor, meta, integrity] = entry;
      if (descriptor !== `${name}@${urls[key]}`) fail(`${name} resolved to ${descriptor}, expected ${urls[key]}`);
      if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) fail(`${name} has no sha512 integrity in bun.lock`);
      if (meta && ((meta.dependencies && Object.keys(meta.dependencies).length > 0) || (meta.optionalDependencies && Object.keys(meta.optionalDependencies).length > 0))) {
        fail(`${name} has external dependencies in bun.lock`);
      }
    }
  }
  log("   lockfile pins both tarball URLs with integrity and zero external dependencies");
}

// Async on purpose: with --serve, the tarball server runs in this process and must keep answering.
function run(cmd, argv, env = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, argv, {
      cwd: app,
      stdio: "inherit",
      shell: process.platform === "win32",
      env: { ...process.env, ...env, npm_config_audit: "false", npm_config_fund: "false" },
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolvePromise() : reject(new Error(`[verify] FAIL: ${cmd} ${argv.join(" ")} exited with ${code}`)),
    );
  });
}

function log(msg) {
  console.log(`[verify] ${msg}`);
}

function fail(msg) {
  throw new Error(`[verify] FAIL: ${msg}`);
}
