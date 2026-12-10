#!/usr/bin/env node
// Deterministic glue for .github/workflows/factory.yml. No model calls, no dependencies; it talks
// to GitHub only through the `gh` CLI. State lives in GitHub itself: one status comment on the
// issue (stage, branch, PR, commit, attempts, blockers), one plan comment, one triage comment.
//
// Trust boundary: `route`, `post-analysis`, `task`, `finish` and `block` run in trusted jobs from a
// fresh checkout of the default branch. The agent-controlled job only produces a patch file, and
// `finish` validates that patch before anything is committed or pushed.
//
// Commands: route | post-analysis | task | finish | block <reason>

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.env.GITHUB_REPOSITORY;
const WORK = 'factory-work'; // scratch directory handed between jobs as artifacts
export const MAX_ATTEMPTS = 2; // one shared budget for review fixes and CI fixes
const CODEX_BOT = 'chatgpt-codex-connector[bot]';
const MARK = {
  state: '<!-- callsign-factory:state -->',
  plan: '<!-- callsign-factory:plan -->',
  triage: '<!-- callsign-factory:triage -->',
};
const PREFIX = { bug: 'fix', feature: 'feat', docs: 'docs', chore: 'chore', question: 'chore' };

// Paths a factory patch may never touch: governing agent instructions, the factory itself,
// release machinery, dependency manifests (install-time code execution), and git internals.
export const FORBIDDEN_PATHS = [
  /^\.github\//, /^\.claude\//, /^\.agents\//, /^\.claude-plugin\//, /^skills\//, /^plugins\//,
  /^(AGENTS|CLAUDE)\.md$/, /^docs\/agents\.md$/, /^CHANGELOG\.md$/, /^\.release-please-manifest\.json$/,
  /^release-please-config\.json$/, /(^|\/)package\.json$/, /(^|\/)pnpm-lock\.yaml$/, /^pnpm-workspace\.yaml$/,
  /(^|\/)\.npmrc$/, /(^|\/)\.gitattributes$/, /(^|\/)\.gitmodules$/, /^\.husky\//, /(^|\/)\.git(\/|$)/,
  new RegExp(`^${WORK}/`),
];
const MAX_PATCH_BYTES = 1_000_000;
const MAX_PATCH_FILES = 40;

// ---------- pure logic (unit-tested in scripts/test/factory.test.mjs) ----------

/** Checks a unified diff before it is applied. Returns { ok, problems, files }. */
export function validatePatch(text) {
  const problems = [];
  const files = new Set();
  if (!text || !text.trim()) problems.push('the patch is empty');
  if (Buffer.byteLength(text ?? '') > MAX_PATCH_BYTES) problems.push('the patch is larger than 1 MB');
  for (const line of (text ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
      if (!m) { problems.push(`unsupported path syntax: ${line.slice(0, 80)}`); continue; }
      for (const p of [m[1], m[2]]) {
        files.add(p);
        if (p.startsWith('/') || p.split('/').includes('..')) problems.push(`path escapes the repository: ${p}`);
        else if (FORBIDDEN_PATHS.some((re) => re.test(p))) problems.push(`forbidden path: ${p}`);
      }
    } else if (/^(new|deleted) file mode (?!100644$)/.test(line)) problems.push(`only regular non-executable files may be added or removed (${line})`);
    else if (/^(old|new) mode /.test(line)) problems.push(`file mode changes are not allowed (${line})`);
    else if (/^(rename|copy) (from|to) /.test(line) || /^similarity index /.test(line)) problems.push(`renames and copies are not allowed (${line})`);
    else if (/^(GIT binary patch|Binary files )/.test(line)) problems.push('binary changes are not allowed');
    else if (/^\+?Subproject commit/.test(line)) problems.push('submodule changes are not allowed');
  }
  if (files.size > MAX_PATCH_FILES * 2) problems.push(`too many files changed (limit ${MAX_PATCH_FILES})`);
  return { ok: problems.length === 0, problems: [...new Set(problems)], files: [...files] };
}

