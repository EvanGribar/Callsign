#!/usr/bin/env node
// Callsign agent effectiveness benchmark. See benchmark/README.md.
//
//   node benchmark/bench.mjs validate [--groups A,B,C] [--tasks T01,T02]
//   node benchmark/bench.mjs candidates
//   node benchmark/bench.mjs prepare --task T01 --group C --out <dir>
//   node benchmark/bench.mjs run [--agent claude-code] [--model <id>] [--reps 3] [--groups A,B,C]
//                                [--tasks T01,...] [--seed 1] [--timeout-min 15] [--concurrency 1]
//                                [--isolate-config] [--out benchmark/results/<stamp>] [--keep-workspaces]
//   node benchmark/bench.mjs report <results dir>

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AGENTS } from "./lib/agents.mjs";
import { gradeRun } from "./lib/grade.mjs";
import { classifyOutcome } from "./lib/outcome.mjs";
import { buildPrompt } from "./lib/prompt.mjs";
import { writeReport } from "./lib/report.mjs";
import { parseStreamJson, transcriptMetrics } from "./lib/transcript.mjs";
import { candidateSites, validateTasks } from "./lib/validate.mjs";
import { BENCH_DIR, DEFAULT_GROUPS, GROUPS, REPO_ROOT, prepareWorkspace, runScenario } from "./lib/workspace.mjs";
import { TASKS } from "./tasks/tasks.mjs";
import { HARD_TASKS } from "./tasks/hard.mjs";
import { INCIDENT_TASKS } from "./tasks/incident.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    groups: { type: "string" },
    tasks: { type: "string" },
    suite: { type: "string", default: "core" },
    info: { type: "string" },
    task: { type: "string" },
    group: { type: "string" },
    out: { type: "string" },
    agent: { type: "string", default: "claude-code" },
    model: { type: "string" },
    effort: { type: "string" },
    reps: { type: "string", default: "3" },
    seed: { type: "string", default: "1" },
    "timeout-min": { type: "string", default: "15" },
    concurrency: { type: "string", default: "1" },
    "isolate-config": { type: "boolean", default: false },
    "subscription-only": { type: "boolean", default: false },
    sandbox: { type: "boolean", default: false },
    "keep-workspaces": { type: "boolean", default: false },
    "claude-bin": { type: "string" },
    "claude-arg": { type: "string", multiple: true },
  },
});

const command = positionals[0];

function selectTasks() {
  // `--suite core` (default): the original 30 tasks. `hard`: the harder suite. `all`: both.
  const suites = { core: TASKS, hard: HARD_TASKS, incident: INCIDENT_TASKS, all: [...TASKS, ...HARD_TASKS, ...INCIDENT_TASKS] };
  const pool = suites[values.suite];
  if (!pool) die(`Unknown suite ${values.suite}. Suites: ${Object.keys(suites).join(", ")}`);
  if (!values.tasks) return pool;
  const everything = suites.all;
  const ids = values.tasks.split(",").map((s) => s.trim());
  const unknown = ids.filter((id) => !everything.some((t) => t.id === id));
  if (unknown.length) die(`Unknown task(s): ${unknown.join(", ")}`);
  return everything.filter((t) => ids.includes(t.id));
}

function selectGroups() {
  const groups = values.groups ? values.groups.split(",").map((s) => s.trim()) : DEFAULT_GROUPS;
  const unknown = groups.filter((g) => !GROUPS[g]);
  if (unknown.length) die(`Unknown group(s): ${unknown.join(", ")}. Groups: ${Object.keys(GROUPS).join(", ")}`);
  return groups;
}

function die(message) {
  console.error(message);
  process.exit(2);
}

