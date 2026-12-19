#!/usr/bin/env node
// Runtime performance benchmark for @callsign/runtime.
//
//   node benchmark/runtime/run.mjs            full run: timings + sizes, prints a report
//   node benchmark/runtime/run.mjs --write    also writes results/ (timings are machine-specific)
//   node benchmark/runtime/run.mjs --smoke    tiny run: every scenario executes (used in CI)
//   node benchmark/runtime/run.mjs --check    sizes + dependency-free checks against budgets.json
//
// Timings are never compared in CI (shared runners are too noisy). Size budgets and the
// dependency-free guarantee are deterministic and are.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import { measure, median } from "./lib/timing.mjs";
import { buildGroups } from "./lib/scenarios.mjs";
import { measureBundles, measureDist } from "./lib/sizes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = join(here, "..", "..", "packages", "runtime");
const args = new Set(process.argv.slice(2));

const load = async (f) => import(pathToFileURL(join(runtimeDir, "dist", "esm", f)).href);

/** The runtime must have no dependencies, and its built code may import only its own files. */
export function dependencyFreeProblems() {
  const problems = [];
  const pkg = JSON.parse(readFileSync(join(runtimeDir, "package.json"), "utf8"));
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    if (pkg[field] && Object.keys(pkg[field]).length) problems.push(`package.json has ${field}: ${Object.keys(pkg[field]).join(", ")}`);
  }
  for (const format of ["esm", "cjs"]) {
    const dir = join(runtimeDir, "dist", format);
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".js"))) {
      const src = readFileSync(join(dir, f), "utf8");
      const specs = [
        ...src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g),
        ...src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g),
        ...src.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
      ].map((m) => m[1]);
      for (const s of specs) if (!s.startsWith("./")) problems.push(`${format}/${f} imports "${s}"`);
    }
  }
  return problems;
}

const fmtNs = (ns) => (ns >= 1000 ? `${(ns / 1000).toFixed(2)} µs` : ns >= 100 ? `${ns.toFixed(0)} ns` : `${ns.toFixed(1)} ns`);
const fmtOps = (ns) => {
  const ops = 1e9 / ns;
  return ops >= 1e6 ? `${(ops / 1e6).toFixed(2)} M` : `${(ops / 1e3).toFixed(0)} k`;
};

async function runSizes() {
  const budgets = JSON.parse(readFileSync(join(here, "budgets.json"), "utf8"));
  const bundles = await measureBundles(runtimeDir);
  const dist = measureDist(runtimeDir);
  const failures = [];
  for (const b of bundles) {
    const budget = budgets.gzipBytes[b.entry];
    b.budget = budget;
    if (budget === undefined) failures.push(`no budget for ${b.entry} (gzip ${b.gzip} B); add it to budgets.json`);
    else if (b.gzip > budget) failures.push(`${b.entry} is ${b.gzip} B gzipped, over its ${budget} B budget`);
  }
  if (dist.esm.gzip > budgets.distGzipBytes) failures.push(`dist/esm is ${dist.esm.gzip} B gzipped, over its ${budgets.distGzipBytes} B budget`);
  return { bundles, dist, failures };
}

// A plain operation can have several variants before the next baseline.
export function pairedResults(results) {
  let base;
  const pairs = [];
  for (const measured of results) {
    if (measured.role === "baseline") base = measured;
    if (measured.role !== "callsign") continue;
    if (!base || base.samples.length !== measured.samples.length) throw new Error("Missing matching baseline for " + measured.name);
    const deltas = measured.samples.map((ns, j) => ns - base.samples[j]);
    pairs.push({
      baseline: base.name, callsign: measured.name, extraNs: median(deltas),
      negativeRounds: deltas.filter(ns => ns < 0).length,
      ratio: measured.nsPerOp / base.nsPerOp,
    });
  }
  return pairs;
}