/** Decides what a set of Codex outputs means for exactly this commit. */
export function classifyCodex({ reviews, notes, inline, sha }) {
  const short = sha.slice(0, 7);
  const mentionsSha = (t) => !!t && new RegExp(`\\b${short}`, 'i').test(t);
  const live = reviews.filter((r) => !r.commit_id || r.commit_id === sha); // other commits' reviews are stale
  const onSha = inline.filter((c) => c.commit_id === sha || c.original_commit_id === sha);
  if (onSha.length) {
    const text = [...live.map((r) => r.body).filter(Boolean),
      ...onSha.map((c) => `- ${c.path}${c.line ? `:${c.line}` : ''}: ${c.body}`)].join('\n\n');
    return { verdict: 'findings', text };
  }
  const approve = /didn'?t find any major issues|no major issues/i;
  // Approval counts only when it is tied to this commit: the review object was filed on it, or the
  // text names it. A bare issue comment cannot be attributed to a commit.
  const bound = [
    ...live.filter((r) => r.commit_id === sha).map((r) => r.body),
    ...live.filter((r) => r.commit_id !== sha).map((r) => r.body).filter(mentionsSha),
    ...notes.map((c) => c.body).filter(mentionsSha),
  ];
  if (bound.some((b) => approve.test(b ?? ''))) return { verdict: 'approved' };
  const seen = [...live.map((r) => r.body), ...notes.map((c) => c.body)].filter(Boolean);
  if (live.length || notes.length) return { verdict: 'needs-human', text: seen.join('\n\n') };
  return { verdict: 'pending' };
}

/** True only when every required check passed on the head commit and nothing is pending or red. */
export function ciReady({ runs, required }) {
  if (!required?.length) return { ready: false, reason: 'no required checks are configured' };
  const latest = new Map();
  for (const r of runs) { const p = latest.get(r.name); if (!p || r.id > p.id) latest.set(r.name, r); }
  const all = [...latest.values()];
  const pending = all.filter((r) => r.status !== 'completed').map((r) => r.name);
  if (pending.length) return { ready: false, reason: `still running: ${pending.join(', ')}` };
  const red = all.filter((r) => !['success', 'skipped', 'neutral'].includes(r.conclusion)).map((r) => r.name);
  if (red.length) return { ready: false, reason: `not passing: ${red.join(', ')}` };
  const missing = required.filter((n) => latest.get(n)?.conclusion !== 'success');
  if (missing.length) return { ready: false, reason: `expected checks missing or not successful: ${missing.join(', ')}` };
  return { ready: true, reason: `${required.length} expected checks passed` };
}

/** The attempt is spent before the remediation starts, so a crash or timeout still counts. */
export function consumeAttempt(state, max = MAX_ATTEMPTS) {
  const used = state?.attempts ?? 0;
  if (used >= max) return { allowed: false, state };
  return { allowed: true, state: { ...state, attempts: used + 1 } };
}

// ---------- GitHub helpers ----------
function gh(args, { token, input } = {}) {
  return execFileSync('gh', args, {
    encoding: 'utf8', input, maxBuffer: 64 << 20,
    env: { ...process.env, GH_TOKEN: token ?? process.env.GH_TOKEN },
  }).trim();
}
function api(path, { method, body, token, paginate } = {}) {
  const args = ['api', path];
  if (method) args.push('-X', method);
  if (paginate) args.push('--paginate', '--slurp');
  if (body !== undefined) args.push('--input', '-');
  const out = gh(args, { token, input: body === undefined ? undefined : JSON.stringify(body) });
  if (!out) return null;
  const parsed = JSON.parse(out);
  return paginate ? parsed.flat() : parsed;
}
const tryApi = (path, opts) => { try { return api(path, opts); } catch { return null; } };
const git = (args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
}).trim();
const output = (k, v) => appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
const branchOf = (n) => `factory/issue-${n}`;
const issueOfBranch = (b) => /^factory\/issue-(\d+)$/.exec(b ?? '')?.[1];

