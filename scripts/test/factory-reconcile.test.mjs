import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseState, renderStatus } from "../../.github/factory/factory.mjs";

const root = new URL("../../", import.meta.url);
const cli = fileURLToPath(new URL(".github/factory/factory.mjs", root));
const required = JSON.parse(readFileSync(new URL(".github/factory/required-checks.json", root)));
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const OTHER = "0123456789abcdef0123456789abcdef01234567";
const REPO = "owner/repo";
const BOT = { login: "github-actions[bot]", type: "Bot" };
const CODEX = { login: "chatgpt-codex-connector[bot]", type: "Bot" };
const WRITER = { login: "maintainer", type: "User" };
const NOW = new Date().toISOString();

function mockGitHub(fs, childProcess, syncBuiltinESMExports) {
  const original = childProcess.execFileSync;
  const path = process.env.FACTORY_FIXTURE;
  childProcess.execFileSync = (program, args, options) => {
    if (program === "git" && args.includes("rev-parse")) return "main-sha";
    if (program === "git" && args.includes("show") && args.at(-1) === "main-sha:src/path.js") return "\nexport const root = false;\n";
    if (program !== "gh") return original(program, args, options);
    const db = JSON.parse(fs.readFileSync(path));
    const [, endpoint] = args;
    const url = new URL(endpoint, "https://api.github.com");
    const parts = url.pathname.split("/").slice(4);
    const [resource, id, sub, tail] = parts;
    const method = args[args.indexOf("-X") + 1];
    const body = options.input && JSON.parse(options.input);
    const freshComment = () => ({
      id: ++db.lastId, body: body.body, user: options.env.GH_TOKEN === "fixture-pat" ? db.writer : db.bot, created_at: db.now,
    });
    let result;
    if (resource === "issues" && id === "comments" && method === "PATCH") {
      result = Object.values(db.comments).flat().find((c) => c.id === Number(sub));
      Object.assign(result, body);
    } else if (resource === "issues" && sub === "comments") {
      result = db.comments[id];
      if (method === "POST") { const c = freshComment(); result.push(c); result = c; }
    } else if (resource === "issues" && sub === "events") {
      result = db.events[id] ?? [];
    } else if (resource === "issues" && sub === "labels") {
      const issue = db.issues[id];
      if (method === "POST") issue.labels.push(...body.labels.map((name) => ({ name })));
      if (method === "DELETE") issue.labels = issue.labels.filter((l) => l.name !== decodeURIComponent(tail));
      result = issue.labels;
    } else if (resource === "issues") {
      result = id ? db.issues[id] : Object.values(db.issues).filter((i) =>
        !url.searchParams.has("labels") || i.labels.some((l) => l.name === url.searchParams.get("labels")));
    } else if (resource === "pulls" && ["reviews", "comments"].includes(sub)) {
      result = db[sub]?.[id] ?? [];
    } else if (resource === "pulls") {
      result = id ? db.prs[id] : Object.values(db.prs).filter((p) => p.state === "open" &&
        (!url.searchParams.has("head") || url.searchParams.get("head").endsWith(`:${p.head.ref}`)));
      if (method === "PATCH") Object.assign(result, body);
    } else if (resource === "commits" && sub === "check-runs") {
      result = { check_runs: db.checks[id] ?? [] };
    } else if (resource === "collaborators" && sub === "permission") {
      result = { permission: id === db.writer.login ? "admin" : "read" };
    } else if (resource === "actions" && id === "runs") {
      result = db.runs[sub];
    } else if (resource === "git" && id === "ref") {
      throw new Error("branch not found");
    }
    assertFixture(result !== undefined, endpoint);
    fs.writeFileSync(path, JSON.stringify(db));
    if (args.includes("--slurp")) return JSON.stringify([result]);
    if (args.includes("--paginate") && Array.isArray(result)) return result.map((x) => JSON.stringify(x)).join("\n");
    return JSON.stringify(result);
  };
  syncBuiltinESMExports();
  function assertFixture(ok, endpoint) {
    if (!ok) throw new Error(`Missing fixture for ${endpoint}`);
  }
}

