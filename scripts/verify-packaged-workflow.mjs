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
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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

export function fromCondition(strict: boolean) {
  throw new (strict ? TypeError : RangeError)("conditional constructor");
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
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "review-project", version: "1.0.0", private: true, type: "module" }, null, 2));
  writeFileSync(join(app, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } }));
  writeFileSync(join(app, "src/orders.ts"), SOURCE);
  writeFileSync(join(app, "src/orders.test.ts"), `import { find } from "./orders.js";\ntry { find(""); } catch {}\nthrow new Error("test helper");\n`);

  sh("npm", ["install", "--no-audit", "--no-fund", tarballs[0]]);
  sh("npm", ["install", "--no-audit", "--no-fund", "--save-dev", tarballs[1]]);
  const bin = join(app, "node_modules/@callsign/cli/dist/bin.js");
  const cs = (...args) => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: app, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };

  step("version agrees everywhere");
  const installedVersion = JSON.parse(readFileSync(join(app, "node_modules/@callsign/cli/package.json"), "utf8")).version;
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
  eq(JSON.parse(readFileSync(join(app, "callsign.config.json"), "utf8")).enforcement, undefined, "init does not change the enforcement level itself");
  const scan = cs("scan", "--json").json();
  eq(scan.throwSummary.total, 4, "scan accounts for every throw statement");
  eq(scan.throwSummary.ambiguous, 2, "variable and conditional constructors are reported ambiguous, not dropped");
  eq(scan.throwSummary.skippedBy.primitive, 1, "primitive throws are reported as skipped");
  const dry = cs("generate", "--dry-run", "--json").json();
  eq(dry.assigned.length > 0, true, "dry run lists errors");
  eq(dry.provisional === true && dry.assigned.every((a) => a.provisional === true), true, "dry-run codes are labelled provisional");
  eq(scan.sites.some((s) => s.messagePattern === "Order ${…} not found"), true, "template message keeps its static pattern");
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
  eq(cs("inspect", templated.code, "--json").json().messagePattern, "Order ${…} not found", "inspect gives agents the pattern when message is null");
  eq(cs("scan", "--json").json().command, "scan", "scan runs");
  eq(cs("manifest", "--release", version, "--out", "callsign-manifest.json", "--json").code, 0, "manifest runs");
  const doctor = cs("doctor", "--json");
  eq(doctor.json().command, "doctor", "doctor runs");
  for (const c of doctor.json().checks) {
    if (!c.fix) continue;
    eq(/\bdocs\/[a-z-]+\.md/.test(c.fix.instructions), false, `doctor's ${c.id} fix does not send a consumer to a repository path`);
    if (c.fix.docs) eq(c.fix.docs.startsWith(`https://github.com/EvanGribar/Callsign/blob/v${version}/docs/`), true, `doctor's ${c.id} docs link is pinned to this release`);
  }

  step("edits an agent would make");
  const src = join(app, "src/orders.ts");
  const original = readFileSync(src, "utf8");
  writeFileSync(src, original.replace('"rejected"', '"was rejected"'));
  eq(cs("check", "--json").json().issues.some((i) => i.type === "registry-out-of-date"), true, "reword is reported as registry-out-of-date");
  eq(cs("generate", "--json").code, 0, "generate fixes the reword");
  eq(cs("check", "--json").code, 0, "check passes again");

  ok = true;
  console.log(`[workflow] OK: packaged Callsign ${version} behaves as the skills describe.`);
} finally {
  if (ok) rmSync(work, { recursive: true, force: true });
  else console.error(`[workflow] Work directory kept at ${work}`);
}

function sh(cmd, argv) {
  execFileSync(cmd, argv, { cwd: app, stdio: ["ignore", "inherit", "inherit"], shell: process.platform === "win32" && cmd === "npm" });
}
function step(msg) { console.log(`[workflow] ${msg}`); }
function eq(actual, expected, what) {
  if (actual !== expected) fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}
function fail(msg) { throw new Error(`[workflow] FAIL: ${msg}`); }