async function main() {
  const problems = dependencyFreeProblems();
  if (problems.length) {
    console.error("The runtime is not dependency-free:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  const sizes = await runSizes();

  if (args.has("--check")) {
    for (const f of sizes.failures) console.error("FAIL " + f);
    if (sizes.failures.length) process.exit(1);
    console.log(`Runtime is dependency-free; ${sizes.bundles.length} bundle sizes are within budget.`);
    return;
  }

  const smoke = args.has("--smoke");
  const rt = {
    core: await load("index.js"),
    http: await load("http.js"),
    next: await load("next.js"),
    nextClient: await load("next-client.js"),
    express: await load("express.js"),
    hono: await load("hono.js"),
    fastify: await load("fastify.js"),
    observability: await load("observability.js"),
  };
  const groups = await buildGroups(rt);
  const options = smoke ? { rounds: 2, targetMs: 1, warmupRounds: 1 } : { rounds: 21, targetMs: 30, warmupRounds: 3 };
  for (const g of groups) {
    const results = await measure(g.scenarios, options);
    g.results = results.map((r, i) => ({ ...r, role: g.scenarios[i].role }));
    g.pairs = pairedResults(g.results);
  }

  const meta = {
    node: process.version,
    v8: process.versions.v8,
    platform: `${os.platform()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    cores: os.cpus().length,
    runtimeVersion: JSON.parse(readFileSync(join(runtimeDir, "package.json"), "utf8")).version,
    ...options,
    ramBytes: os.totalmem(),
  };
  const report = renderReport(meta, groups, sizes);
  console.log(report);
  if (smoke) return;
  const rows = process.argv.indexOf("--rows");
  if (rows > 0) {
    const samples = groups.flatMap(g => g.pairs.flatMap(pair => {
      const base = g.results.find(r => r.name === pair.baseline);
      const measured = g.results.find(r => r.name === pair.callsign);
      return base.samples.map((ns, i) => [pair.baseline, pair.callsign, i + 1,
        base.iterations, measured.iterations, ns, measured.samples[i], measured.samples[i] - ns]);
    }));
    writeFileSync(process.argv[rows + 1], JSON.stringify({ meta, columns: [
      "baseline", "callsign", "round", "baseIterations", "iterations", "baseNs", "ns", "deltaNs",
    ], samples }, null, 0) + "\n");
  }
  if (args.has("--write")) {
    writeFileSync(join(here, "results", "report.md"), report);
    writeFileSync(join(here, "results", "results.json"), JSON.stringify({ meta, groups: groups.map(({ scenarios, ...g }) => g), sizes: { bundles: sizes.bundles, dist: sizes.dist } }, null, 2) + "\n");
    console.log("\nWrote benchmark/runtime/results/");
  }
}

export function renderReport(meta, groups, sizes) {
  const L = [];
  L.push("# Runtime performance results (generated)", "");
  L.push(`Measured on ${meta.cpu} (${meta.cores} cores), ${meta.platform}, Node ${meta.node} (V8 ${meta.v8}), @callsign/runtime ${meta.runtimeVersion}.`);
  L.push(`Median of ${meta.rounds} rounds per scenario, baseline and Callsign runs interleaved. Absolute numbers depend on the machine; compare the rows within a table.`, "");
  L.push("## Bundle size", "");
  L.push("What a consumer's bundler ships (tree-shaken ESM, minified, browser target) when importing only the listed names.", "");
  L.push("| Import | Minified | Gzip | Brotli |", "|---|---:|---:|---:|");
  for (const b of sizes.bundles) L.push(`| \`${b.entry}\` | ${b.minified} B | ${b.gzip} B | ${b.brotli} B |`);
  L.push("", `All published JavaScript in the package (every entry point, unminified): ESM ${sizes.dist.esm.bytes} B (${sizes.dist.esm.gzip} B gzip), CommonJS ${sizes.dist.cjs.bytes} B (${sizes.dist.cjs.gzip} B gzip).`, "");
  L.push("## Speed", "");
  for (const g of groups) {
    L.push(`### ${g.title}`, "", g.note, "");
    L.push("| Scenario | Time per operation | Operations per second |", "|---|---:|---:|");
    for (const r of g.results) L.push(`| ${r.name} | ${fmtNs(r.nsPerOp)} | ${fmtOps(r.nsPerOp)} |`);
    L.push("");
    if (g.pairs.length) {
      L.push("| Callsign scenario | Median paired difference | Negative rounds |", "|---|---:|---:|");
      for (const p of g.pairs) L.push(`| ${p.callsign} | ${p.extraNs >= 0 ? "+" : "-"}${fmtNs(Math.abs(p.extraNs))} | ${p.negativeRounds} |`);
      L.push("");
    }
  }
  return L.join("\n");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
