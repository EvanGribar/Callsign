#!/usr/bin/env node
// CLI scale benchmark: how the built `callsign` CLI behaves on projects of 1,000 to 100,000 error locations.
//
//   node benchmark/cli-scale/run.mjs                      1k, 10k and 100k locations (several minutes)
//   node benchmark/cli-scale/run.mjs --sizes 1000,10000   choose sizes
//   node benchmark/cli-scale/run.mjs --runs 3             repeat every timing and report the median (default 3, 1 for sizes >= 100k)
//   node benchmark/cli-scale/run.mjs --write              also save results/report.md and results/results.json
//   node benchmark/cli-scale/run.mjs --smoke              tiny sizes, checks only that every step works (used in CI)
//
// Timings and memory are machine-specific and are never asserted in CI.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { editProject, writeMonorepo, writeProject } from "./lib/generate.mjs";
import { withCleanup } from "./lib/cleanup.mjs";
import { median, runCli } from "./lib/measure.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);

const smoke = flag("--smoke");
const sizes = (smoke ? "200" : opt("--sizes", "1000,10000,100000")).split(",").map(Number);
const baseRuns = Number(opt("--runs", smoke ? 1 : 3));

const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@b", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@b" } });
const gitInit = (root) => {
  git(root, "init", "-q");
  git(root, "config", "--local", "core.autocrlf", "false");
  git(root, "config", "commit.gpgsign", "false");
};
const commit = (root, msg) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", msg);
};

/** Run `args` `runs` times (the same state each time), keep the median time and the largest memory. */
function step(cwd, args, { runs, expect = [0] }) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const r = runCli(cwd, args);
    if (!expect.includes(r.code)) throw new Error(`callsign ${args.join(" ")} exited ${r.code}\n${r.stderr}\n${r.stdout.slice(0, 500)}`);
    samples.push(r);
  }
  return { ms: median(samples.map((s) => s.ms)), rssMb: Math.max(...samples.map((s) => s.rssMb ?? 0)), stdout: samples[0].stdout };
}

const json = (s) => JSON.parse(s.stdout);

async function single(sites, runs) {
  const root = mkdtempSync(join(tmpdir(), "callsign-scale-"));
  return withCleanup(root, async () => {
    const p = writeProject(root, { sites });
    gitInit(root);
    writeFileSync(join(root, ".gitignore"), "node_modules\n");
    commit(root, "init");
    const out = { kind: "single project", requestedSites: sites, files: p.files, locations: null, steps: {} };

    const scan = step(root, ["scan", "--json"], { runs });
    out.locations = json(scan).errorLocations;
    out.steps["scan"] = scan;

    // Assigning codes rewrites every file, so it can only run once from a clean state.
    out.steps["generate (first run: assign every code)"] = step(root, ["generate", "--json"], { runs: 1 });
    commit(root, "generated");
    out.steps["check (everything coded)"] = step(root, ["check", "--json"], { runs });
    out.steps["generate (nothing to do)"] = step(root, ["generate", "--json"], { runs });
    out.steps["check --changed (nothing changed)"] = step(root, ["check", "--changed", "--json"], { runs });

    // A realistic change: 1% of files get a new throw and a line added at the top (every line moves).
    const edited = await editProject(root, { files: p.files, fraction: 0.01 });
    out.edited = edited.length;
    out.steps["check --changed (1% of files edited)"] = step(root, ["check", "--changed", "--json"], { runs, expect: [0, 1] });
    out.steps["check (1% of files edited)"] = step(root, ["check", "--json"], { runs, expect: [0, 1] });
    out.steps["generate (reconcile 1% edited)"] = step(root, ["generate", "--json"], { runs: 1 });
    out.registryEntries = json(step(root, ["check", "--json"], { runs: 1 })).summary?.identified ?? null;
    return out;
  });
}

async function monorepo(sites, packages, runs) {
  const root = mkdtempSync(join(tmpdir(), "callsign-scale-mono-"));
  return withCleanup(root, async () => {
    const p = writeMonorepo(root, { sites, packages });
    gitInit(root);
    writeFileSync(join(root, ".gitignore"), "node_modules\n");
    commit(root, "init");
    const out = { kind: `monorepo, ${packages} packages`, requestedSites: sites, files: p.files, locations: null, steps: {} };
    const scan = step(root, ["scan", "--json"], { runs });
    out.locations = json(scan).workspaces.reduce((n, w) => n + w.errorLocations, 0);
    out.steps["scan"] = scan;
    out.steps["generate (first run: assign every code)"] = step(root, ["generate", "--json"], { runs: 1 });
    commit(root, "generated");
    out.steps["check (everything coded)"] = step(root, ["check", "--json"], { runs });
    out.steps["check --changed (nothing changed)"] = step(root, ["check", "--changed", "--json"], { runs });
    return out;
  });
}

const fmtMs = (ms) => (ms >= 10000 ? `${(ms / 1000).toFixed(1)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(0)} ms`);
const fmtN = (n) => n.toLocaleString("en-US");

function report(runs, machine) {
  const lines = [];
  lines.push(`Machine: ${machine}. Each timing is the median of up to ${baseRuns} runs; memory is the peak resident set of the CLI process.`, "");
  for (const r of runs) {
    lines.push(`### ${r.kind}: ${fmtN(r.locations)} error locations in ${fmtN(r.files)} files`, "");
    lines.push("| Step | Time | Peak memory | µs per location |", "|---|---:|---:|---:|");
    for (const [name, s] of Object.entries(r.steps)) {
      lines.push(`| ${name} | ${fmtMs(s.ms)} | ${s.rssMb.toFixed(0)} MB | ${((s.ms * 1000) / r.locations).toFixed(0)} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function main() {
  const machine = `${os.cpus()[0]?.model.trim()} x${os.cpus().length}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB RAM, Node ${process.versions.node}, ${process.platform}`;
  const results = [];
  for (const sites of sizes) {
    const runs = sites >= 100000 ? 1 : baseRuns;
    console.error(`single project, ${sites} sites...`);
    results.push(await single(sites, runs));
    const packages = smoke ? 4 : Math.max(5, Math.round(sites / 1000));
    console.error(`monorepo, ${sites} sites in ${packages} packages...`);
    results.push(await monorepo(sites, packages, runs));
  }
  const md = report(results, machine);
  console.log(md);
  if (smoke) {
    for (const r of results) if (!(r.locations > 0)) throw new Error(`no locations found for ${r.kind}`);
    console.error("smoke run ok");
  }
  if (flag("--write")) {
    mkdirSync(join(here, "results"), { recursive: true });
    writeFileSync(join(here, "results", "report.md"), md + "\n");
    writeFileSync(join(here, "results", "results.json"), JSON.stringify({ machine, results: results.map(({ steps, ...r }) => ({ ...r, steps: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, { ms: Math.round(v.ms), rssMb: Math.round(v.rssMb) }])) })) }, null, 2) + "\n");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
