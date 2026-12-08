#!/usr/bin/env node
// Error-code maintenance benchmark. Deterministic, no model, no network.
//
//   node benchmark/maintenance/run.mjs            run and print the summary
//   node benchmark/maintenance/run.mjs --write    run and update results/ and the README summary
//   node benchmark/maintenance/run.mjs --check    run and fail if results/ or the README are out of date (CI)
//   node benchmark/maintenance/run.mjs --keep     keep the workspaces (printed) for inspection
//
// Requires the built CLI: pnpm build.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateMergeConflictRate } from "./lib/merge-odds.mjs";
import { PROFILES } from "./lib/profiles.mjs";
import { renderReport, renderSummary } from "./lib/report.mjs";
import { runProfile } from "./lib/run-scenario.mjs";
import { EVENTS } from "./lib/scenario.mjs";
import { MAINT_DIR, cliBuilt } from "./lib/workspace.mjs";

const args = new Set(process.argv.slice(2));
if (!cliBuilt()) {
  console.error("Build the packages first: pnpm build");
  process.exit(2);
}

const results = {
  schemaVersion: 1,
  events: EVENTS.map(({ id, kind, title, detail, version }) => ({ id, kind, title, detail: detail ?? null, version: version ?? null })),
  profiles: Object.fromEntries(Object.entries(PROFILES).map(([k, p]) => [k, { form: p.form, label: p.label, description: p.description }])),
  runs: {},
  registryMergeConflicts: await estimateMergeConflictRate(),
};
for (const name of Object.keys(PROFILES)) {
  const run = runProfile(name, { keep: args.has("--keep") });
  if (run.workspace) console.error(`${name}: ${run.workspace}`);
  delete run.workspace;
  results.runs[name] = run;
}

const json = JSON.stringify(results, null, 2) + "\n";
const report = renderReport(results);
const readmePath = join(MAINT_DIR, "README.md");
const readme = readFileSync(readmePath, "utf8");
const START = "<!-- maintenance:summary:start -->";
const END = "<!-- maintenance:summary:end -->";
const [head, rest] = readme.split(START);
if (rest === undefined || !rest.includes(END)) throw new Error("README.md is missing the summary markers");
const nextReadme = `${head}${START}\n${renderSummary(results)}${END}${rest.split(END)[1]}`;

const files = [
  [join(MAINT_DIR, "results/results.json"), json],
  [join(MAINT_DIR, "results/report.md"), report],
  [readmePath, nextReadme],
];
if (args.has("--check")) {
  const stale = files.filter(([path, text]) => {
    try {
      return readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== text;
    } catch {
      return true;
    }
  });
  if (stale.length) {
    console.error(`Out of date: ${stale.map(([p]) => p).join(", ")}`);
    console.error("The benchmark's results changed. Run `pnpm bench:maintenance --write`, review the diff and commit it.");
    process.exit(1);
  }
  console.log("Maintenance benchmark results are up to date.");
} else if (args.has("--write")) {
  for (const [path, text] of files) writeFileSync(path, text);
  console.log("Wrote results/results.json, results/report.md and the README summary.");
} else {
  process.stdout.write(renderSummary(results));
}
