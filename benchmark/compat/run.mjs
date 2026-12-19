#!/usr/bin/env node
/**
 * Real-world compatibility benchmark.
 *
 *   pnpm bench:compat [--tests] [--repos express,hono] [--write] [--cache <dir>] [--out <file>]
 *
 * For each pinned repository in repos.json: clone it at the pinned commit, then
 *   1. detection   scan with Callsign (tests excluded) and count covered throws
 *   2. transform   run `generate`, time it, and check the result: every wrapped file
 *                  still parses, undoing the wrappers gives back the original byte for
 *                  byte, `check` passes, and a second `generate` changes nothing
 *   3. tests       (with --tests) run the project's own test suite before and after
 *                  instrumentation and compare failures by test name
 * Unsupported patterns are the throws Callsign does not cover, grouped by cause.
 *
 * Results print as Markdown. --write saves results/latest.json and the README table.
 * Windows setup expects npm beside the Node executable.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { cpus, platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, generate, loadConfig } from "../../packages/cli/dist/index.js";
import { isLossless } from "./lib/accuracy.mjs";
import { measureDetection, parseFile, TEST_FILES } from "./lib/measure.mjs";
import { parseJsonReport, parseList, REPORTERS } from "./lib/reporters.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const RESULTS = join(here, "results", "latest.json");
const README = join(here, "README.md");

// ------------------------------------------------------------------ arguments

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const runTests = flag("--tests");
const write = flag("--write");
// Default outside this repo and outside any dot folder: Express's static-file tests use
// `send`, which refuses to serve paths with a dot segment, so a hidden cache breaks them.
const cache = resolve(option("--cache") ?? join(tmpdir(), flag("--crlf") ? "callsign-compat-crlf" : "callsign-compat-lf"));
const only = parseList(option("--repos"))?.map((s) => s.toLowerCase());
const out = option("--out");

const { repos: allRepos } = JSON.parse(readFileSync(join(here, "repos.json"), "utf8"));
if (flag("--next-unit")) {
  const next = allRepos.find(repo => repo.name === "Next.js");
  // Install Jest outside the sparse monorepo to avoid loading its build toolchain.
  const tools = resolve(option("--next-tools") ?? join(cache, "next-tools"), "node_modules");
  next.tests = {
    command: [process.execPath, join(tools, "jest/bin/jest.js"), "--runInBand", "--ci", "--json",
      "--config", JSON.stringify({ transform: { "^.+[.]tsx?$": join(tools, "@swc/jest") } }),
      "--runTestsByPath", "packages/next/src/build/validate-app-paths.test.ts", "--outputFile={report}"],
    output: "{report}", reporter: "vitest-json",
  };
}
const repos = allRepos.filter((r) => !only || only.includes(r.name.toLowerCase()) || only.includes(r.name.toLowerCase().replace(/\W/g, "")));
if (repos.length === 0) {
  console.error(`No repository matches --repos ${option("--repos")}. Known: ${allRepos.map((r) => r.name).join(", ")}`);
  process.exit(2);
}

// ------------------------------------------------------------------ helpers

const log = (msg) => process.stderr.write(`[compat] ${msg}\n`);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const seconds = (ms) => Math.round(ms / 10) / 100;
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Clone at the pinned tag (shallow, optionally sparse) and verify the commit. */
function ensureClone(repo) {
  const dir = join(cache, `${slug(repo.name)}@${repo.tag}`);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(cache, { recursive: true });
    log(`${repo.name}: cloning ${repo.url} at ${repo.tag}`);
    const sparse = repo.sparse ? ["--filter=blob:none", "--sparse"] : [];
    execFileSync("git", ["clone", "-q", "-c", "core.autocrlf=" + (flag("--crlf") ? "true" : "false"), "-c", "advice.detachedHead=false", "--depth", "1", "--branch", repo.tag, ...sparse, repo.url, dir], { stdio: "inherit" });
    if (repo.sparse) git(dir, "sparse-checkout", "set", ...repo.sparse);
  }
  const expected = flag("--crlf") ? "true" : "false";
  if (git(dir, "config", "--local", "--get", "core.autocrlf") !== expected) throw new Error("Use a fresh --cache for this line ending mode");
  const head = git(dir, "rev-parse", "HEAD");
  if (head !== repo.commit) throw new Error(`${repo.name}: ${repo.tag} is ${head}, expected ${repo.commit}. The tag moved; update repos.json on purpose.`);
  return dir;
}