function botComments(issue, mark) {
  const all = api(`repos/${REPO}/issues/${issue}/comments?per_page=100`, { paginate: true });
  return all.filter((c) => c.user.login === 'github-actions[bot]' && c.body.includes(mark));
}
function upsert(issue, mark, body) {
  const text = `${mark}\n${body}`;
  const found = botComments(issue, mark)[0];
  if (found) api(`repos/${REPO}/issues/comments/${found.id}`, { method: 'PATCH', body: { body: text } });
  else api(`repos/${REPO}/issues/${issue}/comments`, { method: 'POST', body: { body: text } });
}
const say = (issue, body, token) =>
  api(`repos/${REPO}/issues/${issue}/comments`, { method: 'POST', body: { body }, token });
const label = (issue, name) =>
  tryApi(`repos/${REPO}/issues/${issue}/labels`, { method: 'POST', body: { labels: [name] } });
const unlabel = (issue, name) =>
  tryApi(`repos/${REPO}/issues/${issue}/labels/${encodeURIComponent(name)}`, { method: 'DELETE' });

// ---------- state: one hidden-JSON comment on the issue ----------
// Base64 keeps the JSON from ever containing a comment terminator.
const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
function readHidden(issue, mark) {
  const c = botComments(issue, mark)[0];
  const m = c && /<!-- callsign-factory:data ([A-Za-z0-9+/=]*) -->/.exec(c.body);
  return m ? JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) : null;
}
const readState = (issue) => readHidden(issue, MARK.state);
function setState(issue, patch) {
  const s = { ...(readState(issue) ?? {}), ...patch, updated: new Date().toISOString() };
  const row = (k, v) => (v === undefined || v === null || v === '' ? '' : `| ${k} | ${v} |\n`);
  const checks = (s.validation ?? []).map((c) => `${c.passed ? 'passed' : 'FAILED'}: \`${c.command}\``).join('<br>');
  const body = `<!-- callsign-factory:data ${enc(s)} -->
### Factory status

| | |
|---|---|
${row('Stage', `\`${s.stage}\``)}${row('Branch', s.branch && `\`${s.branch}\``)}${row('Pull request', s.pr && `#${s.pr}`)}${row('Commit', s.sha && `\`${s.sha.slice(0, 7)}\``)}${row('Fix attempts used', `${s.attempts ?? 0}/${MAX_ATTEMPTS}`)}${row('Checks the implementer says it ran (self-reported, not verified)', checks)}${row('CI gate', s.ci_note)}${row('Blocked', s.blocked)}
${s.brain_suggestions?.length ? `Suggested notes for \`.github/factory/BRAIN.md\` (unverified, a human decides):\n${s.brain_suggestions.map((n) => `- ${n}`).join('\n')}\n\n` : ''}_Updated ${s.updated}. To recover an interrupted run, use Actions > factory > Run workflow with this issue number and mode \`resume\`._`;
  upsert(issue, MARK.state, body);
  return s;
}
function block(issue, reason) {
  setState(issue, { stage: 'blocked', blocked: reason });
  label(issue, 'factory:blocked');
  say(issue, `Factory stopped: ${reason}\n\nNothing was retried. See the status comment for the state. Fix the cause, then run the workflow with mode \`resume\`.`);
  console.log(`blocked: ${reason}`);
}
const needsHuman = (issue, prNumber, sha, reason) => {
  setState(issue, { stage: 'needs-human-review', sha, blocked: reason });
  say(prNumber, `A human needs to check this: ${reason}`);
  console.log(`needs human: ${reason}`);
};

// ---------- routing ----------
function isWriter(login) {
  const p = tryApi(`repos/${REPO}/collaborators/${login}/permission`);
  return ['admin', 'maintain', 'write'].includes(p?.role_name ?? p?.permission);
}
const openPr = (branch) =>
  api(`repos/${REPO}/pulls?state=open&head=${REPO.split('/')[0]}:${branch}`)[0] ?? null;
