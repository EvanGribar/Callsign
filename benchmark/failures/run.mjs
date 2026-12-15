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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultCache, here, labels, repos, scanRepo } from "./lib.mjs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const cache = opt("--cache") ?? defaultCache;
const only = opt("--only");

const results = { repos: {}, labeled: {} };
const bySite = new Map();
for (const repo of repos) {
  if (only && repo.name !== only) continue;
  const { report, ms } = await scanRepo(repo, cache);
  const s = report.summary;
  results.repos[repo.name] = {
    commit: repo.commit.slice(0, 12),
    filesAnalyzed: s.filesAnalyzed,
    catchBlocks: s.catchBlocks,
    handledCatches: s.handledCatches,
    failureCandidates: s.failureCandidates,
    secondaryCandidates: s.secondaryCandidates,
    expectedOutcomes: s.expectedOutcomes,
    byPattern: s.byPattern,
    byConfidence: s.byConfidence,
    parseProblems: report.problems.length,
  };
  console.error(`${repo.name}: ${s.failureCandidates} candidates, ${s.expectedOutcomes} expected, ${s.filesAnalyzed} files, ${ms} ms`);
  for (const site of report.sites) bySite.set(`${repo.name}:${site.file}:${site.line}`, site);
}

// Confusion matrix: label (rows) against what the detector says now (columns).
const COLS = ["candidate", "secondary", "expected", "not reported"];
const sets = [...new Set(labels.map((l) => l.set))];
for (const set of sets) {
  const m = {};
  const per = {};
  for (const l of labels) {
    if (l.set !== set || (only && l.repo !== only)) continue;
    const site = bySite.get(`${l.repo}:${l.file}:${l.line}`);
    const col = !site ? "not reported" : site.classification === "failure-candidate" ? (site.priority === "secondary" ? "secondary" : "candidate") : "expected";
    (m[l.label] ??= Object.fromEntries(COLS.map((c) => [c, 0])))[col]++;
    if (site && site.classification === "failure-candidate" && site.priority !== "secondary") {
      for (const k of [site.pattern, `${site.pattern}/${site.confidence}`, `confidence/${site.confidence}`]) {
        per[k] ??= { reported: 0, realFailures: 0 };
        per[k].reported++;
        if (l.label === "failure-site") per[k].realFailures++;
      }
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
