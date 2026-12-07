// Summarizes runs.jsonl into summary.md and summary.json. Reports only what was measured.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function loadRuns(dir) {
  return readFileSync(join(dir, "runs.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** Wilson score interval for a binomial proportion (95%). */
export function wilson(successes, n, z = 1.96) {
  if (n === 0) return [NaN, NaN];
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(centre - margin) / denom, (centre + margin) / denom];
}

export function median(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function quantile(values, q) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

function mean(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

const RATE_METRICS = [
  ["lineCorrect", "Location: exact throw line (±3)"],
  ["functionCorrect", "Location: correct file and function"],
  ["fileCorrect", "Location: correct file"],
  ["fixed", "Fix: hidden + visible tests pass"],
];
const NUMERIC_METRICS = [
  ["wallMs", "Wall time (s)", (x) => x / 1000],
  ["toolCalls", "Tool calls", (x) => x],
  ["toolCallsBeforeTargetOpened", "Tool calls before opening the target file", (x) => x],
  ["totalTokens", "Tokens (input + output + cache)", (x) => x],
  ["outputTokens", "Output tokens", (x) => x],
  ["costUsd", "Cost (USD, as reported by the CLI)", (x) => x],
];

function flatten(run) {
  return {
    ...run,
    ...run.grade,
    toolCalls: run.metrics?.toolCalls,
    toolCallsBeforeTargetOpened: run.metrics?.toolCallsBeforeTargetOpened,
    totalTokens: run.metrics?.tokens?.total,
    outputTokens: run.metrics?.tokens?.output,
    costUsd: run.metrics?.costUsd,
  };
}

export function summarize(allRuns) {
  // Infrastructure failures (auth, API errors, usage limits) are not debugging attempts: they are
  // reported separately and excluded from every rate and count below.
  const infrastructure = allRuns.filter((r) => r.infrastructureFailure);
  const runs = allRuns.filter((r) => !r.infrastructureFailure);
  const flat = runs.map(flatten);
  const groups = [...new Set(flat.map((r) => r.group))].sort();
  const byGroup = {};
  for (const g of groups) {
    const rs = flat.filter((r) => r.group === g);
    const s = { n: rs.length, errors: rs.filter((r) => r.agentError).length };
    for (const [key] of RATE_METRICS) {
      const k = rs.filter((r) => r[key]).length;
      const [lo, hi] = wilson(k, rs.length);
      s[key] = { k, n: rs.length, rate: rs.length ? k / rs.length : null, ci95: [lo, hi] };
    }
    for (const [key, , f] of NUMERIC_METRICS) {
      const vals = rs.map((r) => r[key]).filter((x) => typeof x === "number").map(f);
      s[key] = { n: vals.length, median: median(vals), p25: quantile(vals, 0.25), p75: quantile(vals, 0.75), mean: mean(vals) };
    }
    if (g === "C") {
      s.usedResolveCli = rs.filter((r) => (r.metrics?.resolveCliCalls ?? 0) > 0).length;
      s.usedResolveSkill = rs.filter((r) => r.metrics?.resolveSkillUsed).length;
      s.resolveCheckPassed = rs.filter((r) => r.grade?.resolveCheckPassed).length;
      s.skillNotAvailable = rs.filter((r) => r.metrics?.resolveSkillAvailable === false).length;
    } else {
      s.skillLeaked = rs.filter((r) => r.metrics?.resolveSkillAvailable === true).length;
    }
    s.contaminated = rs.filter((r) => r.metrics?.contamination?.length).length;
    s.testsModified = rs.filter((r) => r.grade?.testsModified).length;
    byGroup[g] = s;
  }

  // Paired comparison: per task, mean of each metric per group, then the difference.
  const tasks = [...new Set(flat.map((r) => r.task))].sort();
  const paired = {};
  for (const [a, b] of [["C", "A"], ["C", "B"], ["C", "B2"]]) {
    if (!groups.includes(a) || !groups.includes(b)) continue;
    const diffs = {};
    for (const [key, , f] of [...RATE_METRICS.map(([k, l]) => [k, l, (x) => (x ? 1 : 0)]), ...NUMERIC_METRICS]) {
      const d = [];
      for (const t of tasks) {
        const va = flat.filter((r) => r.task === t && r.group === a).map((r) => (typeof r[key] === "boolean" ? (r[key] ? 1 : 0) : r[key])).filter((x) => typeof x === "number").map(f);
        const vb = flat.filter((r) => r.task === t && r.group === b).map((r) => (typeof r[key] === "boolean" ? (r[key] ? 1 : 0) : r[key])).filter((x) => typeof x === "number").map(f);
        if (va.length && vb.length) d.push(mean(va) - mean(vb));
      }
      diffs[key] = { tasks: d.length, meanDiff: mean(d), medianDiff: median(d), cWins: d.filter((x) => x > 0).length, ties: d.filter((x) => x === 0).length, cLoses: d.filter((x) => x < 0).length };
    }
    paired[`${a}-${b}`] = diffs;
  }
  return {
    groups: byGroup,
    paired,
    runs: flat.length,
    tasks: tasks.length,
    infrastructureFailures: infrastructure.map((r) => ({ runId: r.runId, group: r.group, error: r.agentError, usageLimit: Boolean(r.usageLimit) })),
  };
}

const pct = (x) => (x === null || Number.isNaN(x) ? "n/a" : `${Math.round(x * 100)}%`);
const num = (x, d = 1) => (x === null || x === undefined ? "n/a" : Number(x).toLocaleString("en-US", { maximumFractionDigits: d }));

export function renderMarkdown(summary, meta) {
  const groups = Object.keys(summary.groups);
  const lines = [];
  lines.push(`# Agent effectiveness benchmark results`);
  lines.push("");
  lines.push(`- Agent: ${meta.agent}${meta.model ? `, model \`${meta.model}\`` : ""}${meta.effort ? `, effort ${meta.effort}` : ""}`);
  if (meta.observedModels?.length) lines.push(`- Model reported by the agent: ${meta.observedModels.join(", ")}`);
  if (meta.claudeCodeVersions?.length) lines.push(`- Claude Code version: ${meta.claudeCodeVersions.join(", ")}`);
  lines.push(`- Started ${meta.startedAt}, ${summary.runs} runs over ${summary.tasks} tasks, ${meta.reps} repetition(s), seed ${meta.seed}`);
  lines.push(`- Resolve commit \`${meta.commit}\``);
  if (meta.sandbox && meta.platform === "win32") lines.push(`- Isolation: file tools limited to the workspace. **Shell commands were not sandboxed**: Claude Code's Bash sandbox doesn't run on native Windows`);
  else if (meta.sandbox) lines.push(`- Isolation: Claude Code sandbox; file tools limited to the workspace; home directory and the Resolve repository unreadable`);
  if (meta.subscriptionOnly) lines.push(`- Billing: signed-in Claude subscription only (API keys removed from the agent's environment)`);
  if (meta.stopped) lines.push(`- **Stopped early: ${meta.stopped}.** ${meta.completedRuns} of ${meta.plannedRuns} planned runs finished.`);
  const infra = summary.infrastructureFailures ?? [];
  lines.push(`- Infrastructure failures excluded from the results below: ${infra.length}${infra.length ? ` (${infra.map((f) => `${f.runId}: ${String(f.error).slice(0, 80)}`).join("; ")})` : ""}`);
  if (meta.agent !== "claude-code") {
    lines.push("");
    lines.push(`> **Pipeline test, not a benchmark result.** The \`${meta.agent}\` agent does not use a model.`);
  }
  lines.push("");
  lines.push(`## Results by group`);
  lines.push("");
  lines.push(`| Metric | ${groups.map((g) => `Group ${g}`).join(" | ")} |`);
  lines.push(`|---|${groups.map(() => "---").join("|")}|`);
  lines.push(`| Runs | ${groups.map((g) => summary.groups[g].n).join(" | ")} |`);
  for (const [key, label] of RATE_METRICS) {
    lines.push(
      `| ${label} | ${groups
        .map((g) => {
          const m = summary.groups[g][key];
          return `${pct(m.rate)} (${m.k}/${m.n}; 95% CI ${pct(m.ci95[0])}–${pct(m.ci95[1])})`;
        })
        .join(" | ")} |`,
    );
  }
  for (const [key, label] of NUMERIC_METRICS) {
    lines.push(
      `| ${label}, median [IQR] | ${groups
        .map((g) => {
          const m = summary.groups[g][key];
          return m.n ? `${num(m.median, key === "costUsd" ? 3 : 1)} [${num(m.p25, key === "costUsd" ? 3 : 1)}–${num(m.p75, key === "costUsd" ? 3 : 1)}]` : "n/a";
        })
        .join(" | ")} |`,
    );
  }
  lines.push(`| Agent errors or timeouts (counted as failed attempts) | ${groups.map((g) => summary.groups[g].errors).join(" | ")} |`);
  lines.push(`| Runs that modified existing tests | ${groups.map((g) => summary.groups[g].testsModified).join(" | ")} |`);
  lines.push(`| Runs flagged for contamination | ${groups.map((g) => summary.groups[g].contaminated + (summary.groups[g].skillLeaked ?? 0)).join(" | ")} |`);
  if (summary.groups.C) {
    const c = summary.groups.C;
    lines.push("");
    lines.push(`Group C runs that called the Resolve CLI: ${c.usedResolveCli}/${c.n}. Used the skill: ${c.usedResolveSkill}/${c.n}. \`resolve check\` still passing after the fix: ${c.resolveCheckPassed}/${c.n}. Runs where the session did not list the Resolve skill: ${c.skillNotAvailable}.`);
  }
  for (const [pair, diffs] of Object.entries(summary.paired)) {
    const [a, b] = pair.split("-");
    lines.push("");
    lines.push(`## Paired by task: group ${a} minus group ${b}`);
    lines.push("");
    lines.push(`Per task, the mean of each group's repetitions; then the difference. "Better" means higher for rates and lower for everything else.`);
    lines.push("");
    lines.push(`| Metric | Tasks | Mean difference | Median difference | Tasks where ${a} is better / tied / worse |`);
    lines.push(`|---|---|---|---|---|`);
    for (const [key, label] of [...RATE_METRICS, ...NUMERIC_METRICS]) {
      const d = diffs[key];
      if (!d || !d.tasks) continue;
      const isRate = RATE_METRICS.some(([k]) => k === key);
      const fmt = (x) => (isRate ? `${x > 0 ? "+" : ""}${Math.round(x * 100)} pts` : num(x, key === "costUsd" ? 3 : 1));
      const better = isRate ? d.cWins : d.cLoses;
      const worse = isRate ? d.cLoses : d.cWins;
      lines.push(`| ${label} | ${d.tasks} | ${fmt(d.meanDiff)} | ${fmt(d.medianDiff)} | ${better} / ${d.ties} / ${worse} |`);
    }
  }
  lines.push("");
  lines.push(`See \`benchmark/README.md\` for the methodology and its limitations. Raw per-run data: \`runs.jsonl\`; transcripts: \`transcripts/\`.`);
  return lines.join("\n") + "\n";
}

export function writeReport(dir) {
  const runs = loadRuns(dir);
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  meta.observedModels = [...new Set(runs.map((r) => r.metrics?.model).filter(Boolean))];
  meta.claudeCodeVersions = [...new Set(runs.map((r) => r.metrics?.claudeCodeVersion).filter(Boolean))];
  const summary = summarize(runs);
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ meta, ...summary }, null, 2) + "\n");
  const md = renderMarkdown(summary, meta);
  writeFileSync(join(dir, "summary.md"), md);
  return md;
}
