// Unit tests for the benchmark harness. They use no model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gradeLocation, normalizeFile } from "../lib/grade.mjs";
import { classifyOutcome } from "../lib/outcome.mjs";
import { buildPrompt } from "../lib/prompt.mjs";
import { median, summarize, wilson } from "../lib/report.mjs";
import { parseStreamJson, transcriptMetrics } from "../lib/transcript.mjs";
import { locationFor, registeredLocations, transformSource, uniqueConventionalCode } from "../lib/workspace.mjs";
import { TASKS } from "../tasks/tasks.mjs";

const SAMPLE = `import { identify } from "@resolve-errors/runtime";

export function f(x: number) {
  if (x < 0) {
    throw identify(new RangeError("Negative input"), "SHOP-0A1B2C3D");
  }
  throw identify(new Error("Order not found"), "SHOP-11111111");
}
`;

test("group A strips identifiers and the runtime import without changing anything else", () => {
  const out = transformSource(SAMPLE, "A");
  assert.ok(!out.includes("identify"));
  assert.ok(!out.includes("SHOP-"));
  assert.ok(out.includes('throw new RangeError("Negative input");'));
  assert.ok(out.includes('throw new Error("Order not found");'));
});

test("group B uses shared category codes", () => {
  const out = transformSource(SAMPLE.replace("Negative input", "Invalid quantity"), "B");
  assert.ok(out.includes('import { coded } from "./errors.ts";'));
  assert.ok(out.includes('throw coded(new RangeError("Invalid quantity"), "VALIDATION_FAILED");'));
  assert.ok(out.includes('throw coded(new Error("Order not found"), "NOT_FOUND");'));
});

test("group B2 uses unique hand-written codes", () => {
  assert.equal(uniqueConventionalCode("Order does not meet coupon minimum"), "ORDER_DOES_NOT_MEET_COUPON_MINIMUM");
  const codes = registeredLocations().map((l) => uniqueConventionalCode(l.message));
  assert.equal(new Set(codes).size, codes.length);
});

test("group C source is unchanged", () => {
  assert.equal(transformSource(SAMPLE, "C"), SAMPLE);
});

test("there are at least 20 tasks, each targeting a distinct registered location", () => {
  assert.ok(TASKS.length >= 20);
  const keys = TASKS.map((t) => `${t.target.file}|${t.target.message}`);
  assert.equal(new Set(keys).size, keys.length);
  for (const t of TASKS) assert.ok(locationFor(t.target).code.startsWith("SHOP-"));
  assert.ok(registeredLocations().length >= 20);
});

test("task notes never name files, functions or error messages", () => {
  const locations = registeredLocations();
  for (const t of TASKS) {
    assert.ok(!/src\/|\.ts\b/.test(t.note), `${t.id} names a file`);
    for (const l of locations) {
      assert.ok(!t.note.toLowerCase().includes(l.message.toLowerCase()), `${t.id} contains "${l.message}"`);
      // camelCase identifiers only: "checkout" is also an ordinary word.
      if (/[A-Z]/.test(l.symbol)) assert.ok(!t.note.includes(l.symbol), `${t.id} names ${l.symbol}`);
    }
  }
});

test("prompts differ between groups only in the response body", () => {
  const task = TASKS[0];
  const base = { status: 500, headers: { "content-type": "application/problem+json" }, body: { title: "Internal Server Error", status: 500 } };
  const a = buildPrompt({ task, response: base });
  const c = buildPrompt({ task, response: { ...base, body: { ...base.body, code: "SHOP-12345678" } } });
  const strip = (s) => s.replace(/\{\n[\s\S]*?\n\}/, "{}");
  assert.equal(strip(a), strip(c));
  assert.ok(!a.toLowerCase().includes("resolve"));
});

test("location grading", () => {
  const info = { location: { file: "src/db.ts", symbol: "getUser" }, throwLine: 100 };
  assert.deepEqual(gradeLocation("/w", { file: "./src/db.ts", line: 102, function: "getUser" }, info), {
    reportedFile: "src/db.ts",
    reportedLine: 102,
    fileCorrect: true,
    lineCorrect: true,
    functionCorrect: true,
  });
  assert.equal(gradeLocation("/w", { file: "src/db.ts", line: 110, function: "getUser" }, info).lineCorrect, false);
  assert.equal(gradeLocation("/w", { file: "src/auth.ts", line: 100, function: "getUser" }, info).functionCorrect, false);
  assert.equal(normalizeFile("/w", "/w/src/db.ts:100"), "src/db.ts");
});

