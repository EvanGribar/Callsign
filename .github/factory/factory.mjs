#!/usr/bin/env node
// Deterministic glue for .github/workflows/factory.yml. No model calls, no dependencies; it talks
// to GitHub only through the `gh` CLI. State lives in GitHub itself: one status comment on the
// issue, edited in place (stage, classification, plan, branch, PR, commit, attempts, blockers). Presentation
// is rendered deterministically from that state; no model writes any comment.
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
const STATE_MARK = '<!-- callsign-factory:state -->';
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
  // Codex also keeps a status-only summary comment up to date. It is not a verdict by itself: it counts
  // only through its machine-readable state, and only for this exact commit once the review completed.
  const SUMMARY = 'codex-pull-request-review-summary';
  const stateOf = (b) => { try { return JSON.parse(/<!-- codex-review-state:v1 (\{.*?\}) -->/s.exec(b ?? '')?.[1])?.code_review; } catch { return null; } };
  const isSummary = (c) => (c.body ?? '').includes(SUMMARY);
  const done = notes.filter(isSummary).map((c) => stateOf(c.body)).filter((s) => s?.status === 'completed' && s.commit_sha === sha);
  if (done.some((s) => s.has_any_findings === false)) return { verdict: 'approved' };
  notes = notes.filter((c) => !isSummary(c));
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


// ---------- the status comment (pure rendering; the hidden state block is the source of truth) ----------

const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64'); // base64: can never contain "-->"
/** Reads the machine state back out of a status comment body. */
export function parseState(body) {
  const m = /<!-- callsign-factory:data ([A-Za-z0-9+/=]*) -->/.exec(body ?? '');
  return m ? JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) : null;
}

const TYPE_WORDS = { bug: 'Bug fix', feature: 'New feature', docs: 'Docs change', chore: 'Maintenance', question: 'Question' };
const list = (xs) => (xs?.length ? xs.map((x) => `- ${x}`).join('\n') : '');
const lines = (xs) => xs.filter(Boolean).join('\n');

/** What the person should see: the four stations, what is happening, and what (if anything) they must do. */
export function viewOf(s) {
  const c = s.classification;
  const stage = s.stage;
  const blocked = stage === 'blocked';
  const failedAt = s.blocked?.step;
  const pr = s.pr ? `[pull request #${s.pr}](${s.pr_url ?? `#${s.pr}`})` : 'the pull request';
  const step = (name, state, note) => ({ name, state, note });
  const classifyNote = c ? `${TYPE_WORDS[c.type] ?? 'Task'}, ${c.complexity}` : '';
  const steps = [
    step('Classify', c ? 'done' : stage === 'classifying' ? 'now' : 'todo', classifyNote || 'Reading the issue'),
    step('Plan', s.plan ? 'done' : 'todo', s.plan ? (s.fast ? 'Skipped for a trivial task' : `${s.plan.steps?.length ?? 0} steps, ${s.plan.acceptance_criteria?.length ?? 0} acceptance criteria`) : 'Working out the steps and acceptance criteria'),
    step('Implement', ['implementing', 'revising'].includes(stage) ? 'now' : s.pr ? 'done' : 'todo', s.pr ? 'Change written and pushed' : 'Writing the change and its tests'),
    step('Review', ['awaiting-review', 'approved'].includes(stage) ? 'now' : stage === 'ready-for-human' ? 'done' : 'todo', 'Independent review by Codex, then CI on the exact commit'),
  ];
  const mark = (name, state) => (blocked && failedAt === name ? 'fail' : state);
  for (const st of steps) st.state = mark(st.name, st.state);
  if (stage === 'needs-input') { steps[0].state = 'ask'; steps[0].note = 'I need an answer first'; }
  if (stage === 'needs-human-review') { steps[3].state = 'ask'; steps[3].note = 'Needs a person'; }

  const V = { steps, needsYou: false };
  const a = s.attempts ?? 0;
  switch (stage) {
    case 'classifying': return { ...V, headline: 'Reading your issue and planning the change.', next: 'Nothing needed from you.' };
    case 'implementing': return { ...V, headline: 'Writing the change.', next: 'Nothing needed from you.' };
    case 'revising': return { ...V, headline: `Fixing what the review or CI found (fix ${a} of ${MAX_ATTEMPTS}).`, next: 'Nothing needed from you.' };
    case 'awaiting-review': return { ...V, headline: `${pr} is open. Waiting for the independent review.`, next: 'Nothing needed from you.' };
    case 'approved': return { ...V, headline: 'Codex approved this version. Waiting for CI to finish.', next: 'Nothing needed from you.' };
    case 'ready-for-human': return { ...V, needsYou: true, headline: `Ready for you. ${pr} passed review and CI.`, next: `Read ${pr}, mark it ready for review, and merge it if you are happy with it. Nothing is merged automatically.` };
    case 'needs-input': return { ...V, needsYou: true, headline: 'I need more information before I can start.', next: `${s.blocked?.message ?? ''}\n\nReply on this issue, then remove and re-add the \`factory\` label.` };
    case 'needs-human-review': return { ...V, needsYou: true, headline: 'A person needs to look at this.', next: `${s.blocked?.message ?? `Read the Codex review on ${pr} and decide.`}` };
    case 'blocked': return { ...V, needsYou: true, headline: 'The factory hit an error. This is not a problem with your issue.', next: `${s.blocked?.message ?? ''}\n\nTo try again: Actions, then **factory**, then **Run workflow**, enter issue number ${s.issue} and keep mode \`resume\`.` };
    default: return { ...V, headline: 'Working.', next: 'Nothing needed from you.' };
  }
}

