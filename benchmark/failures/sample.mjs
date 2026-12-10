#!/usr/bin/env node
/**
 * Draws a fresh labeling sample: sites not labeled before, stratified by what the detector says, plus
 * catch blocks it did not report. Writes blind excerpts (no detector output) for labelers and a key.
 *
 *   node benchmark/failures/sample.mjs --seed 4242 --out <dir> [--parts 5] [--unreported 80] [--cache <dir>]
 *
 * Label the items-N.json files (RUBRIC.md), then add the labels to labels.json under a new set name.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFile, walk } from "../compat/lib/measure.mjs";
import { defaultCache, labels, repos, scanRepo } from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
let seed = Number(opt("--seed", "1"));
const out = opt("--out", null);
if (!out) throw new Error("usage: sample.mjs --seed N --out <dir>");
const parts = Number(opt("--parts", "5"));
const nUnreported = Number(opt("--unreported", "80"));
const cache = opt("--cache", defaultCache);

const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const shuffle = (a) => {
  a = [...a];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const seen = new Set(labels.map((l) => `${l.repo}:${l.file}:${l.line}`));
const pool = [];
for (const repo of repos.filter((r) => !r.unlabeled)) {
  const { root, report } = await scanRepo(repo, cache);
  const reported = new Set();
  for (const s of report.sites) {
    reported.add(`${s.file}:${s.line}`);
    pool.push({ repo: repo.name, root, file: s.file, line: s.line, stratum: `${s.classification}/${s.pattern}/${s.confidence}`, group: s.classification });
  }
  const files = execFileSync("git", ["ls-files"], { cwd: root, maxBuffer: 1 << 28, encoding: "utf8" }).split("\n").filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) && !/\.(test|spec|stories|d)\.|__tests__|\/tests?\/|\/e2e\/|migrations/.test(f));
  for (const f of files) {
    let src;
    try {
      src = readFileSync(join(root, f), "utf8");
    } catch {
      continue;
    }
    if (!src.includes("catch")) continue;
    let ast;
    try {
      ast = parseFile(f, src).program;
    } catch {
      continue;
    }
    walk(ast, (n) => {
      if (n.type === "CatchClause" && !reported.has(`${f}:${n.loc.start.line}`)) pool.push({ repo: repo.name, root, file: f, line: n.loc.start.line, stratum: "unreported-catch", group: "unreported" });
    });
  }
}
const fresh = pool.filter((x) => !seen.has(`${x.repo}:${x.file}:${x.line}`));
const strata = (arr) => {
  const m = {};
  for (const x of arr) (m[x.stratum] ??= []).push(x);
  return m;
};
const pick = [];
// Candidates are the thing being measured, so take up to 40 per stratum; expected outcomes fewer.
for (const [group, cap] of [["failure-candidate", 40], ["expected-outcome", 20]]) {
  for (const arr of Object.values(strata(fresh.filter((x) => x.group === group)))) pick.push(...shuffle(arr).slice(0, Math.min(cap, Math.max(5, Math.round(Math.sqrt(arr.length) * 4)))));
}
pick.push(...shuffle(fresh.filter((x) => x.group === "unreported")).slice(0, nUnreported));

const items = shuffle(pick).map((x, i) => {
  const lines = readFileSync(join(x.root, x.file), "utf8").split("\n");
  const a = Math.max(0, x.line - 1 - 22);
  const b = Math.min(lines.length, x.line + 14);
  const excerpt = lines.slice(a, b).map((t, j) => `${a + j + 1}${a + j + 1 === x.line ? " >" : "  "} ${t}`).join("\n");
  return { id: `S${String(i + 1).padStart(3, "0")}`, repo: x.repo, file: x.file, line: x.line, stratum: x.stratum, excerpt };
});
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "key.json"), JSON.stringify(items.map(({ excerpt, ...k }) => k), null, 1));
for (let k = 0; k < parts; k++) {
  writeFileSync(join(out, `items-${k + 1}.json`), JSON.stringify(items.filter((_, i) => i % parts === k).map(({ id, repo, file, line, excerpt }) => ({ id, app: repo, file, line, excerpt })), null, 1));
}
const counts = {};
for (const x of pick) counts[x.stratum] = (counts[x.stratum] ?? 0) + 1;
console.error(`${items.length} items`, counts);
