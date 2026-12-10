#!/usr/bin/env node
/**
 * Failure-candidate benchmark: runs `scan --failures` detection on pinned open-source repositories and
 * compares it with labels written from code excerpts alone (see README.md).
 *
 *   pnpm bench:failures            run and print
 *   pnpm bench:failures --write    also write results/results.json
 *   pnpm bench:failures --check    fail if the results differ from the committed ones
 *   --only <name>                  one repository
 *   --cache <dir>                  clone cache (default: <tmpdir>/callsign-failures-repos; avoid dot folders)
 *
 * On demand, not in per-PR CI: it clones five repositories.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../packages/cli/dist/index.js";
import { scanFailures } from "../../packages/cli/dist/failures.js";
import { TEST_FILES } from "../compat/lib/measure.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const cache = opt("--cache") ?? join(tmpdir(), "callsign-failures-repos");
const only = opt("--only");

const { repos } = JSON.parse(readFileSync(join(here, "repos.json"), "utf8"));
const { labels } = JSON.parse(readFileSync(join(here, "labels.json"), "utf8"));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

function checkout(repo) {
  const dir = join(cache, repo.name);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", repo.url);
  }
  let head = "";
  try {
    head = git(dir, "rev-parse", "HEAD").trim();
  } catch {}
  if (head !== repo.commit) {
    const dirs = [...new Set(repo.include.map((g) => g.split("/**")[0]))];
    git(dir, "sparse-checkout", "init", "--cone");
    git(dir, "sparse-checkout", "set", ...dirs);
    git(dir, "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", repo.commit);
    git(dir, "checkout", "-q", "--force", "FETCH_HEAD");
    const now = git(dir, "rev-parse", "HEAD").trim();
    if (now !== repo.commit) throw new Error(`${repo.name}: expected ${repo.commit}, got ${now}`);
  }
  return dir;
}

const results = { repos: {}, labeled: {} };
const bySite = new Map();
for (const repo of repos) {
  if (only && repo.name !== only) continue;
  const root = checkout(repo);
  const loaded = loadConfig(root);
  loaded.include = repo.include;
  loaded.exclude.push(...TEST_FILES, "**/*.d.ts", "**/migrations/**", "**/*.stories.*");
  const t0 = performance.now();
  const report = await scanFailures(loaded);
  const ms = Math.round(performance.now() - t0);
  const s = report.summary;
  results.repos[repo.name] = {
    commit: repo.commit.slice(0, 12),
    filesAnalyzed: s.filesAnalyzed,
    catchBlocks: s.catchBlocks,
    handledCatches: s.handledCatches,
    failureCandidates: s.failureCandidates,
    expectedOutcomes: s.expectedOutcomes,
    byPattern: s.byPattern,
    byConfidence: s.byConfidence,
    parseProblems: report.problems.length,
  };
  console.error(`${repo.name}: ${s.failureCandidates} candidates, ${s.expectedOutcomes} expected, ${s.filesAnalyzed} files, ${ms} ms`);
  for (const site of report.sites) bySite.set(`${repo.name}:${site.file}:${site.line}`, site);
}

// Confusion matrix: label (rows) against what the detector says now (columns).
const COLS = ["candidate", "expected", "not reported"];
for (const set of ["tuning", "holdout"]) {
  const m = {};
  const per = {};
  for (const l of labels) {
    if (l.set !== set || (only && l.repo !== only)) continue;
    const site = bySite.get(`${l.repo}:${l.file}:${l.line}`);
    const col = !site ? "not reported" : site.classification === "failure-candidate" ? "candidate" : "expected";
    (m[l.label] ??= Object.fromEntries(COLS.map((c) => [c, 0])))[col]++;
    if (site && site.classification === "failure-candidate") {
      const k = site.pattern;
      (per[k] ??= { reported: 0, realFailures: 0 });
      per[k].reported++;
      if (l.label === "failure-site") per[k].realFailures++;
    }
  }
  const cand = COLS[0];
  const reportedCandidates = Object.values(m).reduce((n, row) => n + row[cand], 0);
  const trueCandidates = m["failure-site"]?.[cand] ?? 0;
  const reportedExpected = Object.values(m).reduce((n, row) => n + row.expected, 0);
  const rightExpected = m["expected-outcome"]?.expected ?? 0;
  const notReported = Object.values(m).reduce((n, row) => n + row["not reported"], 0);
  results.labeled[set] = {
    confusion: m,
    candidatePrecision: reportedCandidates ? +(trueCandidates / reportedCandidates).toFixed(3) : null,
    expectedPrecision: reportedExpected ? +(rightExpected / reportedExpected).toFixed(3) : null,
    labeledSwallowedFailuresNotReported: m["failure-site"]?.["not reported"] ?? 0,
    labeledNotReported: notReported,
    candidatePrecisionByPattern: per,
  };
}

console.log(JSON.stringify(results, null, 2));
const file = join(here, "results", "results.json");
if (flag("--write")) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
  console.error(`wrote ${file}`);
}
if (flag("--check")) {
  const committed = readFileSync(file, "utf8");
  if (committed !== `${JSON.stringify(results, null, 2)}\n`) {
    console.error("results differ from benchmark/failures/results/results.json: run `pnpm bench:failures --write` and review the change");
    process.exit(1);
  }
}