/** The whole status comment. Deterministic: no model is involved in presentation. */
export function renderStatus(s) {
  const v = viewOf(s);
  const sym = { done: '✓', now: '→', todo: '·', fail: '✕', ask: '!' };
  const rows = v.steps.map((x) => `- ${sym[x.state]} **${x.name}** · ${x.note}`).join('\n');
  const c = s.classification;
  const p = s.plan;
  const links = lines([s.run_url && `[Latest run](${s.run_url})`, s.pr && `[Pull request #${s.pr}](${s.pr_url ?? `#${s.pr}`})`]).split('\n').filter(Boolean).join(' · ');
  const details = (title, body) => (body.trim() ? `<details>\n<summary>${title}</summary>\n\n${body.trim()}\n\n</details>` : '');
  const classification = c ? details('Classification', lines([
    `${TYPE_WORDS[c.type] ?? c.type} · ${c.priority} priority · ${c.complexity}${c.duplicate_of ? ` · duplicate of #${c.duplicate_of}` : ''}`,
    c.scope?.length ? `Scope: ${c.scope.join(', ')}` : '', c.summary ?? '',
  ])) : '';
  const plan = p ? details('Plan', lines([
    p.steps?.length ? `**Steps**\n${list(p.steps)}` : '', p.acceptance_criteria?.length ? `**Acceptance criteria**\n${list(p.acceptance_criteria)}` : '',
    p.affected_components?.length ? `**Affected**\n${list(p.affected_components)}` : '', p.risks?.length ? `**Risks**\n${list(p.risks)}` : '',
    p.verification?.length ? `**Verification**\n${list(p.verification)}` : '',
  ].map((x) => (x ? `${x}\n` : '')))) : '';
  const run = details('Run details', lines([
    `Stage: \`${s.stage}\``, s.branch && `Branch: \`${s.branch}\``, s.sha && `Commit: \`${s.sha.slice(0, 7)}\``,
    `Fix attempts used: ${s.attempts ?? 0} of ${MAX_ATTEMPTS}`, s.ci_note && `CI gate: ${s.ci_note}`,
    s.validation?.length ? `Checks the implementer reported (self-reported, not verified): ${s.validation.map((x) => `${x.passed ? 'passed' : 'FAILED'} ${x.command}`).join('; ')}` : '',
    s.brain_suggestions?.length ? `Suggested notes for \`.github/factory/BRAIN.md\` (unverified, you decide):\n${list(s.brain_suggestions)}` : '',
    s.updated && `Updated ${s.updated}`,
  ]));
  return `${STATE_MARK}
<!-- callsign-factory:data ${enc(s)} -->
**Factory** · ${v.headline}

${rows}

${v.needsYou ? '**What you need to do**' : '**Next**'}: ${v.next}
${links ? `\n${links}\n` : ''}
${[classification, plan, run].filter(Boolean).join('\n\n')}
`;
}

// ---------- GitHub helpers ----------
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

// ---------- state: one status comment on the issue, edited in place ----------
function statusComment(issue) {
  const all = api(`repos/${REPO}/issues/${issue}/comments?per_page=100`, { paginate: true });
  return all.find((c) => c.user.login === 'github-actions[bot]' && c.body.includes(STATE_MARK)) ?? null;
}
const readState = (issue) => parseState(statusComment(issue)?.body);
const say = (issue, body, token) =>
  api(`repos/${REPO}/issues/${issue}/comments`, { method: 'POST', body: { body }, token });
const label = (issue, name) =>
  tryApi(`repos/${REPO}/issues/${issue}/labels`, { method: 'POST', body: { labels: [name] } });
const unlabel = (issue, name) =>
  tryApi(`repos/${REPO}/issues/${issue}/labels/${encodeURIComponent(name)}`, { method: 'DELETE' });

function setState(issue, patch) {
  const prev = readState(issue) ?? {};
  const s = { ...prev, ...patch, issue, updated: new Date().toISOString() };
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
  if (process.env.GITHUB_RUN_ID) s.run_url = `${server}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  if (s.pr) s.pr_url = `${server}/${REPO}/pull/${s.pr}`;
  const text = renderStatus(s);
  const found = statusComment(issue);
  if (found) api(`repos/${REPO}/issues/comments/${found.id}`, { method: 'PATCH', body: { body: text } });
  else api(`repos/${REPO}/issues/${issue}/comments`, { method: 'POST', body: { body: text } });
  return s;
}
/** A short new comment is the only thing that notifies a person, so it is used only when one is needed. */
function notify(issue, text) {
  const who = readState(issue)?.requested_by;
  say(issue, `${who ? `@${who} ` : ''}${text}`);
}
const STEP_OF = { classifying: 'Classify', implementing: 'Implement', revising: 'Implement', 'awaiting-review': 'Review', approved: 'Review' };
/** An internal failure. Worded so nobody reads it as a problem with their issue. */
function block(issue, message, step) {
  const s = readState(issue);
  setState(issue, { stage: 'blocked', blocked: { kind: 'error', message, step: step ?? STEP_OF[s?.stage] } });
  notify(issue, 'The factory hit an internal error and stopped. Your issue is fine. The status comment above says what happened and how to retry.');
  console.log(`blocked: ${message}`);
}
/** A genuine question for the person: the issue itself needs work. */
function needsInput(issue, message) {
  setState(issue, { stage: 'needs-input', blocked: { kind: 'input', message } });
  notify(issue, 'I need an answer before I can start. The questions are in the status comment above.');
  console.log(`needs input: ${message}`);
}
const needsHuman = (issue, sha, message) => {
  setState(issue, { stage: 'needs-human-review', sha, blocked: { kind: 'input', message } });
  notify(issue, 'A person needs to look at this. The status comment above says why.');
  console.log(`needs human: ${message}`);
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
  notify(issue, `Pull request #${prNumber} is ready for you. Codex approved this exact commit and CI passed on it. Nothing was merged.`);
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
    if (!c.allowed) {
      needsHuman(issue, state.sha, `Two automated fix attempts were not enough. Read the pull request and decide how to continue.`);
      skip('budget');
    }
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
    const answerable = state?.stage === 'needs-input'; // the person answered and re-applied the label
    if (!resume && (pr || remoteBranchExists(branch) || (state && !answerable))) skip('already started; use workflow_dispatch with mode resume');
    if (resume && pr) {
      if (!['awaiting-review', 'needs-human-review'].includes(state?.stage)) skip(`nothing to resume at stage ${state?.stage}`);
      requestReview(issue, pr.number, pr.head.sha); // re-post the review request only
      skip('review requested again');
    }
    if (resume && remoteBranchExists(branch)) skip('branch exists without a pull request; open or delete it by hand');
    const keepPlan = resume && !!state?.plan;
    setState(issue, {
      stage: keepPlan ? 'implementing' : 'classifying', branch, attempts: state?.attempts ?? 0, blocked: null, requested_by: actor,
      ...(keepPlan ? {} : { classification: null, plan: null, fast: false }),
    });
    writeFileSync(`${WORK}/issue.md`, `# #${issue}: ${data.title}\nAuthor: ${data.user.login}\nLabels: ${data.labels.map((l) => l.name).join(', ')}\n\n${data.body ?? ''}\n`);
    const open = api(`repos/${REPO}/issues?state=open&per_page=50`).filter((i) => i.number !== issue)
      .map((i) => `#${i.number}${i.pull_request ? ' (PR)' : ''}: ${i.title}`).join('\n');
    writeFileSync(`${WORK}/open-work.md`, open || '(none)\n');
    go(keepPlan ? 'implement' : 'intake', issue);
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
  if (v.verdict === 'needs-human') { needsHuman(issue, sha, 'Codex replied, but its reply cannot be tied to this exact commit as an approval or as findings. Read it and decide.'); skip('needs human'); }
  if (v.verdict === 'approved') { evaluateReady(issue, pr.number, sha); skip('approved'); }
  startRemediation(issue, state, pr.number, 'revise-review');
  writeFileSync(`${WORK}/feedback.md`, `Findings from the independent reviewer on commit ${sha}:\n\n${v.text}\n`);
  go('revise-review', issue, extra);
}

// ---------- station 1+2 result ----------
function postAnalysis() {
  const issue = Number(process.env.ISSUE);
  let a; let plan = null;
  try {
    a = JSON.parse(process.env.CLASSIFICATION || '');
    if (process.env.PLAN) plan = JSON.parse(process.env.PLAN);
  } catch { /* handled below */ }
  if (!a?.type) { block(issue, 'The classifier returned no usable result.', 'Classify'); return output('proceed', 'false'); }
  const { brief, ...classification } = a;
  const trivialBrief = a.complexity === 'trivial' && brief?.acceptance_criteria?.length ? brief : null;
  const fast = !plan && !!trivialBrief; // the lightweight path: no separate planning step for trivial work
  plan ??= trivialBrief;
  setState(issue, { classification });
  if (!a.actionable || a.duplicate_of || a.complexity === 'large') {
    const why = a.duplicate_of ? `This looks like a duplicate of #${a.duplicate_of}.`
      : a.complexity === 'large' ? 'This is too large for one automated pull request. Please split it into smaller issues.'
      : 'This needs more information before it can be implemented.';
    needsInput(issue, `${why}${(a.clarifying_questions ?? []).length ? `\n\n${a.clarifying_questions.map((q) => `- ${q}`).join('\n')}` : ''}`);
    return output('proceed', 'false');
  }
  if (!plan?.acceptance_criteria?.length) {
    block(issue, 'The planning step finished without a usable plan. This is a problem inside the factory.', 'Plan');
    return output('proceed', 'false');
  }
  setState(issue, { stage: 'implementing', plan, fast, blocked: null });
  output('proceed', 'true');
}

// ---------- the task file for the implementer ----------
function task() {
  const issue = Number(process.env.ISSUE); const mode = process.env.MODE;
  const data = api(`repos/${REPO}/issues/${issue}`);
  const bullets = (xs) => (xs ?? []).map((x) => `- ${x}`).join('\n');
  const p = readState(issue)?.plan ?? {};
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

/** Short pull request description; the detail lives in the status comment on the issue. */
export function prBody({ issue, summary, criteria, statusUrl }) {
  return `Closes #${issue}

**What this does**
${summary || 'See the linked issue.'}

**Acceptance criteria**
${(criteria ?? []).map((x) => `- ${x}`).join('\n')}

Progress and details: [factory status on #${issue}](${statusUrl}). Codex reviews this pull request, CI verifies it, and a person merges it. The factory never merges.
`;
}

function finish() {
  const issue = Number(process.env.ISSUE);
  if (!Number.isInteger(issue) || issue < 1) throw new Error('bad issue number');
  const mode = process.env.MODE; const branch = branchOf(issue);
  const dir = resolve(process.env.PATCH_DIR);
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  const impl = (() => { try { return JSON.parse(read('result.json')); } catch { return {}; } })();
  const patch = read('changes.patch');
  const saved = readState(issue) ?? {};
  const meta = { type: saved.classification?.type, title: saved.classification?.title, summary: saved.classification?.summary, plan: saved.plan };
  const prefix = mode.startsWith('revise') ? 'fix' : (PREFIX[meta.type] ?? 'chore');
  const stop = (msg) => block(issue, msg, 'Implement');

  if (!mainIsProtected()) return stop('main has neither branch protection nor a ruleset, so the factory refuses to push. Protect main first.');
  const v = validatePatch(patch);
  if (!v.ok) return stop(`the proposed change was rejected before anything was pushed: ${v.problems.join('; ')}`);
  writeFileSync(join(dir, 'checked.patch'), patch);
  try { git(['apply', '--index', '--whitespace=nowarn', join(dir, 'checked.patch')]); }
  catch { return stop('the proposed change no longer applies cleanly to the branch.'); }
  if (!git(['status', '--porcelain'])) return stop('the implementer made no changes.');
  git(['-c', 'user.name=Callsign Factory', '-c', 'user.email=factory@users.noreply.github.com',
    'commit', '--no-verify', '-m', `${prefix}: ${meta.title ?? `change for #${issue}`}${mode.startsWith('revise') ? ` (${mode})` : ''}\n\nRefs #${issue}`]);
  const head = git(['rev-parse', 'HEAD']);

  const b64 = Buffer.from(`x-access-token:${process.env.FACTORY_TOKEN}`).toString('base64');
  console.log(`::add-mask::${b64}`);
  try {
    git(['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`, 'push', 'origin', `HEAD:refs/heads/${branch}`]);
  } catch { return stop('git push was rejected (token, branch protection or a conflicting branch).'); }

  let pr = openPr(branch);
  if (!pr) {
    const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
    const c = statusComment(issue);
    const statusUrl = c ? `${server}/${REPO}/issues/${issue}#issuecomment-${c.id}` : `${server}/${REPO}/issues/${issue}`;
    pr = api(`repos/${REPO}/pulls`, { method: 'POST', token: process.env.FACTORY_TOKEN, body: {
      title: `${PREFIX[meta.type] ?? 'chore'}: ${meta.title ?? `resolve #${issue}`}`, head: branch, base: 'main', draft: true,
      body: prBody({ issue, summary: meta.summary, criteria: meta.plan?.acceptance_criteria, statusUrl }),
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
