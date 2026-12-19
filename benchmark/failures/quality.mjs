import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultCache, here, labels, repos, scanRepo } from "./lib.mjs";

// Score the frozen review at the same repository/file/line resolution as run.mjs.
const review = JSON.parse(readFileSync(join(here, "review.json"), "utf8"));
const next = JSON.parse(readFileSync(join(here, "../compat/repos.json"), "utf8")).repos[0];
const key = x => [x.repo, x.file, x.line].join(":");
const sites = new Map();
const cache = process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? defaultCache;
for (const repo of [...repos.filter(r => !r.unlabeled), next]) {
  const { report } = await scanRepo(repo, cache);
  for (const site of report.sites) sites.set(key({ ...site, repo: repo.name }), site);
}

function rate(hits, n) {
  if (!n) return null;
  const p = hits / n;
  const z = 1.96;
  const center = p + z ** 2 / (2 * n);
  const half = z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * n)) / n);
  const scale = 1 + z ** 2 / n;
  return [p, (center - half) / scale, (center + half) / scale].map(v => +v.toFixed(3));
}

function score(rows, truth, prediction) {
  const tp = rows.filter(x => x.label === truth && x.prediction === prediction).length;
  const fp = rows.filter(x => x.label !== truth && x.prediction === prediction).length;
  const fn = rows.filter(x => x.label === truth && x.prediction !== prediction).length;
  return { tp, fp, fn, precision: rate(tp, tp + fp), recall: rate(tp, tp + fn) };
}

const seen = new Set();
const results = {};
for (const [set, data] of Object.entries(Object.groupBy([...labels, ...review], x => x.set))) {
  const rows = data.map(x => {
    const id = key(x);
    if (set !== "human" && seen.has(id)) throw new Error("Overlapping sample " + id);
    if (set !== "human") seen.add(id);
    const s = sites.get(id);
    const prediction = !s ? "miss" : s.classification === "expected-outcome" ? "expected"
      : s.priority === "secondary" ? "secondary" : "candidate";
    return { id, label: x.label, prediction, pattern: s?.pattern, confidence: s?.confidence };
  });
  const catches = {};
  for (const tier of ["high", "medium"]) {
    const group = rows.filter(x => x.prediction === "candidate" && x.pattern === "catch-block" && x.confidence === tier);
    const hits = group.filter(x => x.label === "failure-site").length;
    catches[tier] = { hits, n: group.length, precision: rate(hits, group.length) };
  }
  results[set] = { n: rows.length, candidate: score(rows, "failure-site", "candidate"),
    expected: score(rows, "expected-outcome", "expected"), catches, rows };
}

const file = join(here, "results/quality.json");
const text = JSON.stringify(results, null, 2) + "\n";
if (process.argv.includes("--write")) writeFileSync(file, text);
else if (readFileSync(file, "utf8") !== text) throw new Error("Quality results changed");