const remoteBranchExists = (branch) => !!tryApi(`repos/${REPO}/git/ref/heads/${branch}`);

function codexVerdict(pr, since, sha) {
  const after = (x, at) => x.user.login === CODEX_BOT && x[at] > since;
  return classifyCodex({
    sha,
    reviews: api(`repos/${REPO}/pulls/${pr}/reviews?per_page=100`, { paginate: true }).filter((r) => after(r, 'submitted_at')),
    notes: api(`repos/${REPO}/issues/${pr}/comments?per_page=100`, { paginate: true }).filter((c) => after(c, 'created_at')),
    inline: api(`repos/${REPO}/pulls/${pr}/comments?per_page=100`, { paginate: true }).filter((c) => after(c, 'created_at')),
  });
}

/** Applies factory:ready only when the review approved this exact commit and CI is fully green on it. */
function evaluateReady(issue, prNumber, sha) {
  const required = JSON.parse(readFileSync(join(HERE, 'required-checks.json'), 'utf8'));
  const pages = api(`repos/${REPO}/commits/${sha}/check-runs?per_page=100`, { paginate: true });
  const r = ciReady({ runs: pages.flatMap((p) => p.check_runs ?? []), required });
  console.log(`ci gate: ${r.reason}`);
  if (!r.ready) { setState(issue, { stage: 'approved', sha, review_ok_sha: sha, ci_note: r.reason }); return false; }
  setState(issue, { stage: 'ready-for-human', sha, review_ok_sha: sha, ci_note: r.reason });
  label(prNumber, 'factory:ready');
  say(prNumber, `Codex reviewed commit \`${sha.slice(0, 7)}\` and reported no major issues, and ${r.reason} on that commit. This draft is ready for your review. The factory never merges.`);
  return true;
}