// Synthetic transcript in the stream-json shape, for parser tests only.
const STREAM = [
  { type: "system", subtype: "init", model: "test-model", tools: ["Bash", "Read"], skills: ["resolve"] },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npx resolve inspect SHOP-12345678 --json" } }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Grep", input: { pattern: "x" } }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "Read", input: { file_path: "/tmp/ws/src/db.ts" } }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "Read", input: { file_path: "/tmp/ws/src/db.ts" } }] } },
  { type: "result", subtype: "success", is_error: false, num_turns: 4, duration_ms: 1000, total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 } },
].map((e) => JSON.stringify(e)).join("\n");

test("transcript metrics", () => {
  const m = transcriptMetrics(parseStreamJson(STREAM + "\nnot json\n"), { targetFile: "src/db.ts", forbiddenPaths: ["/repo"] });
  assert.equal(m.toolCalls, 3);
  assert.equal(m.toolCallsBeforeTargetOpened, 2);
  assert.equal(m.resolveCliCalls, 1);
  assert.equal(m.resolveSkillAvailable, true);
  assert.deepEqual(m.tokens, { input: 10, output: 20, cacheCreation: 30, cacheRead: 40, total: 100 });
  assert.equal(m.isError, false);
  assert.deepEqual(m.contamination, []);
});

test("a missing result event counts as an agent error", () => {
  assert.equal(transcriptMetrics([], { targetFile: "src/db.ts" }).isError, true);
});

test("statistics", () => {
  const [lo, hi] = wilson(8, 10);
  assert.ok(lo > 0.49 && lo < 0.5 && hi > 0.94 && hi < 0.95);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  const runs = [
    { task: "T1", group: "A", wallMs: 2000, grade: { lineCorrect: false, functionCorrect: true, fileCorrect: true, fixed: true } },
    { task: "T1", group: "C", wallMs: 1000, grade: { lineCorrect: true, functionCorrect: true, fileCorrect: true, fixed: true } },
  ];
  const s = summarize(runs);
  assert.equal(s.groups.C.lineCorrect.rate, 1);
  assert.equal(s.paired["C-A"].lineCorrect.meanDiff, 1);
  assert.equal(s.paired["C-A"].wallMs.meanDiff, -1);
});

test("infrastructure failures and usage limits are told apart from debugging failures", () => {
  const ok = { resultSubtype: "success", isError: false };
  assert.deepEqual(classifyOutcome({ exitCode: 0 }, ok), { agentError: undefined, infrastructureFailure: false, usageLimit: false });
  assert.equal(classifyOutcome({ exitCode: 143, timedOut: true }, ok).infrastructureFailure, false);
  const limit = classifyOutcome({ exitCode: 1 }, { resultSubtype: "success", isError: true, resultText: "Claude usage limit reached. Your limit will reset at 5pm" });
  assert.equal(limit.infrastructureFailure, true);
  assert.equal(limit.usageLimit, true);
  const auth = classifyOutcome({ exitCode: 1 }, { resultSubtype: "success", isError: true, resultText: "Authentication error" });
  assert.equal(auth.infrastructureFailure, true);
  assert.equal(classifyOutcome({ exitCode: 1, stderr: "crash" }, { resultSubtype: undefined }).infrastructureFailure, true);
});

test("summaries exclude infrastructure failures", () => {
  const s = summarize([
    { runId: "x", task: "T1", group: "C", wallMs: 1, infrastructureFailure: true, agentError: "Authentication error", grade: {} },
    { runId: "y", task: "T1", group: "C", wallMs: 1, grade: { lineCorrect: true, functionCorrect: true, fileCorrect: true, fixed: false } },
  ]);
  assert.equal(s.groups.C.n, 1);
  assert.equal(s.infrastructureFailures.length, 1);
});
