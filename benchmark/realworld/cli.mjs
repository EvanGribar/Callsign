// Real-application pilot driver.
//   node cli.mjs prepare  --actual <clone> --root <dir> [--bugs RW1,RW2]   build workspaces, packets, prompts, hidden tests
//   node cli.mjs validate --root <dir>                                      model-free checks (hidden test fails on buggy, passes with the real fix)
//   node cli.mjs run      --root <dir> --out <dir> [--model m --effort e --timeout-min 25 --seed 1 --sandbox --subscription-only]
//   node cli.mjs grade    --root <dir> --bug RW1 --group A
// Workspaces must be outside the Callsign repository and your home directory when --sandbox is used.

import { parseArgs } from "node:util";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { AGENTS } from "../lib/agents.mjs";
import { classifyOutcome } from "../lib/outcome.mjs";
import { parseStreamJson, transcriptMetrics } from "../lib/transcript.mjs";
import { BUGS, bugFacts, buildBase, buildGroup, buildPacket, buildPrompt, gradeRun, renderPacket, runTests } from "./lib.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { actual: { type: "string" }, root: { type: "string" }, out: { type: "string" }, bugs: { type: "string" }, bug: { type: "string" }, group: { type: "string" }, groups: { type: "string", default: "A,M,C" },
    model: { type: "string" }, effort: { type: "string" }, "timeout-min": { type: "string", default: "25" }, seed: { type: "string", default: "1" }, sandbox: { type: "boolean", default: false }, "subscription-only": { type: "boolean", default: false }, "claude-bin": { type: "string" }, "max-runs": { type: "string", default: "12" } },
});
const root = values.root && resolve(values.root);
const selected = () => (values.bugs ? values.bugs.split(",").map((id) => BUGS.find((b) => b.id === id)) : BUGS);
const groups = values.groups.split(",");
const wsOf = (bug, g) => join(root, "ws", `${bug}-${g}`);
const factsOf = (bug) => JSON.parse(readFileSync(join(root, "facts", `${bug}.json`), "utf8"));

function prepare() {
  const actual = resolve(values.actual);
  const cacheDir = join(root, "_cache");
  for (const bug of selected()) {
    console.log(`== ${bug.id} (${bug.category}) base`);
    const base = join(root, "base", bug.id);
    const facts = buildBase({ actual, bug, dest: base });
    mkdirSync(join(root, "facts"), { recursive: true });
    writeFileSync(join(root, "facts", `${bug.id}.json`), JSON.stringify(facts, null, 2) + "\n");
    const hidden = join(root, "hidden", bug.id);
    for (const t of facts.tests) {
      mkdirSync(dirname(join(hidden, t)), { recursive: true });
      writeFileSync(join(hidden, t), spawnSync("git", ["-C", actual, "show", `${bug.fix}:${t}`], { encoding: "buffer", maxBuffer: 1 << 28 }).stdout);
    }
    for (const g of groups) {
      console.log(`   group ${g}`);
      const ws = wsOf(bug.id, g);
      const info = buildGroup({ base, group: g, dest: ws, cacheDir });
      const packet = buildPacket({ bug, ws, facts, hiddenDir: hidden });
      mkdirSync(join(root, "prompts"), { recursive: true });
      writeFileSync(join(root, "prompts", `${bug.id}-${g}.txt`), buildPrompt(renderPacket(packet)));
      writeFileSync(join(root, "prompts", `${bug.id}-${g}.packet.json`), JSON.stringify({ ...packet, sites: info.sites }, null, 2) + "\n");
      console.log(`      hidden test fails on buggy code: ${packet.hiddenFailsOnBuggy}; log lines captured: ${packet.lines ? packet.lines.length : 0}`);
    }
  }
}

/** Rebuilds packets and prompts for existing workspaces (no reinstall). */
function packets() {
  for (const bug of selected()) {
    const facts = factsOf(bug.id);
    for (const g of groups) {
      const ws = wsOf(bug.id, g);
      const packet = buildPacket({ bug, ws, facts, hiddenDir: join(root, "hidden", bug.id) });
      const prev = join(root, "prompts", `${bug.id}-${g}.packet.json`);
      const sites = existsSync(prev) ? JSON.parse(readFileSync(prev, "utf8")).sites : undefined;
      writeFileSync(join(root, "prompts", `${bug.id}-${g}.txt`), buildPrompt(renderPacket(packet)));
      writeFileSync(prev, JSON.stringify({ ...packet, sites }, null, 2) + "\n");
      console.log(`${bug.id}-${g}: hidden fails on buggy ${packet.hiddenFailsOnBuggy}; ${packet.lines ? packet.lines.length : 0} log lines; code line: ${(packet.lines ?? []).some((l) => /^\s+code:/.test(l))}`);
    }
  }
}