/** Deterministic shuffle (mulberry32) so run order doesn't systematically favour a group. */
function shuffle(items, seed) {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function commitSha() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function run() {
  if (values["subscription-only"] && values["isolate-config"]) {
    die("--subscription-only and --isolate-config can't be combined: an empty config dir has no subscription sign-in.");
  }
  const agent = AGENTS[values.agent];
  if (!agent) die(`Unknown agent ${values.agent}. Agents: ${Object.keys(AGENTS).join(", ")}`);
  const tasks = selectTasks();
  const groups = selectGroups();
  const reps = Number(values.reps);
  const seed = Number(values.seed);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = resolve(values.out ?? join(BENCH_DIR, "results", `${stamp}-${values.agent}`));
  mkdirSync(join(outDir, "transcripts"), { recursive: true });
  // Workspaces live outside the repository so agents can't find the tasks or reference fixes.
  const workRoot = mkdtempSync(join(tmpdir(), "callsign-bench-"));
  const cacheDir = join(workRoot, "_cache");

  const plan = [];
  for (let rep = 1; rep <= reps; rep++) for (const task of tasks) for (const group of groups) plan.push({ task, group, rep });
  const order = shuffle(plan, seed);

  const meta = {
    agent: values.agent,
    model: values.model,
    effort: values.effort,
    reps,
    seed,
    groups,
    tasks: tasks.map((t) => t.id),
    startedAt: new Date().toISOString(),
    commit: commitSha(),
    node: process.version,
    platform: process.platform,
    isolateConfig: values["isolate-config"],
    subscriptionOnly: values["subscription-only"],
    sandbox: values.sandbox,
    timeoutMin: Number(values["timeout-min"]),
  };
  writeFileSync(join(outDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  console.log(`${order.length} runs -> ${outDir}`);
  if (values.sandbox && process.platform === "win32") {
    console.log("Warning: Claude Code's Bash sandbox doesn't run on native Windows. File tools stay confined, shell commands don't. Use WSL2 for full isolation.");
  }
  if (values.agent === "claude-code" && !values["isolate-config"]) {
    console.log("Note: --isolate-config is off, so your user-level Claude Code configuration may load. See README.");
  }

  let next = 0;
  let done = 0;
  let stopped;
  const worker = async () => {
    while (next < order.length && !stopped) {
      const item = order[next++];
      const runId = `${item.task.id}-${item.group}-r${item.rep}`;
      const ws = join(workRoot, runId, "shop-service");
      const record = await runOne({ ...item, runId, ws, cacheDir, agent, outDir });
      appendFileSync(join(outDir, "runs.jsonl"), JSON.stringify(record) + "\n");
      done++;
      const g = record.grade ?? {};
      console.log(
        `[${done}/${order.length}] ${runId}: location ${g.lineCorrect ? "exact" : g.functionCorrect ? "function" : g.fileCorrect ? "file" : "miss"}, ` +
          `fix ${g.fixed ? "yes" : "no"}, ${(record.wallMs / 1000).toFixed(0)}s, ${record.metrics?.toolCalls ?? "?"} tool calls` +
          (record.agentError ? `, agent error: ${record.agentError}` : ""),
      );
      if (!values["keep-workspaces"]) rmSync(join(workRoot, runId), { recursive: true, force: true });
      if (record.usageLimit) {
        stopped = `usage limit reached during ${runId}`;
        console.error(`\nStopping: ${stopped}. Remaining runs were not started.`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(values.concurrency)) }, worker));
  if (!values["keep-workspaces"]) rmSync(workRoot, { recursive: true, force: true });
  meta.finishedAt = new Date().toISOString();
  meta.plannedRuns = order.length;
  meta.completedRuns = done;
  if (stopped) meta.stopped = stopped;
  writeFileSync(join(outDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  console.log("\n" + writeReport(outDir));
  if (values.agent === "oracle" || values.agent === "noop") {
    // The pipeline agents have known answers: oracle must get everything right, noop nothing.
    const runs = readFileSync(join(outDir, "runs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const expected = values.agent === "oracle";
    const wrong = runs.filter((r) => r.grade.lineCorrect !== expected || r.grade.fixed !== expected || (r.group === "C" && !r.grade.callsignCheckPassed));
    if (wrong.length) {
      console.error(`Pipeline check failed for ${wrong.map((r) => r.runId).join(", ")}`);
      process.exit(1);
    }
    console.log(`Pipeline check passed: ${values.agent} scored ${expected ? "100%" : "0%"} as expected.`);
  }
}

async function runOne({ task, group, rep, runId, ws, cacheDir, agent, outDir }) {
  const info = prepareWorkspace({ task, group, dest: ws, cacheDir });
  const response = runScenario(ws, task);
  if (response.error || response.status !== 500) throw new Error(`${runId}: scenario did not fail as expected; run validate`);
  const prompt = buildPrompt({ task, response });
  const started = Date.now();
  const outcome = await agent({
    ws,
    prompt,
    task,
    info,
    options: {
      model: values.model,
      effort: values.effort,
      timeoutMs: Number(values["timeout-min"]) * 60_000,
      isolateConfig: values["isolate-config"],
      subscriptionOnly: values["subscription-only"],
      sandbox: values.sandbox,
      claudeBin: values["claude-bin"],
      claudeArgs: values["claude-arg"],
    },
  });
  const wallMs = Date.now() - started;
  writeFileSync(join(outDir, "transcripts", `${runId}.jsonl`), outcome.transcriptText ?? "");
  if (outcome.stderr) writeFileSync(join(outDir, "transcripts", `${runId}.stderr.txt`), outcome.stderr);
  const metrics =
    values.agent === "claude-code"
      ? transcriptMetrics(parseStreamJson(outcome.transcriptText ?? ""), {
          targetFile: info.location.file,
          forbiddenPaths: [REPO_ROOT, BENCH_DIR, "benchmark/tasks", "tasks.mjs"],
        })
      : undefined;
  const grade = gradeRun({ ws, task, group, info });
  const { agentError, infrastructureFailure, usageLimit } = classifyOutcome(outcome, metrics);
  return {
    runId,
    task: task.id,
    group,
    rep,
    target: { file: info.location.file, line: info.throwLine, function: info.location.symbol },
    publicCode: info.publicCode ?? null,
    prompt,
    wallMs,
    agentError,
    infrastructureFailure,
    usageLimit,
    metrics,
    grade,
  };
}

async function main() {
  switch (command) {
    case "validate": {
      const { failures } = validateTasks({ tasks: selectTasks(), groups: selectGroups() });
      if (failures.length) {
        console.error(`\n${failures.length} problem(s):\n\n${failures.join("\n\n")}`);
        process.exit(1);
      }
      console.log("\nAll tasks valid.");
      break;
    }
    case "candidates": {
      const rows = candidateSites(selectTasks(), Object.keys(GROUPS));
      console.log("Registered error locations consistent with the public code alone (a property of the input, not an agent result):");
      console.table(rows);
      break;
    }
    case "prepare": {
      const task = [...TASKS, ...HARD_TASKS, ...INCIDENT_TASKS].find((t) => t.id === values.task);
      if (!task || !GROUPS[values.group] || !values.out) die("Usage: prepare --task T01 --group C --out <dir>");
      const dest = resolve(values.out);
      if (existsSync(dest)) die(`${dest} already exists`);
      const info = prepareWorkspace({ task, group: values.group, dest, cacheDir: join(tmpdir(), "callsign-bench-cache") });
      const response = runScenario(dest, task);
      writeFileSync(join(dest, "..", `${task.id}-${values.group}.prompt.txt`), buildPrompt({ task, response }));
      // The grader needs the hidden facts; keep them outside the workspace the agent sees.
      writeFileSync(join(dest, "..", `${task.id}-${values.group}.info.json`), JSON.stringify(info, null, 2) + "\n");
      console.log(`Workspace: ${dest}\nPrompt: ${join(dest, "..", `${task.id}-${values.group}.prompt.txt`)}\nTarget: ${info.location.file}:${info.throwLine}`);
      break;
    }
    case "grade": {
      // Grades a workspace prepared with `prepare` and worked on by an agent run by hand (or as a
      // subagent): node bench.mjs grade --task H01 --group A --out <workspace>
      const task = [...TASKS, ...HARD_TASKS, ...INCIDENT_TASKS].find((t) => t.id === values.task);
      if (!task || !GROUPS[values.group] || !values.out) die("Usage: grade --task H01 --group C --out <workspace> [--info <file>]");
      const ws = resolve(values.out);
      const info = JSON.parse(readFileSync(values.info ?? join(ws, "..", `${task.id}-${values.group}.info.json`), "utf8"));
      console.log(JSON.stringify(gradeRun({ ws, task, group: values.group, info }), null, 2));
      break;
    }
    case "run":
      await run();
      break;
    case "report": {
      const dir = positionals[1];
      if (!dir) die("Usage: report <results dir>");
      console.log(writeReport(resolve(dir)));
      break;
    }
    default:
      die(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 12).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  }
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exit(1);
});
