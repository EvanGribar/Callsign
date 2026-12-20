#!/usr/bin/env node
// Reproduces an installation review end to end against the packaged release, not the source tree:
// a clean TypeScript project, Callsign installed from the release tarballs (as the setup skill
// instructs), then the commands the skills tell an agent to run.
//
// Checks, in order:
//   - `callsign --version` equals the installed package's own package.json version, the tarball's
//     version and the version in the plugin manifests;
//   - every command and option the skills document exists in the installed CLI;
//   - the setup workflow (init, generate --dry-run, generate, check, inspect, scan, manifest,
//     doctor) behaves as the skills say, including edits an agent would make.
//
// Usage: node scripts/verify-packaged-workflow.mjs [<dir with callsign-*.tgz>]   (default: release/)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const releaseDir = resolve(process.argv[2] ?? join(repo, "release"));
const version = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8")).version;
const tarballs = [`callsign-runtime-${version}.tgz`, `callsign-cli-${version}.tgz`].map((f) => join(releaseDir, f));
for (const t of tarballs) if (!existsSync(t)) fail(`${t} not found. Run \`pnpm pack:release\` first.`);

const SOURCE = `export class OrderError extends Error {}

export function find(id: string) {
  if (!id) throw new OrderError(\`Order \${id} not found\`);
  return id;
}

export function fromVariable() {
  const Ctor = OrderError;
  throw new Ctor("variable constructor");
}

export function fromCondition(strict: boolean, Fallback: typeof RangeError) {
  throw new (strict ? TypeError : Fallback)("conditional constructor");
}

export function primitive() {
  throw "string";
}

export function reject() {
  return Promise.reject(new Error("rejected"));
}
`;

