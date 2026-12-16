// Real-application pilot tooling: builds workspaces from a pinned Actual Budget clone, grades runs.
// Model-free except for the agent run itself. See PROTOCOL.md.

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { cliBundle, REPO_ROOT } from "../lib/workspace.mjs";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const BUGS = JSON.parse(readFileSync(join(HERE, "bugs.json"), "utf8")).bugs;
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
const git = (repo, ...args) => sh("git", ["-C", repo, ...args]);

const isTest = (f) => /\.test\.(ts|tsx|js)$/.test(f);
const isRelevantSource = (f) => !isTest(f) && !f.startsWith("upcoming-release-notes/");

/** Facts about a bug taken from the upstream fix commit. Never shown to the agent. */
export function bugFacts(actual, bug) {
  const files = git(actual, "show", "--name-only", "--format=", bug.fix).split("\n").filter(Boolean);
  const tests = files.filter(isTest);
  const src = files.filter(isRelevantSource);
  const pkg = tests[0].split("/").slice(0, 2).join("/");
  return { parent: git(actual, "rev-parse", `${bug.fix}^`).trim(), tests, src, pkg, patch: git(actual, "diff", `${bug.fix}^`, bug.fix, "--", ...src) };
}

/** Parent commit's files, no git history, then one commit. Dependencies are installed with the repo's own yarn. */
export function buildBase({ actual, bug, dest }) {
  const f = bugFacts(actual, bug);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const tar = spawnSync("sh", ["-c", `git -C '${actual}' archive ${f.parent} | tar -x -C '${dest}'`], { encoding: "utf8" });
  if (tar.status !== 0) throw new Error(tar.stderr);
  for (const s of bug.seed ?? []) {
    const p = join(dest, s.file);
    const text = readFileSync(p, "utf8");
    if (text.split(s.find).length !== 2) throw new Error(`${bug.id}: seed target not found once in ${s.file}`);
    writeFileSync(p, text.replace(s.find, s.replace));
  }
  const yarn = readdirSync(join(dest, ".yarn/releases")).find((n) => n.endsWith(".cjs"));
  const r = spawnSync("node", [join(".yarn/releases", yarn), "install", "--immutable"], { cwd: dest, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`yarn install failed:\n${(r.stdout + r.stderr).slice(-2000)}`);
  const gi = join(dest, ".gitignore");
  writeFileSync(gi, (existsSync(gi) ? readFileSync(gi, "utf8") : "") + "\n.bench-started\nBENCHMARK_DIAGNOSIS.json\n");
  return f;
}

function nodeModulesDirs(root) {
  const out = [];
  const walk = (dir, depth) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      if (e.name === "node_modules") out.push(join(dir, e.name));
      else if (depth < 3 && !e.name.startsWith(".")) walk(join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/** Copy of the installed base: source copied, node_modules hard-linked (agents don't edit dependencies). */
export function cloneBase(base, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  spawnSync("sh", ["-c", `cd '${base}' && tar -cf - --exclude=node_modules . | tar -xf - -C '${dest}'`], { stdio: "pipe" });
  for (const nm of nodeModulesDirs(base)) {
    const rel = relative(base, nm);
    mkdirSync(dirname(join(dest, rel)), { recursive: true });
    sh("cp", ["-al", nm, join(dest, rel)]);
  }
}

function commit(ws) {
  const env = { ...process.env, GIT_AUTHOR_NAME: "snapshot", GIT_AUTHOR_EMAIL: "s@x.invalid", GIT_COMMITTER_NAME: "snapshot", GIT_COMMITTER_EMAIL: "s@x.invalid" };
  sh("git", ["init", "-q", "-b", "main"], { cwd: ws });
  sh("git", ["add", "-A"], { cwd: ws, env });
  sh("git", ["commit", "-q", "-m", "actual snapshot"], { cwd: ws, env });
}

const cli = (ws, args) => spawnSync("node", [join(REPO_ROOT, "packages/cli/dist/bin.js"), "--cwd", ws, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

/** Skips nothing: every identified throw gets a manual unique code, as a diligent team might. */
function manualCodes(ws) {
  const r = cli(ws, ["init", "--namespace", "ACT"]);
  if (r.status !== 0 && !existsSync(join(ws, "callsign.config.json"))) throw new Error(r.stderr);
  cli(ws, ["generate"]);
  const registry = JSON.parse(readFileSync(join(ws, ".callsign/errors.json"), "utf8")).errors;
  const screaming = (t) => String(t ?? "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60);
  const used = new Set();
  const rows = [];
  const byFile = new Map();
  for (const [id, e] of Object.entries(registry)) {
    if (e.status !== "active") continue;
    let code = screaming(e.message ?? `${e.kind}_in_${e.symbol}`) || "ERROR";
    if (used.has(code)) code += "_" + screaming(e.symbol ?? "");
    for (let n = 2; used.has(code); n++) code = code.replace(/_\d+$/, "") + "_" + n;
    used.add(code);
    rows.push({ code, meaning: e.message ?? `${e.kind} in ${e.symbol}`, file: e.file });
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push([id, code]);
  }
  for (const [file, pairs] of byFile) {
    const path = join(ws, file);
    let text = readFileSync(path, "utf8");
    for (const [id, code] of pairs) {
      const at = text.indexOf(`"${id}"`);
      const start = at < 0 ? -1 : text.lastIndexOf("identify(", at);
      if (start < 0) continue;
      let depth = 0;
      let end = -1;
      for (let i = start + "identify".length; i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth === 0) { end = i; break; }
      }
      const call = text.slice(start, end + 1);
      const expr = call.slice("identify(".length, call.lastIndexOf(`, "${id}"`));
      text = text.slice(0, start) + `coded(${expr}, "${code}")` + text.slice(end + 1);
    }
    const depth = file.split("/").length - 1;
    text = text.replace(/import \{ identify \} from "@callsign\/runtime";\n?/, `import { coded } from "${"../".repeat(depth)}error-codes/coded";\n`);
    writeFileSync(path, text);
  }
  rmSync(join(ws, ".callsign"), { recursive: true, force: true });
  rmSync(join(ws, "callsign.config.json"), { force: true });
  mkdirSync(join(ws, "error-codes"), { recursive: true });
  writeFileSync(join(ws, "error-codes/coded.ts"), `/** Attaches a public error code (see docs/error-codes.md) to \`error\`. */\nexport function coded<T extends Error>(error: T, code: string): T {\n  Object.defineProperty(error, "code", { value: code, enumerable: false, configurable: true, writable: true });\n  return error;\n}\n`);
  mkdirSync(join(ws, "docs"), { recursive: true });
  rows.sort((a, b) => a.code.localeCompare(b.code));
  writeFileSync(join(ws, "docs/error-codes.md"), `# Error codes\n\nEvery error thrown by our own code carries a unique \`code\`. Add a row when you add an error.\n\n| Code | Meaning |\n|---|---|\n${rows.map((r) => `| \`${r.code}\` | ${r.meaning} |`).join("\n")}\n`);
  return rows.length;
}

function callsignSetup(ws, cacheDir) {
  cli(ws, ["init", "--namespace", "ACT"]);
  cli(ws, ["generate"]);
  const runtime = join(ws, "node_modules/@callsign/runtime");
  mkdirSync(runtime, { recursive: true });
  cpSync(join(REPO_ROOT, "packages/runtime/dist"), join(runtime, "dist"), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages/runtime/package.json"), "utf8"));
  delete pkg.scripts; delete pkg.devDependencies;
  writeFileSync(join(runtime, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const dest = join(ws, "node_modules/@callsign/cli");
  cpSync(cliBundle(cacheDir), dest, { recursive: true, verbatimSymlinks: true });
  mkdirSync(join(ws, "node_modules/.bin"), { recursive: true });
  rmSync(join(ws, "node_modules/.bin/callsign"), { force: true });
  sh("ln", ["-s", "../@callsign/cli/dist/bin.js", join(ws, "node_modules/.bin/callsign")]);
  sh("chmod", ["+x", join(dest, "dist/bin.js")]);
  mkdirSync(join(ws, ".claude/skills/callsign"), { recursive: true });
  cpSync(join(REPO_ROOT, "skills/callsign/SKILL.md"), join(ws, ".claude/skills/callsign/SKILL.md"));
}

/** Group workspace from an installed base. A: unchanged. M: manual codes + catalog. C: Callsign. */
export function buildGroup({ base, group, dest, cacheDir }) {
  cloneBase(base, dest);
  let sites;
  if (group === "M") sites = manualCodes(dest);
  if (group === "C") callsignSetup(dest, cacheDir);
  commit(dest);
  return { sites };
}

// ---------- packets ----------
const TEST_RUN_ENV = { ENV: "node", NODE_ENV: "test", NODE_OPTIONS: "--experimental-vm-modules" };

export function runTests(ws, _pkg, files, timeoutMs = 300_000) {
  // Files may belong to different packages: run each package's files in its own directory.
  const byPkg = new Map();
  for (const f of files) {
    const pkg = f.split("/").slice(0, 2).join("/");
    byPkg.set(pkg, [...(byPkg.get(pkg) ?? []), f.slice(pkg.length + 1)]);
  }
  let ok = true;
  let output = "";
  for (const [pkg, rel] of byPkg) {
    const r = spawnSync(join(ws, "node_modules/.bin/vitest"), ["--run", ...rel], { cwd: join(ws, pkg), env: { ...process.env, ...TEST_RUN_ENV }, encoding: "utf8", timeout: timeoutMs, maxBuffer: 1 << 28 });
    ok = ok && r.status === 0;
    output += (r.stdout ?? "") + (r.stderr ?? "");
  }
  return { ok, output };
}

/** Runs the bug's repro (a test that drives the real application code and prints what its logs would show). */
export function runRepro(ws, bug) {
  const pkg = bug.reproDir.split("/").slice(0, 2).join("/");
  const dir = join(ws, bug.reproDir);
  const test = join(dir, `${bug.id}.repro.test.ts`);
  const helper = join(dir, "bench-repro-capture.ts");
  cpSync(join(HERE, "repros", `${bug.id}.test.ts`), test);
  cpSync(join(HERE, "repros/_capture.ts"), helper);
  const run = runTests(ws, pkg, [relative(ws, test)]);
  rmSync(test, { force: true });
  rmSync(helper, { force: true });
  const m = /@@CAPTURE@@(.*?)@@END@@/s.exec(run.output);
  if (!m) return { lines: undefined, raw: run.output.slice(-1500) };
  // keep application frames; drop test runner and test-file frames
  const lines = JSON.parse(m[1]).filter((l) => !/\.test\.(ts|tsx|js)|bench-repro-capture|node_modules\/(vitest|@vitest|tinypool|vite-node|chai)\b/.test(l)).map((l) => l.split(ws + "/").join(""));
  return { lines };
}

export function buildPacket({ bug, ws, facts, hiddenDir }) {
  // Does the hidden regression test fail on this (buggy) workspace? Overlay, run, restore.
  const backups = [];
  for (const t of facts.tests) {
    const p = join(ws, t);
    backups.push([p, existsSync(p) ? readFileSync(p) : null]);
    mkdirSync(dirname(p), { recursive: true });
    cpSync(join(hiddenDir, t), p);
  }
  const hidden = runTests(ws, facts.pkg, facts.tests);
  for (const [p, data] of backups) data === null ? rmSync(p, { force: true }) : writeFileSync(p, data);
  const repro = runRepro(ws, bug);
  return { symptom: bug.symptom, lines: repro.lines, reproRaw: repro.raw, hiddenFailsOnBuggy: !hidden.ok };
}

export function renderPacket(p) {
  const out = p.lines ? p.lines.join("\n") : "(no log output captured)";
  return `${p.symptom}\n\nWhat the application logs when the problem occurs:\n\n${out}`;
}

export function buildPrompt(packetText) {
  return `You are the on-call engineer for Actual Budget, the repository in the current directory (a monorepo; dependencies are installed). An incident was opened.

Incident report and captured output:

> ${packetText.split("\n").join("\n> ")}

Your job:
1. Before anything else, run: date +%s%3N > .bench-started
2. Locate the failure: find where in the source it originates. As soon as you know, and BEFORE you change any code, write BENCHMARK_DIAGNOSIS.json in the repository root:
   {"file": "<path relative to the repository root>", "function": "<function or class containing the origin>", "rootCause": "<your best explanation>"}
3. Fix the underlying cause with the smallest correct change. Do not modify existing tests; you may add tests.
4. Verify the fix. You can run tests for a package with: cd <package dir> && ENV=node NODE_ENV=test ../../node_modules/.bin/vitest --run <test file>
5. When done, write BENCHMARK_ANSWER.json in the repository root with the same fields.

You have no network access and no production access. Work only inside this repository.
`;
}

// ---------- grading ----------
export function gradeRun({ ws, facts, hiddenDir, diagnosisFiles }) {
  const read = (f) => { try { const raw = readFileSync(join(ws, f), "utf8"); return JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { return undefined; } };
  const diag = read("BENCHMARK_DIAGNOSIS.json");
  const ans = read("BENCHMARK_ANSWER.json");
  const files = diagnosisFiles ?? facts.src;
  const norm = (f) => (typeof f === "string" ? f.replace(/\\/g, "/").replace(/^\.\//, "") : "");
  const located = Boolean(diag) && files.includes(norm(diag.file));
  // hidden tests replace the visible versions, then the touched package's tests for those files run
  const backups = [];
  for (const t of facts.tests) {
    const p = join(ws, t);
    backups.push([p, existsSync(p) ? readFileSync(p) : null]);
    mkdirSync(dirname(p), { recursive: true });
    cpSync(join(hiddenDir, t), p);
  }
  const run = runTests(ws, facts.pkg, facts.tests);
  for (const [p, data] of backups) data === null ? rmSync(p, { force: true }) : writeFileSync(p, data);
  const changed = sh("git", ["status", "--porcelain"], { cwd: ws }).split("\n").filter(Boolean).map((l) => l.slice(3));
  const touchedFixFiles = facts.src.filter((f) => changed.includes(f));
  let startedAt, diagAt, ansAt;
  try { startedAt = Number(readFileSync(join(ws, ".bench-started"), "utf8").trim()); } catch {}
  try { diagAt = statSync(join(ws, "BENCHMARK_DIAGNOSIS.json")).mtimeMs; } catch {}
  try { ansAt = statSync(join(ws, "BENCHMARK_ANSWER.json")).mtimeMs; } catch {}
  return {
    diagnosisPresent: Boolean(diag),
    located,
    diagnosisFile: diag?.file ?? null,
    resolved: run.ok,
    touchedSameFilesAsRealFix: touchedFixFiles.length > 0,
    changedFiles: changed,
    secondsToDiagnosis: startedAt && diagAt ? Math.round((diagAt - startedAt) / 1000) : null,
    secondsToAnswer: startedAt && ansAt ? Math.round((ansAt - startedAt) / 1000) : null,
    answerPresent: Boolean(ans),
    testTail: run.ok ? "" : run.output.slice(-1500),
  };
}