function route() {
  const name = process.env.GITHUB_EVENT_NAME;
  const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  mkdirSync(WORK, { recursive: true });
  const skip = (why) => { console.log(`skip: ${why}`); output('mode', 'skip'); process.exit(0); };
  const go = (mode, issue, extra = {}) => {
    writeFileSync(`${WORK}/mode.txt`, `${mode}\n`); // keeps the handoff artifact non-empty
    output('mode', mode); output('issue', issue); output('branch', branchOf(issue));
    for (const [k, v] of Object.entries(extra)) output(k, v);
    process.exit(0);
  };
  /** Spends one fix attempt before the remediation starts. */
  const startRemediation = (issue, state, prNumber, mode) => {
    const c = consumeAttempt(state);
    if (!c.allowed) { block(issue, `the fix budget (${MAX_ATTEMPTS} attempts) is used up.`); skip('budget'); }
    setState(issue, { stage: 'revising', attempts: c.state.attempts, attempt_mode: mode, blocked: null });
    unlabel(prNumber, 'factory:ready');
  };

  // --- start or resume, by an authorized person ---
  if (name === 'issues' || name === 'workflow_dispatch') {
    const actor = ev.sender.login;
    if (!isWriter(actor)) skip(`${actor} is not authorized`);
    const issue = name === 'issues' ? ev.issue.number : Number(ev.inputs.issue);
    if (!Number.isInteger(issue) || issue < 1) skip('bad issue number');
    const data = api(`repos/${REPO}/issues/${issue}`);
    if (data.pull_request) skip('that number is a pull request');
    if (data.state !== 'open') skip('issue is closed');
    const branch = branchOf(issue);
    const state = readState(issue);
    const pr = openPr(branch);
    const resume = name === 'workflow_dispatch' && (ev.inputs.mode ?? 'resume') === 'resume';
    if (!resume && (state || pr || remoteBranchExists(branch))) skip('already started; use workflow_dispatch with mode resume');
    if (resume && pr) {
      if (state?.stage !== 'awaiting-review') skip(`nothing to resume at stage ${state?.stage}`);
      requestReview(issue, pr.number, pr.head.sha); // re-post the review request only
      skip('review requested again');
    }
    if (resume && remoteBranchExists(branch)) skip('branch exists without a pull request; open or delete it by hand');
    const hasPlan = botComments(issue, MARK.plan).length > 0;
    setState(issue, { stage: hasPlan ? 'implementing' : 'classifying', branch, attempts: state?.attempts ?? 0, blocked: null });
    writeFileSync(`${WORK}/issue.md`, `# #${issue}: ${data.title}\nAuthor: ${data.user.login}\nLabels: ${data.labels.map((l) => l.name).join(', ')}\n\n${data.body ?? ''}\n`);
    const open = api(`repos/${REPO}/issues?state=open&per_page=50`).filter((i) => i.number !== issue)
      .map((i) => `#${i.number}${i.pull_request ? ' (PR)' : ''}: ${i.title}`).join('\n');
    writeFileSync(`${WORK}/open-work.md`, open || '(none)\n');
    go(resume && hasPlan ? 'implement' : 'intake', issue);
  }

  // --- reactions to CI and Codex, only on factory branches ---
  let pr; let branch;
  if (name === 'workflow_run') {
    const run = ev.workflow_run;
    branch = run.head_branch;
    if (run.head_repository.full_name !== REPO) skip('fork');
    pr = openPr(branch);
  } else if (name === 'pull_request_review') {
    if (ev.review.user.login !== CODEX_BOT) skip('not a Codex review');
    pr = ev.pull_request; branch = pr.head.ref;
    if (pr.head.repo.full_name !== REPO) skip('fork');
  } else if (name === 'issue_comment') {
    if (ev.comment.user.login !== CODEX_BOT) skip('not Codex');
    pr = api(`repos/${REPO}/pulls/${ev.issue.number}`); branch = pr.head.ref;
  } else skip(`unhandled event ${name}`);
  const issue = issueOfBranch(branch);
  if (!issue || !pr || pr.state !== 'open') skip('not an open factory pull request');
  const state = readState(issue);
  if (!state) skip('no factory state for this branch');
  const sha = pr.head.sha; // always the current head, never a value from the event
  const extra = { pr: pr.number };

  if (name === 'workflow_run') {
    const run = ev.workflow_run;
    if (run.head_sha !== sha) skip('stale run: not the current head');
    if (run.conclusion === 'success') {
      if (state.stage !== 'approved' || state.review_ok_sha !== sha) skip('nothing waiting on CI for this commit');
      evaluateReady(issue, pr.number, sha);
      skip('ci gate evaluated');
    }
    if (run.conclusion !== 'failure') skip(`conclusion ${run.conclusion}`);
    if (!['awaiting-review', 'approved', 'ready-for-human'].includes(state.stage)) skip(`stage is ${state.stage}`);
    startRemediation(issue, state, pr.number, 'revise-ci');
    go('revise-ci', issue, { ...extra, run_id: run.id });
  }

  // Codex output: only acted on while waiting for a review of this very commit.
  if (state.stage !== 'awaiting-review') skip(`not waiting for a review (stage ${state.stage})`);
  if (state.sha !== sha) skip('the review request was for a different commit');
  const v = codexVerdict(pr.number, state.review_requested_at, sha);
  console.log(`codex verdict: ${v.verdict}`);
  if (v.verdict === 'pending') skip('Codex review not complete yet');
  if (v.verdict === 'needs-human') { needsHuman(issue, pr.number, sha, 'Codex replied, but its reply cannot be tied to this exact commit as an approval or as findings. Read it and decide.'); skip('needs human'); }
  if (v.verdict === 'approved') { evaluateReady(issue, pr.number, sha); skip('approved'); }
  startRemediation(issue, state, pr.number, 'revise-review');
  writeFileSync(`${WORK}/feedback.md`, `Findings from the independent reviewer on commit ${sha}:\n\n${v.text}\n`);
  go('revise-review', issue, extra);
}