const work = mkdtempSync(join(tmpdir(), "callsign-workflow-"));
const app = join(work, "app");
let ok = false;
try {
  mkdirSync(join(app, "src"), { recursive: true });
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "review-project", version: "1.0.0", private: true, type: "module" }, null, 2),
  );
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } }),
  );
  writeFileSync(join(app, "src/orders.ts"), SOURCE);
  writeFileSync(
    join(app, "src/orders.test.ts"),
    `import { find } from "./orders.js";\ntry { find(""); } catch {}\nthrow new Error("test helper");\n`,
  );

  const manualStart = Date.now();
  sh("npm", ["install", "--no-audit", "--no-fund", tarballs[0]]);
  sh("npm", ["install", "--no-audit", "--no-fund", "--save-dev", tarballs[1]]);
  const bin = join(app, "node_modules/@callsign/cli/dist/bin.js");
  const cs = (...args) => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: app, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };

  step("version agrees everywhere");
  const installedVersion = JSON.parse(
    readFileSync(join(app, "node_modules/@callsign/cli/package.json"), "utf8"),
  ).version;
  const reported = cs("--version").out.trim();
  eq(installedVersion, version, "installed @callsign/cli version vs repository version");
  eq(reported, installedVersion, "`callsign --version` vs installed package.json");
  for (const m of ["plugins/callsign/.claude-plugin/plugin.json", "plugins/callsign/plugin.json"]) {
    eq(JSON.parse(readFileSync(join(repo, m), "utf8")).version, reported, `${m} version vs \`callsign --version\``);
  }

  step("skills only document commands the installed CLI has");
  sh(process.execPath, [join(repo, "scripts/skill-compat.mjs"), "--bin", bin]);

  step("setup workflow");
  const init = cs("init", "--namespace", "APP", "--json").json();
  eq(init.ok, true, "init ok");
  eq(init.advice.unprovenThrows, 2, "init counts the throws it cannot prove (variable and conditional constructors)");
  eq(init.advice.recommended, "strict", "init recommends strict when only a few are unproven");
  eq(init.advice.examples.length, 2, "init lists them");
  eq(
    JSON.parse(readFileSync(join(app, "callsign.config.json"), "utf8")).enforcement,
    undefined,
    "init does not change the enforcement level itself",
  );
  const scan = cs("scan", "--json").json();
  eq(scan.throwSummary.total, 4, "scan accounts for every throw statement");
  eq(scan.throwSummary.ambiguous, 2, "variable and conditional constructors are reported ambiguous, not dropped");
  eq(scan.throwSummary.skippedBy.primitive, 1, "primitive throws are reported as skipped");
  const dry = cs("generate", "--dry-run", "--json").json();
  eq(dry.assigned.length > 0, true, "dry run lists errors");
  eq(
    dry.provisional === true && dry.assigned.every((a) => a.provisional === true),
    true,
    "dry-run codes are labelled provisional",
  );
  eq(
    scan.sites.some((s) => s.messagePattern === "Order ${…} not found"),
    true,
    "template message keeps its static pattern",
  );
  const gen = cs("generate", "--json").json();
  eq(gen.ok, true, "generate ok");
  eq(gen.provisional, false, "a real run is not provisional");
  eq(
    gen.assigned.some((a) => dry.assigned.some((d) => d.code === a.code)),
    false,
    "identifiers stay random: a real run mints different codes than the dry run previewed",
  );
  eq(cs("check", "--json").code, 0, "check passes after generate");
  const code = gen.assigned[0].code;
  eq(cs("inspect", code.toLowerCase(), "--json").json().ok, true, "inspect is case-insensitive");
  const templated = gen.assigned.find((a) => a.messagePattern !== null);
  eq(templated.message, null, "a template-literal message has no static message");
  eq(
    cs("inspect", templated.code, "--json").json().messagePattern,
    "Order ${…} not found",
    "inspect gives agents the pattern when message is null",
  );
  eq(cs("scan", "--json").json().command, "scan", "scan runs");
  eq(cs("manifest", "--release", version, "--out", "callsign-manifest.json", "--json").code, 0, "manifest runs");
  const doctor = cs("doctor", "--json");
  eq(doctor.json().command, "doctor", "doctor runs");
  for (const c of doctor.json().checks) {
    if (!c.fix) continue;
    eq(
      /\bdocs\/[a-z-]+\.md/.test(c.fix.instructions),
      false,
      `doctor's ${c.id} fix does not send a consumer to a repository path`,
    );
    if (c.fix.docs)
      eq(
        c.fix.docs.startsWith(`https://github.com/EvanGribar/Callsign/blob/v${version}/docs/`),
        true,
        `doctor's ${c.id} docs link is pinned to this release`,
      );
  }

  const manualMs = Date.now() - manualStart;

  step("edits an agent would make");
  const src = join(app, "src/orders.ts");
  const original = readFileSync(src, "utf8");
  writeFileSync(src, original.replace('"rejected"', '"was rejected"'));
  eq(
    cs("check", "--json")
      .json()
      .issues.some((i) => i.type === "registry-out-of-date"),
    true,
    "reword is reported as registry-out-of-date",
  );
  eq(cs("generate", "--json").code, 0, "generate fixes the reword");
  eq(cs("check", "--json").code, 0, "check passes again");

  // The onboarding path: one installer command from a bare project to a passing check.
  step("one-command onboarding (callsign-install.mjs)");
  const installerPath = join(releaseDir, "callsign-install.mjs");
  if (!existsSync(installerPath)) fail(`${installerPath} not found. Run \`pnpm pack:release\` first.`);
  const sums = readFileSync(join(releaseDir, "SHA256SUMS"), "utf8");
  eq(sums.includes("callsign-install.mjs"), true, "SHA256SUMS lists the installer");

  // Supply chain: SBOMs ship and are hashed, and the CLI tarball is self-contained (zero runtime dependencies).
  step("SBOMs and self-contained CLI tarball");
  const cliTgz = readdirSync(releaseDir).find((f) => /^callsign-cli-.*\.tgz$/.test(f));
  for (const f of readdirSync(releaseDir).filter((f) => f.endsWith(".cdx.json"))) {
    eq(sums.includes(f), true, `SHA256SUMS lists ${f}`);
    eq(JSON.parse(readFileSync(join(releaseDir, f), "utf8")).bomFormat, "CycloneDX", `${f} is a CycloneDX document`);
  }
  eq(
    readdirSync(releaseDir).filter((f) => f.endsWith(".cdx.json")).length,
    3,
    "one SBOM per package (CLI, runtime, Python wheel)",
  );
  const cliSbom = JSON.parse(readFileSync(join(releaseDir, `callsign-cli-${version}.cdx.json`), "utf8"));
  for (const dep of ["@babel/parser", "commander", "ignore", "tinyglobby", "zod"]) {
    eq(
      cliSbom.components.some((c) => c.name === dep),
      true,
      `CLI SBOM lists bundled dependency ${dep}`,
    );
  }
  eq(
    cliSbom.components.every((c) => c.hashes?.some((h) => h.alg === "SHA-512" && /^[0-9a-f]{128}$/.test(h.content))),
    true,
    "every CLI SBOM component has a SHA-512 hash",
  );

  const cliEntries = execFileSync("tar", ["-tzf", join(releaseDir, cliTgz)], { encoding: "utf8" })
    .trim()
    .split(/\r?\n/);
  eq(cliEntries.includes("package/npm-shrinkwrap.json"), false, "CLI tarball does not include npm-shrinkwrap.json");
  eq(cliEntries.includes("package/THIRD-PARTY-LICENSES.txt"), true, "CLI tarball includes THIRD-PARTY-LICENSES.txt");
  eq(cliEntries.includes("package/dist/index.d.ts"), true, "CLI tarball includes dist/index.d.ts");
  const packedCliPkg = JSON.parse(
    execFileSync("tar", ["-xzOf", join(releaseDir, cliTgz), "package/package.json"], { encoding: "utf8" }),
  );
  eq(
    Object.keys(packedCliPkg.dependencies ?? {}).length,
    0,
    "packed CLI package.json declares zero runtime dependencies",
  );
  const licenseNotices = execFileSync("tar", ["-xzOf", join(releaseDir, cliTgz), "package/THIRD-PARTY-LICENSES.txt"], {
    encoding: "utf8",
  });
  for (const dep of ["@babel/parser", "commander", "ignore", "tinyglobby", "zod"]) {
    eq(licenseNotices.includes(`${dep}@`), true, `THIRD-PARTY-LICENSES.txt includes ${dep}`);
  }

  // Offline install in an empty directory with an empty npm cache must succeed without touching the registry.
  const offlineDir = join(work, "offline-cli");
  const emptyCache = join(work, "offline-npm-cache");
  mkdirSync(offlineDir, { recursive: true });
  mkdirSync(emptyCache, { recursive: true });
  writeFileSync(
    join(offlineDir, "package.json"),
    JSON.stringify({ name: "offline-check", version: "1.0.0", private: true, type: "module" }, null, 2),
  );
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--cache",
      emptyCache,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      join(releaseDir, cliTgz),
    ],
    {
      cwd: offlineDir,
      stdio: ["ignore", "inherit", "inherit"],
      shell: process.platform === "win32",
    },
  );
  const offlineBin = join(offlineDir, "node_modules/@callsign/cli/dist/bin.js");
  eq(
    spawnSync(process.execPath, [offlineBin, "--help"], { cwd: offlineDir, encoding: "utf8" }).status,
    0,
    "offline-installed CLI runs --help",
  );
  eq(
    spawnSync(process.execPath, [offlineBin, "init", "--namespace", "OFF", "--json"], {
      cwd: offlineDir,
      encoding: "utf8",
    }).status,
    0,
    "offline-installed CLI runs init",
  );
  eq(
    spawnSync(process.execPath, [offlineBin, "check", "--json"], { cwd: offlineDir, encoding: "utf8" }).status,
    0,
    "offline-installed CLI runs check",
  );
  const libCheck = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'import * as cli from "@callsign/cli"; console.log(cli.VERSION);'],
    {
      cwd: offlineDir,
      encoding: "utf8",
    },
  );
  eq(libCheck.status, 0, "offline-installed @callsign/cli library export imports cleanly");
  eq(libCheck.stdout.trim(), version, "library export VERSION matches release version");
  const fresh = join(work, "fresh");
  mkdirSync(join(fresh, "src"), { recursive: true });
  mkdirSync(join(fresh, ".github"), { recursive: true });
  writeFileSync(
    join(fresh, "package.json"),
    JSON.stringify({ name: "@acme/fresh-app", version: "1.0.0", private: true, type: "module" }, null, 2),
  );
  writeFileSync(
    join(fresh, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } }),
  );
  writeFileSync(join(fresh, "src/orders.ts"), SOURCE);
  writeFileSync(join(fresh, "src/orders.test.ts"), `import { find } from "./orders.js";\ntry { find(""); } catch {}\n`);
  const server = createServer((req, res) => {
    const file = join(releaseDir, basename(decodeURIComponent(new URL(req.url, "http://x").pathname)));
    if (!/\.(?:tgz|whl)$/.test(file) || !existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { "content-length": statSync(file).size });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const runInstaller = (dir, extraArgs = []) =>
    new Promise((done) => {
      let out = "";
      const child = spawn(process.execPath, [installerPath, ...extraArgs], {
        cwd: dir,
        env: { ...process.env, CALLSIGN_RELEASE_BASE_URL: baseUrl },
        stdio: ["ignore", "pipe", "inherit"],
      });
      child.stdout.on("data", (d) => (out += d));
      child.on("close", (code) => done({ code, out }));
    });
  const installStart = Date.now();
  const installer = await runInstaller(fresh);
  const installMs = Date.now() - installStart;
  console.log(installer.out);
  eq(installer.code, 0, "the installer exits 0 (setup ran and check passes)");
  eq(installer.out.includes("Verified Callsign"), true, "the installer verified the downloads");
  eq(/callsign check passes/.test(installer.out), true, "setup reports a passing check");
  eq(
    /callsign\.config\.json/.test(
      readFileSync(join(fresh, "callsign.config.json"), "utf8").length ? "callsign.config.json" : "",
    ),
    true,
    "config written",
  );
  eq(
    JSON.parse(readFileSync(join(fresh, "callsign.config.json"), "utf8")).namespace,
    "FRESHAPP",
    "namespace comes from the package name",
  );
  const freshBin = join(fresh, "node_modules/@callsign/cli/dist/bin.js");
  const csFresh = (...a) => spawnSync(process.execPath, [freshBin, ...a], { cwd: fresh, encoding: "utf8" });
  eq(csFresh("check", "--json").status, 0, "check passes in the freshly onboarded project");
  eq(
    readFileSync(join(fresh, ".github/workflows/callsign.yml"), "utf8").includes(`EvanGribar/Callsign@v${version}`),
    true,
    "CI workflow pins this release",
  );
  eq(
    readFileSync(join(fresh, "AGENTS.md"), "utf8").includes("## Error codes (Callsign)"),
    true,
    "agent instructions added",
  );
  const doc = JSON.parse(csFresh("doctor", "--json").stdout);
  eq(
    doc.checks
      .filter((c) => ["ci", "agents", "cli", "runtime", "check"].includes(c.id))
      .every((c) => c.status === "pass"),
    true,
    "doctor passes cli, runtime, check, ci and agents",
  );

  // Python onboarding without package.json: .callsign/cli + vendored wheel + setup + doctor passing.
  step("one-command onboarding for Python (no package.json)");
  const py = join(work, "py-app");
  mkdirSync(join(py, "app"), { recursive: true });
  mkdirSync(join(py, ".github"), { recursive: true });
  writeFileSync(join(py, "pyproject.toml"), '[project]\nname = "billing-api"\n');
  writeFileSync(join(py, "app/orders.py"), 'def load():\n    raise ValueError("missing order")\n');
  const pyInstall = await runInstaller(py, ["--vendor-python"]);
  eq(pyInstall.code, 0, "Python installer exits 0");
  eq(existsSync(join(py, "package.json")), false, "no package.json added at Python project root");
  eq(existsSync(join(py, "callsign/__init__.py")), true, "Python runtime vendored from verified wheel");
  eq(
    JSON.parse(readFileSync(join(py, "callsign.config.json"), "utf8")).namespace,
    "BILLINGAPI",
    "Python namespace comes from pyproject.toml",
  );
  const pyDoc = JSON.parse(
    spawnSync(process.execPath, [join(py, ".callsign/cli/callsign.js"), "doctor", "--json"], {
      cwd: py,
      encoding: "utf8",
    }).stdout,
  );
  eq(
    pyDoc.checks
      .filter((c) => ["ci", "agents", "cli", "runtime", "check"].includes(c.id))
      .every((c) => c.status === "pass"),
    true,
    "Python doctor passes cli, runtime, check, ci and agents",
  );

  // Go onboarding without package.json: .callsign/cli + go.mod + setup + doctor passing.
  step("one-command onboarding for Go (no package.json)");
  const goDir = join(work, "go-app");
  mkdirSync(join(goDir, "orders"), { recursive: true });
  mkdirSync(join(goDir, ".github"), { recursive: true });
  writeFileSync(
    join(goDir, "go.mod"),
    "module github.com/acme/checkout-svc\n\ngo 1.21\n\nrequire github.com/EvanGribar/Callsign/runtimes/go/callsign v0.6.0\n",
  );
  writeFileSync(
    join(goDir, "orders/orders.go"),
    'package orders\n\nimport "errors"\n\nfunc Load() error {\n\treturn errors.New("bad")\n}\n',
  );
  const goInstall = await runInstaller(goDir);
  server.close();
  eq(goInstall.code, 0, "Go installer exits 0");
  eq(existsSync(join(goDir, "package.json")), false, "no package.json added at Go project root");
  eq(
    JSON.parse(readFileSync(join(goDir, "callsign.config.json"), "utf8")).namespace,
    "CHECKOUTSV",
    "Go namespace comes from go.mod",
  );
  const goDoc = JSON.parse(
    spawnSync(process.execPath, [join(goDir, ".callsign/cli/callsign.js"), "doctor", "--json"], {
      cwd: goDir,
      encoding: "utf8",
    }).stdout,
  );
  eq(
    goDoc.checks
      .filter((c) => ["ci", "agents", "cli", "runtime", "check"].includes(c.id))
      .every((c) => c.status === "pass"),
    true,
    "Go doctor passes cli, runtime, check, ci and agents",
  );
  console.log(
    `[workflow] onboarding: manual path ${(manualMs / 1000).toFixed(1)}s for 6 commands (install x2, init, dry-run, generate, check) plus hand-written CI and AGENTS.md; installer ${(installMs / 1000).toFixed(1)}s for 1 command, CI and AGENTS.md included.`,
  );

  ok = true;
  console.log(`[workflow] OK: packaged Callsign ${version} behaves as the skills describe.`);
} finally {
  if (ok) rmSync(work, { recursive: true, force: true });
  else console.error(`[workflow] Work directory kept at ${work}`);
}

function sh(cmd, argv) {
  execFileSync(cmd, argv, {
    cwd: app,
    stdio: ["ignore", "inherit", "inherit"],
    shell: process.platform === "win32" && cmd === "npm",
  });
}
function step(msg) {
  console.log(`[workflow] ${msg}`);
}
function eq(actual, expected, what) {
  if (actual !== expected) fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}
function fail(msg) {
  throw new Error(`[workflow] FAIL: ${msg}`);
}