const preload = `import fs from "node:fs";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
(${mockGitHub.toString()})(fs, cp, syncBuiltinESMExports);`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "callsign-factory-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const json = join(cwd, "github.json");
  const hook = join(cwd, "preload.mjs");
  const output = join(cwd, "output");
  const eventFile = join(cwd, "event");
  writeFileSync(hook, preload);
  let db = { issues: {}, prs: {}, events: {}, comments: {}, checks: {}, runs: {}, lastId: 1000, writer: WRITER, bot: BOT, now: NOW };
  const state = (issue) => parseState(db.comments[issue].find((c) => c.user.login === BOT.login && c.body.includes("callsign-factory:state"))?.body);
  const set = (issue, patch) => {
    db.comments[issue] = db.comments[issue].filter((c) => !c.body.includes("callsign-factory:state"));
    db.comments[issue].push({ id: 10 + issue, user: BOT, body: renderStatus({ issue, branch: `factory/issue-${issue}`, ...patch }) });
  };
  const issue = (number) => {
    db.issues[number] = { number, title: "Verification fixture", state: "open", user: WRITER, labels: [{ name: "factory" }] };
    db.comments[number] = [];
    db.events[number] = [{ event: "labeled", label: { name: "factory" }, actor: WRITER }];
  };
  const pr = (number, forIssue, sha = SHA) => {
    db.prs[number] = { number, state: "open", draft: true, body: "Fixture description", html_url: `https://github.com/${REPO}/pull/${number}`,
      base: { ref: "main" }, head: { sha, ref: `factory/issue-${forIssue}`, repo: { full_name: REPO } } };
    db.issues[number] = { number, labels: [], pull_request: {} };
    db.comments[number] = [];
  };
  const summary = (number, sha, status) => {
    const body = '<!-- codex-pull-request-review-summary -->\n' +
      `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: sha, status, has_any_findings: status === "completed" ? false : null } })} -->`;
    const existing = db.comments[number].find((c) => c.user.login === CODEX.login);
    if (existing) Object.assign(existing, { body, updated_at: NOW });
    else db.comments[number].push({ id: ++db.lastId, user: CODEX, body, created_at: NOW });
  };
  const ci = (sha, status = "success") => {
    db.checks[sha] = required.map((name, id) => ({ name, id, head_sha: sha, status: "completed",
      conclusion: id === 0 ? status : "success", app: { slug: "github-actions" },
      details_url: `https://github.com/${REPO}/actions/runs/44/job/32` }));
    db.checks[sha].push({ name: "route", id: 100, head_sha: sha, status: "in_progress", app: { slug: "github-actions" } });
  };
  const run = (eventName, event = {}, command = "route", extra = {}) => {
    writeFileSync(json, JSON.stringify(db));
    writeFileSync(eventFile, JSON.stringify(event));
    writeFileSync(output, "");
    execFileSync(process.execPath, ["--import", hook, cli, command], {
      cwd, encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: REPO, GH_TOKEN: "fixture-actions",
        FACTORY_TOKEN: "fixture-pat", FACTORY_FIXTURE: json, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventFile,
        GITHUB_OUTPUT: output, GITHUB_RUN_ID: "55", ...extra },
    });
    db = JSON.parse(readFileSync(json));
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map((x) => x.split("=")));
  };
  return { get db() { return db; }, state, set, issue, pr, summary, ci, run };
}

const codexEvent = (prNumber) => ({ issue: { number: prNumber, pull_request: {} }, sender: CODEX, comment: { user: CODEX }, action: "edited" });
const ciEvent = (issue, sha) => ({ workflow_run: { head_branch: `factory/issue-${issue}`, head_sha: sha, head_repository: { full_name: REPO } } });

test("three successive reconciliations reach ready using persisted review evidence and no duplicate request", (t) => {
  const f = fixture(t);
  for (const [issue, pr, sha, order] of [[1, 11, SHA, "ci-first"], [2, 12, OTHER, "review-first"], [3, 13, "d".repeat(40), "dropped"]]) {
    f.issue(issue);
    assert.equal(f.run("issues", { issue: { number: issue }, sender: WRITER }).mode, "intake");
    f.pr(pr, issue, sha);
    f.set(issue, { stage: order === "dropped" ? "needs-human-review" : "awaiting-review", pr, sha, attempts: 0, review_requested_at: NOW });
    f.summary(pr, sha, "in_progress");
    if (order === "ci-first") {
      f.ci(sha);
      f.run("workflow_run", ciEvent(issue, sha));
      assert.equal(f.state(issue).stage, "awaiting-review");
    }
    f.summary(pr, sha, "completed");
    if (order !== "dropped") f.run("issue_comment", codexEvent(pr));
    if (order === "review-first") assert.equal(f.state(issue).stage, "approved");
    f.ci(sha);
    f.run(order === "dropped" ? "schedule" : "workflow_run", ciEvent(issue, sha));
    assert.equal(f.state(issue).stage, "ready-for-human");
    assert.equal(f.state(issue).review_ok_sha, sha);
    assert.match(f.db.prs[pr].body, new RegExp(sha.slice(0, 10)));
    f.run("issue_comment", codexEvent(pr));
    assert.equal(f.db.issues[pr].labels.filter((l) => l.name === "factory:ready").length, 1);
    assert.equal(f.db.comments[issue].filter((c) => c.body.includes("is ready for you")).length, 1);
    assert.equal(f.db.comments[pr].filter((c) => c.body.startsWith("@codex review")).length, 0);
  }
});