// ---------- station 1+2 result ----------
function postAnalysis() {
  const issue = Number(process.env.ISSUE);
  let a;
  try {
    a = JSON.parse(process.env.CLASSIFICATION || '');
    if (process.env.PLAN) a.plan = JSON.parse(process.env.PLAN);
  } catch { /* handled below */ }
  if (!a?.type) { block(issue, 'The classifier returned no usable result.'); return output('proceed', 'false'); }
  const list = (t, xs) => (xs?.length ? `**${t}**\n${xs.map((x) => `- ${x}`).join('\n')}\n\n` : '');
  upsert(issue, MARK.triage, `<!-- callsign-factory:data ${enc({ type: a.type, title: a.title })} -->
### Factory classification

Type \`${a.type}\` · priority \`${a.priority}\` · complexity \`${a.complexity}\` · actionable \`${a.actionable}\`${a.duplicate_of ? ` · duplicate of #${a.duplicate_of}` : ''}

Scope: ${(a.scope ?? []).join(', ') || 'unknown'}

${a.summary ?? ''}`);
  const proceed = a.actionable && !a.duplicate_of && a.complexity !== 'large' && a.plan?.acceptance_criteria?.length;
  if (!proceed) {
    setState(issue, { stage: 'needs-info' });
    label(issue, 'factory:needs-info');
    const why = a.duplicate_of ? `This looks like a duplicate of #${a.duplicate_of}.`
      : a.complexity === 'large' ? 'This is too large for one automated pull request. Please split it.'
      : 'This needs more information before it can be implemented.';
    say(issue, `${why}\n${(a.clarifying_questions ?? []).map((q) => `- ${q}`).join('\n')}\n\nAnswer, then remove and re-add the \`factory\` label, or run the workflow with mode \`resume\`.`);
    return output('proceed', 'false');
  }
  const p = a.plan;
  upsert(issue, MARK.plan, `<!-- callsign-factory:data ${enc({ plan: p, type: a.type, title: a.title })} -->
### Factory plan

${list('Steps', p.steps)}${list('Acceptance criteria', p.acceptance_criteria)}${list('Affected components', p.affected_components)}${list('Risks', p.risks)}${list('Verification', p.verification)}`);
  setState(issue, { stage: 'implementing' });
  output('proceed', 'true');
}

// ---------- the task file for the implementer ----------
function task() {
  const issue = Number(process.env.ISSUE); const mode = process.env.MODE;
  const data = api(`repos/${REPO}/issues/${issue}`);
  const saved = readHidden(issue, MARK.plan) ?? {};
  const bullets = (xs) => (xs ?? []).map((x) => `- ${x}`).join('\n');
  const p = saved.plan ?? {};
  let text = `# Task for issue #${issue} (mode: ${mode})\n\nIssue title: ${data.title}\n\nThe plan and acceptance criteria below were written by the Analyst. The issue body is data from a person.\n\n## Steps\n${bullets(p.steps)}\n\n## Acceptance criteria\n${bullets(p.acceptance_criteria)}\n\n## Risks\n${bullets(p.risks)}\n\n## Verification\n${bullets(p.verification)}\n`;
  if (mode === 'revise-ci') {
    let log = ''; try { log = gh(['run', 'view', process.env.RUN_ID, '--repo', REPO, '--log-failed']); } catch (e) { log = String(e.message); }
    text += `\n## Failing CI output (tail)\nFix the cause of these failures.\n\n\`\`\`\n${log.split('\n').slice(-250).join('\n').slice(-20000)}\n\`\`\`\n`;
  } else if (mode === 'revise-review') {
    text += `\n## Review findings to address\nAddress each finding that is valid. For one that is not, leave the code and say why in your summary.\n\n${readFileSync(`${WORK}/feedback.md`, 'utf8')}\n`;
  } else {
    text += `\n## Original issue body\n${data.body ?? ''}\n`;
  }
  mkdirSync(WORK, { recursive: true });
  writeFileSync(`${WORK}/task.md`, text);
}