/** Leading non-glob path of each include pattern: what generate may write to. */
function sourceRoots(repo) {
  return [...new Set(repo.include.map((p) => p.split("/").filter((_, i, a) => !/[*{?[]/.test(a.slice(0, i + 1).join("/"))).join("/")))].filter(Boolean);
}

/** Undo anything a previous (maybe interrupted) run wrote. */
function restore(repo, dir) {
  git(dir, "checkout", "HEAD", "--", ...sourceRoots(repo));
  rmSync(join(dir, ".callsign"), { recursive: true, force: true });
}

function loadFor(repo, dir) {
  const loaded = loadConfig(dir);
  loaded.config.include = repo.include;
  loaded.exclude.push(...TEST_FILES, ...(repo.exclude ?? []));
  return loaded;
}

function run(cmd, cwd, { capture = false } = {}) {
  const t0 = performance.now();
  // Invoke the installed JS entry point directly, without a Windows shell.
  if (process.platform === "win32" && cmd[0].startsWith("node_modules/.bin/")) {
    const bin = basename(cmd[0]);
    const pkg = join(cwd, "node_modules", bin === "tsc" ? "typescript" : bin);
    const { bin: entry } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    cmd = [process.execPath, join(pkg, typeof entry === "string" ? entry : entry[bin]), ...cmd.slice(1)];
  }
  if (process.platform === "win32" && ["npm", "npx"].includes(cmd[0])) {
    cmd = [process.execPath, join(dirname(process.execPath), "node_modules/npm/bin", cmd[0] + "-cli.js"), ...cmd.slice(1)];
  }
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "ignore", "pipe"],
    maxBuffer: 1024 * 1024 * 512,
    env: { ...process.env, CI: "1" },
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", ms: performance.now() - t0 };
}

function setup(repo, dir) {
  if (!repo.setup || existsSync(join(dir, "node_modules"))) return;
  for (const [file, body] of Object.entries(repo.setupFiles ?? {})) writeFileSync(join(dir, file), body);
  for (const cmd of repo.setup ?? []) {
    log(`${repo.name}: ${cmd.join(" ")}`);
    const res = run(cmd, dir);
    if (res.status !== 0) throw new Error(`${repo.name}: setup failed: ${cmd.join(" ")}\n${res.stderr.slice(-2000)}`);
  }
}

/** Run the project's test suite and read its report. */
function testSuite(repo, dir, label) {
  const report = join(mkdtempSync(join(tmpdir(), "callsign-compat-")), "report.json");
  const cmd = repo.tests.command.map((a) => a.replace("{report}", report));
  log(`${repo.name}: tests (${label})`);
  const res = run(cmd, dir, { capture: true });
  let raw = "";
  if (repo.tests.output === "stdout") raw = res.stdout;
  else if (existsSync(report)) raw = readFileSync(report, "utf8");
  if (!raw.trim()) throw new Error(`${repo.name}: test run (${label}) produced no report (exit ${res.status})\n${res.stderr.slice(-2000)}`);
  const parse = REPORTERS[repo.tests.reporter];
  const input = repo.tests.reporter.endsWith("json") ? parseJsonReport(raw, `${repo.name}: test run (${label}) (exit ${res.status})`, res.stderr) : raw;
  const parsed = parse(input, dir);
  if (!parsed.total || (res.status !== 0 && !parsed.failed)) throw new Error(repo.name + ": incomplete test report for " + label);
  return { ...parsed, exitCode: res.status, seconds: seconds(res.ms) };
}

function typecheck(repo, dir, label) {
  if (!repo.typecheck) return null;
  log(`${repo.name}: typecheck (${label})`);
  const res = run(repo.typecheck, dir, { capture: true });
  const errors = (res.stdout.match(/error TS\d+/g) ?? []).length;
  return { ok: res.status === 0, errors, seconds: seconds(res.ms) };
}

/** Make `@callsign/runtime` resolvable from the instrumented project. */
function linkRuntime(dir) {
  const target = join(dir, "node_modules", "@callsign", "runtime");
  mkdirSync(dirname(target), { recursive: true });
  try {
    lstatSync(target);
    rmSync(target, { recursive: true, force: true });
  } catch {}
  symlinkSync(join(repoRoot, "packages", "runtime"), target, process.platform === "win32" ? "junction" : "dir");
  return () => rmSync(target, { recursive: true, force: true });
}

// ------------------------------------------------------------------ one repository

async function bench(repo) {
  const dir = ensureClone(repo);
  restore(repo, dir);
  const row = { name: repo.name, tag: repo.tag, commit: repo.commit };

  // 1. detection
  log(`${repo.name}: scanning`);
  const { result: detection, scanMs, scan } = await measureDetection(loadFor(repo, dir));
  row.detection = detection;
  const before = new Map(scan.files.map((f) => [f.file, f.source]));

  // 3a. tests before instrumentation
  if (runTests && repo.tests) {
    setup(repo, dir);
    row.tests = { before: testSuite(repo, dir, "before") };
    row.typecheck = { before: typecheck(repo, dir, "before") };
  }

  // 2. transform
  log(`${repo.name}: generate`);
  let t0 = performance.now();
  const gen = await generate(loadFor(repo, dir));
  const generateMs = performance.now() - t0;
  t0 = performance.now();
  const checked = await check(loadFor(repo, dir));
  const checkMs = performance.now() - t0;
  const again = await generate(loadFor(repo, dir), { dryRun: true });

  const codes = new Set(gen.assigned.map((s) => s.code));
  let lossless = 0;
  let reparse = 0;
  const notLossless = [];
  for (const file of gen.filesChanged) {
    const after = readFileSync(join(dir, file), "utf8");
    try {
      parseFile(file, after, { strict: true });
      reparse++;
    } catch {}
    if (isLossless(file, before.get(file), after, codes)) lossless++;
    else notLossless.push(file);
  }
  const skippedReasons = {};
  for (const s of gen.skipped) skippedReasons[s.reason] = (skippedReasons[s.reason] ?? 0) + 1;
  row.transform = {
    wrapped: gen.assigned.length,
    filesChanged: gen.filesChanged.length,
    skipped: gen.skipped.length,
    skippedReasons,
    filesParse: reparse,
    filesLossless: lossless,
    notLossless: notLossless.slice(0, 10),
    uniqueCodes: codes.size === gen.assigned.length,
    checkOk: checked.ok,
    checkIssues: checked.issues.length,
    secondRunChanges: again.assigned.length + again.filesChanged.length,
    problems: gen.problems.length,
  };
  row.time = {
    scanSeconds: seconds(scanMs),
    generateSeconds: seconds(generateMs),
    checkSeconds: seconds(checkMs),
    linesPerSecond: Math.round(detection.lines / (scanMs / 1000)),
  };

  // 3b. tests after instrumentation
  if (runTests && repo.tests) {
    const unlink = linkRuntime(dir);
    try {
      row.tests.after = testSuite(repo, dir, "after");
      row.typecheck.after = typecheck(repo, dir, "after");
    } finally {
      unlink();
    }
    const was = new Set(row.tests.before.failures);
    row.tests.newFailures = row.tests.after.failures.filter((f) => !was.has(f));
    const now = new Set(row.tests.after.failures);
    row.tests.fixed = row.tests.before.failures.filter((f) => !now.has(f)).length;
  } else if (!repo.tests) {
    row.testsSkipped = repo.testsSkipped;
  }

  restore(repo, dir);
  return row;
}

// ------------------------------------------------------------------ report

const pct = (n, d) => (d ? `${Math.round((n / d) * 1000) / 10}%` : "n/a");
const fmt = (n) => n.toLocaleString("en-US");

export function markdown(results) {
  const { rows, meta } = results;
  const lines = [];
  lines.push(`Run ${meta.date} with Callsign ${meta.callsign} on Node ${meta.node} (${meta.platform}, ${meta.cpus} CPUs).`, "");
  lines.push("**Detection** (tests excluded)", "");
  lines.push("| Repository | Version | Files | Lines | `throw` statements | Covered | Error locations identified | Ambiguous (reported, not changed) |");
  lines.push("|---|---|--:|--:|--:|--:|--:|--:|");
  for (const r of rows) {
    const d = r.detection;
    lines.push(`| ${r.name} | ${r.tag} | ${fmt(d.files)} | ${fmt(d.lines)} | ${fmt(d.throws)} | ${d.coveredThrows} (${d.coverage}%) | ${fmt(d.identified)} | ${fmt(d.ambiguous)} |`);
  }
  lines.push("", "**Transformation** (`generate`, then checks on the result)", "");
  lines.push("| Repository | Wrapped | Files changed | Skipped | Files still parse | Lossless (undoing gives the original) | `check` passes | Second run changes | Scan | Generate | Check |");
  lines.push("|---|--:|--:|--:|--:|--:|:-:|--:|--:|--:|--:|");
  for (const r of rows) {
    const t = r.transform;
    const s = r.time;
    lines.push(
      `| ${r.name} | ${fmt(t.wrapped)} | ${fmt(t.filesChanged)} | ${t.skipped} | ${t.filesParse}/${t.filesChanged} | ${t.filesLossless}/${t.filesChanged} | ${t.checkOk ? "yes" : `no (${t.checkIssues})`} | ${t.secondRunChanges} | ${s.scanSeconds}s | ${s.generateSeconds}s | ${s.checkSeconds}s |`,
    );
  }
  const tested = rows.filter((r) => r.tests);
  lines.push("", "**Existing tests after instrumentation**", "");
  if (tested.length) {
    lines.push("| Repository | Tests | Failing before | Failing after | Newly failing | Typecheck before → after |");
    lines.push("|---|--:|--:|--:|--:|---|");
    for (const r of tested) {
      const tc = r.typecheck?.before ? `${r.typecheck.before.ok ? "pass" : `${r.typecheck.before.errors} errors`} → ${r.typecheck.after.ok ? "pass" : `${r.typecheck.after.errors} errors`}` : "n/a";
      lines.push(`| ${r.name} | ${fmt(r.tests.before.total)} | ${r.tests.before.failed} | ${r.tests.after.failed} | **${r.tests.newFailures.length}** | ${tc} |`);
    }
    for (const r of rows.filter((x) => x.testsSkipped)) lines.push(`| ${r.name} | not run | | | | ${r.testsSkipped} |`);
  } else {
    lines.push("Not run (pass `--tests`).");
  }
  lines.push("", "**Unsupported patterns** (`throw` statements not covered, by cause)", "");
  lines.push("| Repository | Not covered | Ambiguous | Rethrow from `catch` | Thrown variable | Unrecognized constructor | Unrecognized call | Non-error value | Other |");
  lines.push("|---|--:|--:|--:|--:|--:|--:|--:|--:|");
  for (const r of rows) {
    const u = r.detection.uncoveredThrows;
    const g = (k) => u[k] ?? 0;
    lines.push(
      `| ${r.name} | ${fmt(r.detection.throws - r.detection.coveredThrows)} | ${g("ambiguous")} | ${g("rethrow")} | ${g("thrown-variable")} | ${g("unrecognized-constructor")} | ${g("unrecognized-call")} | ${g("non-error-value")} | ${g("other")} |`,
    );
  }
  lines.push("", "Most common reasons for ambiguous locations:", "");
  for (const r of rows) {
    const top = r.detection.topAmbiguousReasons.slice(0, 3);
    if (top.length) lines.push(`- ${r.name}: ${top.map((t) => `${t.key} (${t.count})`).join("; ")}`);
  }
  return lines.join("\n");
}

async function main() {
  const rows = [];
  for (const repo of repos) rows.push(await bench(repo));
  const meta = {
    date: new Date().toISOString().slice(0, 10),
    callsign: git(repoRoot, "describe", "--always", "--dirty"),
    node: process.versions.node,
    platform: `${platform()} ${process.arch}`,
    cpus: cpus().length,
    autocrlf: flag("--crlf"),
    tests: runTests,
  };
  const results = { meta, rows };
  const md = markdown(results);
  console.log(md);
  if (out) writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `## Real-world compatibility\n\n${md}\n`, { flag: "a" });
  if (write) {
    writeFileSync(RESULTS, JSON.stringify(results, null, 2) + "\n");
    const readme = readFileSync(README, "utf8");
    const start = "<!-- compat:results:start -->";
    const end = "<!-- compat:results:end -->";
    const i = readme.indexOf(start);
    const j = readme.indexOf(end);
    if (i < 0 || j < 0) throw new Error("README is missing the compat:results markers");
    writeFileSync(README, `${readme.slice(0, i + start.length)}\n${md}\n${readme.slice(j)}`);
    log(`wrote ${RESULTS} and README results`);
  }
  const broken = rows.filter((r) => r.transform.filesLossless !== r.transform.filesChanged || r.transform.filesParse !== r.transform.filesChanged || !r.transform.checkOk || r.transform.secondRunChanges || r.tests?.newFailures.length || (r.tests && r.tests.before.total !== r.tests.after.total) || (r.typecheck?.before?.ok && !r.typecheck.after.ok));
  if (broken.length) {
    log(`problems in: ${broken.map((r) => r.name).join(", ")}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