function validate() {
  let bad = 0;
  // The project's own agent hooks (.claude/settings.json) run on every tool call and fail closed without these.
  for (const tool of ["jq", "git", "openssl"]) {
    if (spawnSync("sh", ["-c", `command -v ${tool}`]).status !== 0) { console.log(`FAIL missing required tool: ${tool}`); bad++; }
  }
  for (const bug of selected()) {
    const facts = factsOf(bug.id);
    for (const g of groups) {
      const ws = wsOf(bug.id, g);
      const packet = JSON.parse(readFileSync(join(root, "prompts", `${bug.id}-${g}.packet.json`), "utf8"));
      const problems = [];
      if (!packet.hiddenFailsOnBuggy) problems.push("hidden tests pass on the buggy code");
      // The real fix must make the hidden tests pass. In groups M and C, source lines moved, so apply by file with fuzz.
      // Group A is untouched source: overwrite the touched files with the real fix's versions.
      let ap = { status: 1, stderr: "" };
      if (g === "A") {
        for (const f of facts.src) writeFileSync(join(ws, f), spawnSync("git", ["-C", resolve(values.actual), "show", `${bug.fix}:${f}`], { encoding: "buffer", maxBuffer: 1 << 28 }).stdout);
        ap = { status: 0 };
      }
      if (ap.status !== 0) {
        // Source moved (identifiers, imports): the real fix can't be replayed byte for byte. Fall back to the
        // pre-fix tests: the transformation must not break anything the project already tested.
        const pre = runTests(ws, facts.pkg, facts.tests.filter((t) => existsSync(join(ws, t))));
        if (g === "A") problems.push("real fix does not apply to the untouched workspace: " + ap.stderr.slice(0, 200));
        else if (!pre.ok) problems.push("pre-fix tests fail in the transformed workspace:\n" + pre.output.slice(-800));
        else console.log(`   (${bug.id} ${g}: real fix not replayable after transformation; pre-fix tests pass)`);
      } else {
        const g2 = gradeRun({ ws, facts, hiddenDir: join(root, "hidden", bug.id) });
        if (!g2.resolved) problems.push("hidden tests fail with the real fix applied:\n" + g2.testTail);
        spawnSync("git", ["checkout", "-q", "--", "."], { cwd: ws });
      }
      if (g === "C") {
        const c = spawnSync("node", [join(ws, "node_modules/@callsign/cli/dist/bin.js"), "check"], { cwd: ws, encoding: "utf8" });
        if (c.status !== 0) problems.push("callsign check fails: " + (c.stdout + c.stderr).slice(0, 300));
      }
      console.log(`${problems.length ? "FAIL" : "ok  "} ${bug.id} ${g}`);
      for (const p of problems) { console.log("   " + p); bad++; }
    }
  }
  process.exit(bad ? 1 : 0);
}

function shuffle(items, seed) {
  let a = seed >>> 0;
  const rand = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

async function run() {
  const out = resolve(values.out);
  mkdirSync(join(out, "transcripts"), { recursive: true });
  const plan = shuffle(selected().flatMap((b) => groups.map((g) => ({ bug: b, g }))), Number(values.seed)).slice(0, Number(values["max-runs"]));
  writeFileSync(join(out, "meta.json"), JSON.stringify({ model: values.model, effort: values.effort, seed: values.seed, timeoutMin: values["timeout-min"], sandbox: values.sandbox, startedAt: new Date().toISOString(), plan: plan.map((p) => `${p.bug.id}-${p.g}`) }, null, 2) + "\n");
  for (const [i, { bug, g }] of plan.entries()) {
    const id = `${bug.id}-${g}`;
    const ws = wsOf(bug.id, g);
    const facts = factsOf(bug.id);
    const prompt = readFileSync(join(root, "prompts", `${id}.txt`), "utf8");
    const t0 = Date.now();
    const outcome = await AGENTS["claude-code"]({ ws, prompt, options: { model: values.model, effort: values.effort, timeoutMs: Number(values["timeout-min"]) * 60_000, subscriptionOnly: values["subscription-only"], sandbox: values.sandbox, claudeBin: values["claude-bin"] } });
    const wallMs = Date.now() - t0;
    writeFileSync(join(out, "transcripts", `${id}.jsonl`), outcome.transcriptText ?? "");
    if (outcome.stderr) writeFileSync(join(out, "transcripts", `${id}.stderr.txt`), outcome.stderr);
    const metrics = transcriptMetrics(parseStreamJson(outcome.transcriptText ?? ""), { targetFile: facts.src[0], forbiddenPaths: ["facts", "hidden", "base", "prompts"].map((d) => join(root, d)) });
    const grade = gradeRun({ ws, facts, hiddenDir: join(root, "hidden", bug.id) });
    const cls = classifyOutcome(outcome, metrics);
    appendFileSync(join(out, "runs.jsonl"), JSON.stringify({ runId: id, bug: bug.id, category: bug.category, group: g, wallMs, ...cls, metrics, grade }) + "\n");
    console.log(`[${i + 1}/${plan.length}] ${id}: located ${grade.located}, resolved ${grade.resolved}, ${(wallMs / 1000).toFixed(0)}s, ${metrics.toolCalls} tool calls${cls.agentError ? ", agent error: " + cls.agentError : ""}`);
    if (cls.usageLimit) { console.error("Usage limit reached: stopping."); break; }
  }
}

switch (positionals[0]) {
  case "prepare": prepare(); break;
  case "packets": packets(); break;
  case "validate": validate(); break;
  case "run": await run(); break;
  case "grade": {
    const bug = BUGS.find((b) => b.id === values.bug);
    console.log(JSON.stringify(gradeRun({ ws: wsOf(bug.id, values.group), facts: factsOf(bug.id), hiddenDir: join(root, "hidden", bug.id) }), null, 2));
    break;
  }
  default: console.error("Usage: see header of cli.mjs"); process.exit(2);
}
