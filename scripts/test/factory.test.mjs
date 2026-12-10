// Regression tests for the issue-to-PR factory (.github/factory, .github/workflows/factory.yml).
// Each group is named after the review finding it guards.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ciReady, classifyCodex, consumeAttempt, MAX_ATTEMPTS, parseState, prBody, reconcileDecision, renderStatus, validatePatch } from "../../.github/factory/factory.mjs";

const workflow = readFileSync(new URL("../../.github/workflows/factory.yml", import.meta.url), "utf8");
const docs = readFileSync(new URL("../../docs/factory.md", import.meta.url), "utf8");

/** The text of one top-level job in factory.yml. */
function job(name) {
  const m = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|(?![\\s\\S]))`, "m").exec(workflow);
  assert.ok(m, `job ${name} exists`);
  return m[1];
}
const diff = (path, extra = "") => `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n${extra}`;

// 1. Privileged publishing is separate from agent-controlled execution.
test("only the publish and route jobs can see FACTORY_TOKEN", () => {
  for (const j of ["analyse", "plan", "implement", "finalize"]) assert.ok(!job(j).includes("FACTORY_TOKEN"), `${j} must not see FACTORY_TOKEN`);
  assert.ok(job("publish").includes("FACTORY_TOKEN"));
});
test("model jobs have read-only permissions and never mint a GitHub App token", () => {
  for (const j of ["analyse", "implement"]) {
    const t = job(j);
    assert.match(t, /permissions:\n      contents: read\n/);
    assert.ok(!/(issues|pull-requests|actions|checks|id-token): write/.test(t), `${j} has a write permission`);
    assert.match(t, /github_token: \$\{\{ github\.token \}\}/, `${j} must pass its read-only token to the action`);
  }
});
test("the model job never runs the factory helper; the publish job runs a pre-copied trusted one", () => {
  assert.ok(!job("implement").includes("factory.mjs"));
  assert.ok(!job("analyse").includes("factory.mjs"));
  const pub = job("publish");
  assert.match(pub, /cp -r \.github\/factory "\$RUNNER_TEMP\/trusted"/);
  assert.match(pub, /node "\$RUNNER_TEMP\/trusted\/factory\.mjs" finish/);
  assert.ok(pub.indexOf("trusted copy") < pub.indexOf("Check out the branch to extend"), "copy the helper before checking out agent-influenced content");
});
test("a patch that touches the orchestration code, hooks, workflows or dependency files is rejected", () => {
  for (const p of [".github/factory/factory.mjs", ".github/workflows/ci.yml", ".git/hooks/pre-push", "packages/cli/.git/config", ".claude/agents/x.md",
    "skills/callsign/SKILL.md", "AGENTS.md", "package.json", "packages/cli/package.json", "pnpm-lock.yaml", ".gitattributes", ".npmrc", "factory-work/task.md"]) {
    assert.equal(validatePatch(diff(p)).ok, false, `${p} should be rejected`);
  }
  assert.equal(validatePatch(diff("packages/cli/src/hints.ts")).ok, true);
});
test("symlinks, executables, renames, binaries, odd paths and traversal are rejected", () => {
  const bad = [
    `diff --git a/x b/x\nnew file mode 120000\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+/etc/passwd\n`,
    `diff --git a/x.sh b/x.sh\nnew file mode 100755\n--- /dev/null\n+++ b/x.sh\n@@ -0,0 +1 @@\n+echo\n`,
    `diff --git a/a.ts b/b.ts\nsimilarity index 90%\nrename from a.ts\nrename to b.ts\n`,
    `diff --git a/a.png b/a.png\nGIT binary patch\nliteral 1\n`,
    `diff --git "a/we ird.ts" "b/we ird.ts"\n`,
    diff("../outside.ts"), diff("/etc/x"), "", "   \n",
  ];
  for (const t of bad) assert.equal(validatePatch(t).ok, false, t.slice(0, 40));
});
test("an oversized patch is rejected", () => {
  assert.equal(validatePatch(diff("a.ts", `+${"x".repeat(1_100_000)}\n`)).ok, false);
});

// 1b. No agent-written code runs in a job that holds the Claude token.
test("the implementer has no shell and the job installs and runs nothing from the repository", () => {
  const t = job("implement");
  assert.match(t, /--allowedTools "Read,Edit,Write,Grep,Glob"\n/);
  assert.match(t, /--disallowedTools "Bash,/);
  assert.ok(!/Bash\(/.test(t), "no Bash(...) allow rule");
  assert.ok(!/pnpm|setup-node|npm |node /.test(t.replace(/#.*$/gm, "")), "no package manager or node step in the job");
  assert.ok(!/--dangerously-skip-permissions/.test(workflow));
});
test("only the analyse and implement jobs receive the Claude token, and nothing else runs repo code there", () => {
  const holders = ["route", "analyse", "plan", "implement", "publish", "finalize"].filter((j) => job(j).includes("CLAUDE_CODE_OAUTH_TOKEN"));
  assert.deepEqual(holders, ["analyse", "implement"]);
  assert.match(workflow, /Tests run later, on the pushed PR, in CI|Tests run later/);
});

// Live-run regression: the plan must be produced by a step that finishes before the result is read.
test("the analyst is a sequential step with its own structured output, not a background subagent", () => {
  const t = job("analyse");
  assert.match(t, /name: Classifier \(Haiku\)/);
  assert.match(t, /name: Analyst \(Sonnet\)/);
  assert.match(t, /plan: \$\{\{ steps\.analyst\.outputs\.structured_output \}\}/);
  assert.ok(!/Task|Agent"/.test(t.replace(/--disallowedTools "[^"]*"/g, "")), "no subagent tools allowed");
});

// 2. factory:ready needs every expected check green on the current head.
test("CI gate requires passing configured checks and ignores factory jobs", () => {
  const required = ["a", "b"];
  const run = (name, status, conclusion, id = 1) => ({ name, status, conclusion, id });
  assert.equal(ciReady({ runs: [run("a", "completed", "success"), run("b", "completed", "success")], required }).ready, true);
  assert.equal(ciReady({ runs: [run("a", "completed", "success")], required }).ready, false, "missing check");
  assert.equal(ciReady({ runs: [run("a", "completed", "success"), run("b", "in_progress", null)], required }).ready, false, "pending");
  assert.equal(ciReady({ runs: [run("a", "completed", "success"), run("b", "completed", "failure")], required }).ready, false, "red");
  assert.equal(ciReady({ runs: [run("a", "completed", "success"), run("b", "completed", "success"), run("route", "in_progress", null), run("publish", "completed", "failure")], required }).ready, true, "the factory cannot wait on itself");
  assert.equal(ciReady({ runs: [run("a", "completed", "success"), run("b", "completed", "skipped")], required }).ready, false, "a required check that was skipped");
  assert.equal(ciReady({ runs: [run("a", "completed", "failure", 1), run("a", "completed", "success", 2), run("b", "completed", "success")], required }).ready, true, "a rerun supersedes");
  assert.equal(ciReady({ runs: [], required: [] }).ready, false, "no configured checks fails closed");
});
test("required-checks.json is not empty", () => {
  const list = JSON.parse(readFileSync(new URL("../../.github/factory/required-checks.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(list) && list.length > 5);
});
test("the workflow reconciles on CI start, completion and edited comments, with a native queue and a scheduled fallback", () => {
  assert.match(workflow, /types: \[requested, completed\]/);
  assert.match(workflow, /workflows: \[CI, CodeQL, Dependency audit, Real-world compatibility\]/);
  assert.match(workflow, /issue_comment:\n    types: \[created, edited\]/);
  assert.match(workflow, /schedule:\n/);
  assert.match(workflow, /concurrency:\n  group: factory\n  queue: max/);
});

// 3. Codex results are bound to the current commit.
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const OTHER = "0123456789abcdef0123456789abcdef01234567";
const OK = "Codex Review: Didn't find any major issues. Hooray!";
test("Codex approval counts only when attributable to this commit", () => {
  const verdict = ({ reviews = [], notes = [] }) => classifyCodex({ sha: SHA, reviews, notes, inline: [] }).verdict;
  const receipt = (sha) => ({ body: `<!-- codex-review-receipt:v1 -->\n${OK}\n**Reviewed commit:** \`${sha}\`` });
  assert.equal(verdict({ reviews: [{ commit_id: SHA, body: OK }] }), "approved");
  assert.equal(verdict({ notes: [receipt(SHA.slice(0, 10))] }), "approved");
  assert.equal(verdict({ notes: [{ body: OK }] }), "pending");
  assert.equal(verdict({ notes: [receipt(OTHER.slice(0, 10))] }), "pending");
  assert.equal(verdict({ reviews: [{ commit_id: OTHER, body: OK }] }), "pending");
  assert.equal(verdict({ reviews: [{ commit_id: SHA, body: OK, state: "DISMISSED" }] }), "needs-human");
  assert.equal(verdict({ reviews: [{ commit_id: SHA, body: "Some thoughts" }] }), "needs-human");
  assert.equal(verdict({}), "pending");
});
test("Codex's status summary and receipt comments are read as the real bot writes them", () => {
  const summary = (code_review) => ({ body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review })} -->` });
  const receipt = { body: "<!-- codex-review-receipt:v1 -->\nCodex Review: Didn't find any major issues. You're on a roll.\n\n**Reviewed commit:** `abcdef1234`" };
  const running = summary({ commit_sha: null, has_any_findings: null, status: "in_progress" });
  assert.equal(classifyCodex({ sha: SHA, reviews: [], notes: [running], inline: [] }).verdict, "pending", "a status-only summary is not a verdict");
  assert.equal(classifyCodex({ sha: SHA, reviews: [], notes: [running, receipt], inline: [] }).verdict, "approved");
  assert.equal(classifyCodex({ sha: SHA, reviews: [], notes: [summary({ commit_sha: SHA, has_any_findings: false, status: "completed" })], inline: [] }).verdict, "approved");
  assert.equal(classifyCodex({ sha: SHA, reviews: [], notes: [summary({ commit_sha: OTHER, has_any_findings: false, status: "completed" })], inline: [] }).verdict, "pending", "approval of another commit does not count");
});
test("Codex findings count only when filed on this commit", () => {
  const f = classifyCodex({ sha: SHA, reviews: [{ commit_id: SHA, body: "Issues" }], notes: [], inline: [{ commit_id: SHA, path: "a.ts", line: 3, body: "bug" }] });
  assert.equal(f.verdict, "findings");
  assert.match(f.text, /a\.ts:3: bug/);
  assert.equal(classifyCodex({ sha: SHA, reviews: [], notes: [], inline: [{ commit_id: OTHER, original_commit_id: OTHER, path: "a.ts", body: "old" }] }).verdict, "pending");
});

test("reconciliation uses current evidence when events arrive in either order or both are dropped", () => {
  const now = Date.parse("2026-12-10T20:42:00Z");
  const requestedAt = "2026-12-10T20:40:00Z";
  const state = { stage: "awaiting-review", sha: SHA };
  const approved = { verdict: "approved" };
  const pending = { verdict: "pending" };
  const decide = (review, ci, patch = {}) => reconcileDecision({ state, sha: SHA, review, ci, requestedAt, now, ...patch });
  assert.equal(decide(approved, { ready: false }), "approved");
  assert.equal(decide(pending, { ready: true }), "awaiting-review");
  assert.equal(decide(approved, { ready: true }), "ready");
  assert.equal(decide(approved, { ready: true }, { state: { stage: "needs-human-review", sha: SHA }, resume: true }), "ready");
  assert.equal(decide(pending, { ready: false }, { now: now + 3_600_000 }), "review-timeout");
  assert.equal(decide(approved, { failed: [{ name: "test" }] }), "revise-ci");
  assert.equal(decide(approved, { failed: [{ name: "test" }] }, { state: { stage: "revising", remediation_sha: SHA } }), "interrupted");
  for (const stage of ["cancelled", "blocked"]) {
    assert.equal(decide(approved, { ready: true }, { state: { stage } }), "stop");
  }
});

// 4. The fix budget is spent before the remediation starts.
test("an attempt is consumed up front and the budget is capped", () => {
  let s = { attempts: 0 };
  for (let i = 1; i <= MAX_ATTEMPTS; i++) { const r = consumeAttempt(s); assert.equal(r.allowed, true); assert.equal(r.state.attempts, i); s = r.state; }
  assert.equal(consumeAttempt(s).allowed, false);
  assert.equal(consumeAttempt(undefined).state.attempts, 1);
});
test("the route job spends the attempt; publish and finalize never reset or refund it", () => {
  const src = readFileSync(new URL("../../.github/factory/factory.mjs", import.meta.url), "utf8");
  assert.ok(src.indexOf("attempts: attempt.state.attempts") < src.indexOf("go(decision, issue"), "attempt recorded before handing off");
  assert.ok(!/attempts: 0/.test(src.split("function finish")[1]), "finish must not reset attempts");
});

// 5. Branch protection is verified before pushing, and pushes go only to factory/ branches.
test("publish refuses to push unless main is protected, and pushes one explicit factory ref", () => {
  const src = readFileSync(new URL("../../.github/factory/factory.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(!mainIsProtected\(\)\) return stop/);
  assert.match(src, /HEAD:refs\/heads\/\$\{branch\}/);
  assert.match(src, /const branch = branchOf\(issue\)/);
});

// 6. The docs separate what is confirmed from the target, and say how to stop paid overages.
test("docs state the zero-extra-cost claim honestly and cover overage settings", () => {
  assert.match(docs, /## Cost: what is confirmed and what is not/);
  assert.match(docs, /extra usage/i);
  assert.match(docs, /Codex credits|credits/i);
  assert.ok(!/costs nothing/i.test(docs), "no unqualified 'costs nothing'");
  assert.match(docs, /Do not allow bypassing/i);
  assert.match(docs, /OAuth token/i);
});

// 7. The factory's output is one clean, deterministic status comment.
const base = { issue: 78, requested_by: "evan", branch: "factory/issue-78", run_url: "https://github.com/o/r/actions/runs/1", attempts: 0,
  classification: { type: "docs", priority: "low", complexity: "trivial", scope: ["docs"], title: "link factory docs", summary: "Add a link." },
  plan: { steps: ["Add link"], acceptance_criteria: ["Link works"] }, fast: true };
const visible = (md) => {
  // Drops the hidden state line and every collapsed section, keeping what a reader sees at a glance.
  const out = [];
  let open = false;
  for (const line of md.split("\n")) {
    if (line.startsWith("<details>")) open = true;
    else if (line.startsWith("</details>")) open = false;
    else if (!open && !line.startsWith("<!--")) out.push(line);
  }
  return out.join("\n");
};

test("the status comment round-trips its state and hides details in collapsed sections", () => {
  const md = renderStatus({ ...base, stage: "implementing" });
  assert.deepEqual(parseState(md).plan, base.plan);
  assert.match(md, /<details>\n<summary>Plan<\/summary>/);
  assert.match(md, /<summary>Classification<\/summary>/);
  assert.match(md, /<summary>Run details<\/summary>/);
  assert.match(md, /\[Latest run\]\(https:\/\/github.com\/o\/r\/actions\/runs\/1\)/);
  assert.match(md, /→ \*\*Implement\*\*/);
  assert.match(md, /✓ \*\*Classify\*\*/);
});
test("visible text uses plain words, not internal stage ids, and few symbols", () => {
  for (const stage of ["classifying", "implementing", "revising", "awaiting-review", "approved", "ready-for-human", "needs-input", "needs-human-review", "blocked"]) {
    const v = visible(renderStatus({ ...base, stage, pr: 80, pr_url: "https://x/pull/80", blocked: { kind: "error", message: "boom", step: "Implement" } }));
    assert.ok(!/awaiting-review|ready-for-human|needs-human-review|needs-input|classifying/.test(v), `no state ids visible at ${stage}`);
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(v), "no emoji");
  }
});
test("a real question and an internal error read differently, and only one asks something of the person", () => {
  const ask = visible(renderStatus({ ...base, stage: "needs-input", blocked: { kind: "input", message: "Which file?" } }));
  const err = visible(renderStatus({ ...base, stage: "blocked", issue: 78, blocked: { kind: "error", message: "planning returned nothing", step: "Plan" } }));
  assert.match(ask, /I need more information/);
  assert.match(err, /This is not a problem with your issue/);
  assert.match(err, /✕ \*\*Plan\*\*/);
  assert.match(err, /Run workflow/);
});
test("one status comment, no extra labels, pings only for decisions", () => {
  const src = readFileSync(new URL("../../.github/factory/factory.mjs", import.meta.url), "utf8");
  assert.ok(!/factory:blocked|factory:needs-info/.test(src), "only factory and factory:ready labels remain");
  assert.ok(!/callsign-factory:(plan|triage)/.test(src), "classification and plan live in the single status comment");
  assert.match(src, /function notify\(/);
  assert.equal((src.match(/say\(prNumber/g) ?? []).length, 1, "the only PR comment is the review request");
});
test("trivial tasks skip the separate analyst step", () => {
  assert.match(workflow, /complexity != 'trivial' \|\| fromJSON\(steps\.classify\.outputs\.structured_output \|\| '\{\}'\)\.brief\.acceptance_criteria\[0\] == null/);
  assert.match(workflow, /"brief":\{"type":"object"/);
});
test("the pull request body is short and links back to the status comment", () => {
  const b = prBody({ issue: 78, summary: "Adds a link.", criteria: ["Link works"], statusUrl: "https://x/issues/78#issuecomment-1" });
  assert.match(b, /^Closes #78/);
  assert.match(b, /\[factory status on #78\]\(https:\/\/x\/issues\/78#issuecomment-1\)/);
  assert.ok(b.split("\n").length < 15);
});