test("stale and duplicate events cannot reuse a verdict or spend two attempts on the same head", (t) => {
  const f = fixture(t);
  f.issue(1);
  f.pr(11, 1, OTHER);
  f.set(1, { stage: "ready-for-human", pr: 11, sha: SHA, review_ok_sha: SHA, attempts: 0 });
  f.db.issues[11].labels.push({ name: "factory:ready" });
  f.summary(11, SHA, "completed");
  f.ci(SHA);
  f.run("workflow_run", ciEvent(1, SHA));
  f.run("workflow_run", ciEvent(1, SHA));
  assert.deepEqual(f.db.issues[11].labels, []);
  assert.equal(f.state(1).sha, OTHER);
  assert.equal(f.state(1).review_ok_sha, null);
  assert.equal(f.db.comments[11].filter((c) => c.body.startsWith("@codex review")).length, 1);

  f.summary(11, OTHER, "completed");
  f.ci(OTHER, "failure");
  f.db.runs[44] = { name: "CI", head_sha: OTHER, head_repository: { full_name: REPO }, status: "completed", conclusion: "failure" };
  assert.equal(f.run("workflow_run", ciEvent(1, SHA)).mode, "revise-ci");
  assert.equal(f.run("workflow_run", ciEvent(1, OTHER)).mode, "skip");
  assert.equal(f.state(1).attempts, 1);
});

test("authorized cancellation and quota failure hold readiness until explicit resume", (t) => {
  const f = fixture(t);
  f.issue(1);
  f.pr(11, 1);
  f.set(1, { stage: "revising", pr: 11, sha: SHA, attempts: 1, remediation_sha: SHA });
  f.run("workflow_run", {}, "finalize", { ISSUE: "1", CANCELLED: "false" });
  assert.equal(f.state(1).stage, "blocked");
  f.summary(11, SHA, "completed");
  f.ci(SHA);
  f.run("schedule");
  assert.equal(f.state(1).stage, "blocked");
  assert.deepEqual(f.db.issues[11].labels, []);
  assert.equal(f.state(1).attempts, 1);

  f.run("workflow_dispatch", { inputs: { issue: "1" }, sender: WRITER });
  assert.equal(f.state(1).stage, "ready-for-human");
  f.db.comments[11].push({ id: 6000, user: { login: "outsider", type: "User" }, body: "factory cancel" });
  f.run("issue_comment", codexEvent(11));
  assert.equal(f.state(1).stage, "ready-for-human");
  f.db.comments[11].push({ id: 6001, user: WRITER, body: "factory cancel" });
  f.run("schedule");
  assert.equal(f.state(1).stage, "cancelled");
  assert.deepEqual(f.db.issues[11].labels, []);
  assert.doesNotMatch(f.db.prs[11].body, /factory:verification/);
});

test("a nontrivial report needs current evidence before the implementer can run", (t) => {
  const f = fixture(t);
  f.issue(1);
  f.run("issues", { issue: { number: 1 }, sender: WRITER });
  const env = {
    ISSUE: "1", BASE_SHA: "main-sha",
    CLASSIFICATION: JSON.stringify({ actionable: true, type: "bug", complexity: "small", title: "preserve the root path" }),
  };
  const plan = { steps: ["Keep the root path"], acceptance_criteria: ["A root path produces true"], verification: ["Run the root regression test"] };
  const analyze = (evidence) => f.run("issues", {}, "post-analysis", { ...env, PLAN: JSON.stringify({ ...plan, evidence }) });
  assert.equal(analyze([]).proceed, "false");
  assert.equal(f.state(1).stage, "needs-input");
  assert.equal(f.run("issues", { issue: { number: 1 }, sender: WRITER }).mode, "skip");

  f.db.comments[1].push({ id: 6000, user: WRITER, body: "The root path produces false.", created_at: NOW });
  assert.equal(f.run("issue_comment", { issue: { number: 1 }, sender: WRITER }).mode, "intake");
  assert.equal(analyze([{ path: "src/path.js", line: 2, observation: "The current root path is always false." }]).proceed, "true");
  assert.equal(f.state(1).stage, "implementing");
  assert.equal(f.run("issues", {}, "task", { ISSUE: "1", MODE: "intake" }).proceed, "true");
});

test("a pending Codex review holds the next issue and a missing merge event is recovered", (t) => {
  const f = fixture(t);
  f.issue(1);
  f.pr(11, 1);
  f.set(1, { stage: "awaiting-review", pr: 11, sha: SHA, review_requested_at: NOW });
  f.summary(11, SHA, "in_progress");
  f.issue(2);
  assert.equal(f.run("issues", { issue: { number: 2 }, sender: WRITER }).mode, "skip");
  assert.equal(f.state(2).stage, "queued");

  f.summary(11, SHA, "completed");
  f.ci(SHA);
  assert.equal(f.run("schedule").issue, "2");
  assert.equal(f.state(1).stage, "ready-for-human");
  assert.equal(f.state(2).stage, "classifying");

  Object.assign(f.db.prs[11], { state: "closed", merged_at: NOW });
  f.db.issues[1].state = "closed";
  f.db.runs[55] = { status: "in_progress" };
  f.run("schedule");
  assert.equal(f.state(1).stage, "completed");
  assert.deepEqual(f.db.issues[11].labels, []);
});