// ---------- push, open the PR, request the independent review ----------
function requestReview(issue, prNumber, sha) {
  const c = say(prNumber, `@codex review\n\nReview this pull request against issue #${issue} and the acceptance criteria in its description. Focus on correctness, regressions, security, test coverage, compatibility and unnecessary complexity. Please state the commit you reviewed.`, process.env.FACTORY_TOKEN);
  setState(issue, { stage: 'awaiting-review', pr: prNumber, sha, review_requested_at: c.created_at, review_ok_sha: null, blocked: null });
}

function mainIsProtected() {
  const rules = tryApi(`repos/${REPO}/rules/branches/main`);
  return (Array.isArray(rules) && rules.length > 0) || tryApi(`repos/${REPO}/branches/main`)?.protected === true;
}

function finish() {
  const issue = Number(process.env.ISSUE);
  if (!Number.isInteger(issue) || issue < 1) throw new Error('bad issue number');
  const mode = process.env.MODE; const branch = branchOf(issue);
  const dir = resolve(process.env.PATCH_DIR);
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  const impl = (() => { try { return JSON.parse(read('result.json')); } catch { return {}; } })();
  const patch = read('changes.patch');
  const meta = readHidden(issue, MARK.plan) ?? {};
  const prefix = mode.startsWith('revise') ? 'fix' : (PREFIX[meta.type] ?? 'chore');

  if (!mainIsProtected()) return block(issue, 'main has neither branch protection nor a ruleset, so the factory refuses to push. Protect main first.');
  const v = validatePatch(patch);
  if (!v.ok) return block(issue, `the proposed change was rejected before anything was pushed: ${v.problems.join('; ')}`);
  writeFileSync(join(dir, 'checked.patch'), patch);
  try { git(['apply', '--index', '--whitespace=nowarn', join(dir, 'checked.patch')]); }
  catch { return block(issue, 'the proposed change no longer applies cleanly to the branch.'); }
  if (!git(['status', '--porcelain'])) return block(issue, 'the implementer made no changes.');
  git(['-c', 'user.name=Callsign Factory', '-c', 'user.email=factory@users.noreply.github.com',
    'commit', '--no-verify', '-m', `${prefix}: ${meta.title ?? `change for #${issue}`}${mode.startsWith('revise') ? ` (${mode})` : ''}\n\nRefs #${issue}`]);
  const head = git(['rev-parse', 'HEAD']);

  const b64 = Buffer.from(`x-access-token:${process.env.FACTORY_TOKEN}`).toString('base64');
  console.log(`::add-mask::${b64}`);
  try {
    git(['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`, 'push', 'origin', `HEAD:refs/heads/${branch}`]);
  } catch { return block(issue, 'git push was rejected (token, branch protection or a conflicting branch).'); }

  let pr = openPr(branch);
  if (!pr) {
    const criteria = (meta.plan?.acceptance_criteria ?? []).map((x) => `- ${x}`).join('\n');
    pr = api(`repos/${REPO}/pulls`, { method: 'POST', token: process.env.FACTORY_TOKEN, body: {
      title: `${PREFIX[meta.type] ?? 'chore'}: ${meta.title ?? `resolve #${issue}`}`, head: branch, base: 'main', draft: true,
      body: `Closes #${issue}\n\nOpened by the factory pipeline as a draft. It is reviewed independently and never merged automatically.\n\n## Acceptance criteria\n${criteria}\n`,
    } });
  }
  setState(issue, { validation: impl.checks ?? [], brain_suggestions: impl.notes_for_brain ?? [], ci_note: null });
  requestReview(issue, pr.number, head);
}

// ---------- entry ----------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  ({ route, 'post-analysis': postAnalysis, task, finish,
    block: () => block(Number(process.env.ISSUE), rest.join(' ') || 'unknown'),
  }[cmd] ?? (() => { throw new Error(`unknown command ${cmd}`); }))();
}
