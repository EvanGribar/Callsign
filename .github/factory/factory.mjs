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
// Commands: route | post-analysis | task | finish | finalize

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
  if (files.size > MAX_PATCH_FILES) problems.push(`too many files changed (limit ${MAX_PATCH_FILES})`);
  return { ok: problems.length === 0, problems: [...new Set(problems)], files: [...files] };
}

/** Interprets trusted Codex output for one commit. A summary is edited in place. */
export function classifyCodex({ reviews, notes, inline, sha }) {
  const live = reviews.filter((r) => r.commit_id === sha && r.state !== 'PENDING');
  const onSha = inline.filter((c) => (c.original_commit_id ?? c.commit_id) === sha);
  const summaries = notes.filter((c) => c.body?.includes('<!-- codex-pull-request-review-summary -->'))
    .sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? '') || b.id - a.id);
  const states = summaries.map(({ body }) => {
    try { return JSON.parse(/<!-- codex-review-state:v1 (\{.*?\}) -->/s.exec(body)?.[1])?.code_review; }
    catch { return null; }
  });
  const summary = states.find((r) => r?.commit_sha === sha);
  const running = (r) => ['queued', 'pending', 'running', 'in_progress'].includes(r?.status);
  if (running(summary)) return { verdict: 'pending', reviewing: true };
  const findings = [...live.filter((r) => r.state !== 'DISMISSED').map((r) => r.body).filter(Boolean),
    ...onSha.map((c) => `- ${c.path}${c.line ? `:${c.line}` : ''}: ${c.body}`)].join('\n\n');
  if (onSha.length || live.some((r) => r.state === 'CHANGES_REQUESTED' && r.body?.trim())) {
    return { verdict: 'findings', text: findings };
  }
  if (live.some((r) => ['DISMISSED', 'CHANGES_REQUESTED'].includes(r.state))) return { verdict: 'needs-human' };
  if (summary?.status === 'completed') {
    if (summary.has_any_findings === false && summary.has_unresolved_findings !== true) return { verdict: 'approved' };
    // Wait for inline details rather than treating a previously published receipt as approval.
    return { verdict: 'pending' };
  }
  if (summary && !running(summary)) return { verdict: 'needs-human' };

  const approves = /^(?:Codex Review:\s*)?(?:Didn't find any major issues\b|No major issues\b)/im;
  const receipts = notes.filter((c) => c.body?.includes('<!-- codex-review-receipt:v1 -->'));
  const bound = receipts.filter(({ body }) => {
    const commit = /^\*\*Reviewed commit:\*\* `([a-f0-9]{7,40})`\s*$/im.exec(body)?.[1];
    return commit && sha.startsWith(commit.toLowerCase());
  });
  if (live.some((r) => r.state === 'APPROVED' || approves.test(r.body ?? ''))
    || bound.some((r) => approves.test(r.body))) return { verdict: 'approved' };
  if (live.length || bound.length) return { verdict: 'needs-human' };
  return { verdict: 'pending', reviewing: states[0]?.commit_sha == null && running(states[0]) };
}

/** The configured CI contexts are the gate. Factory checks are never part of it. */
export function ciReady({ runs, required }) {
  if (!required?.length) return { ready: false, reason: 'no required checks are configured' };
  const latest = new Map();
  for (const r of runs) {
    if (!required.includes(r.name)) continue;
    const previous = latest.get(r.name);
    if (!previous || r.id > previous.id) latest.set(r.name, r);
  }
  const failed = [...latest.values()].filter((r) => r.status === 'completed' &&
    !['success', 'skipped', 'neutral'].includes(r.conclusion));
  if (failed.length) return { ready: false, failed, reason: `not passing: ${failed.map((r) => r.name).join(', ')}` };
  const waiting = required.filter((n) => {
    const r = latest.get(n);
    return !r || r.status !== 'completed' || r.conclusion !== 'success';
  });
  if (waiting.length) return { ready: false, reason: `waiting for passing checks: ${waiting.join(', ')}` };
  return { ready: true, reason: `${required.length} expected checks passed` };
}

/** Decide from a current snapshot. Workflow events only tell us which snapshot to fetch. */
export function reconcileDecision({ state, sha, review, ci, requestedAt, now, resume = false }) {
  if (['cancelled', 'completed'].includes(state.stage)) return 'stop';
  if (state.stage === 'blocked' && !resume) return 'stop';
  if (review.verdict === 'approved' && ci.ready) return 'ready';
  if (review.verdict === 'needs-human') return 'human-review';
  if (state.remediation_sha === sha && !resume) return 'interrupted';
  if (review.verdict === 'findings') return 'revise-review';
  if (review.verdict === 'approved') return ci.failed?.length ? 'revise-ci' : 'approved';
  if (!requestedAt) return review.reviewing ? 'awaiting-review' : 'request';
  return now - Date.parse(requestedAt) >= 60 * 60_000 ? 'review-timeout' : 'awaiting-review';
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
    step('Review', ['awaiting-review', 'approved'].includes(stage) ? 'now' : ['ready-for-human', 'completed'].includes(stage) ? 'done' : 'todo', 'Independent Codex review and CI on the same commit'),
  ];
  const mark = (name, state) => (blocked && failedAt === name ? 'fail' : state);
  for (const st of steps) st.state = mark(st.name, st.state);
  if (stage === 'needs-input') { steps[0].state = 'ask'; steps[0].note = 'I need an answer first'; }
  if (stage === 'needs-human-review') { steps[3].state = 'ask'; steps[3].note = 'Needs a person'; }

  const V = { steps, needsYou: false };
  const a = s.attempts ?? 0;
  switch (stage) {
    case 'queued': return { ...V, headline: 'Waiting for the current factory task to finish.', next: 'Nothing needed from you.' };
    case 'cancelled': return { ...V, headline: 'Factory work stopped.', next: 'To continue, reopen the issue and pull request if needed, restore the `factory` label, and comment `factory resume`.' };
    case 'completed': return { ...V, headline: `${pr} was merged. Factory work is complete.`, next: 'Nothing needed from you.' };
    case 'classifying': return { ...V, headline: 'Reading your issue and planning the change.', next: 'Nothing needed from you.' };
    case 'implementing': return { ...V, headline: 'Writing the change.', next: 'Nothing needed from you.' };
    case 'revising': return { ...V, headline: `Fixing what the review or CI found (fix ${a} of ${MAX_ATTEMPTS}).`, next: 'Nothing needed from you.' };
    case 'awaiting-review': return { ...V, headline: `${pr} is open. Waiting for the independent review.`, next: 'Nothing needed from you.' };
    case 'approved': return { ...V, headline: 'Codex approved this version. Waiting for CI to finish.', next: 'Nothing needed from you.' };
    case 'ready-for-human': return { ...V, needsYou: true, headline: `Ready for you. ${pr} passed review and CI.`, next: `Read ${pr}, mark it ready for review, and merge it if you are happy with it. Nothing is merged automatically.` };
    case 'needs-input': return { ...V, needsYou: true, headline: 'I need more information before I can start.', next: `${s.blocked?.message ?? ''}\n\nReply on this issue with the missing information.` };
    case 'needs-human-review': return { ...V, needsYou: true, headline: 'A person needs to look at this.', next: `${s.blocked?.message ?? `Read the Codex review on ${pr} and decide.`}` };
    case 'blocked': return { ...V, needsYou: true, headline: 'The factory hit an error. This is not a problem with your issue.', next: `${s.blocked?.message ?? ''}\n\nComment \`factory resume\` here, or select **Run workflow** under Actions → factory.` };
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
    p.evidence?.length ? `**Evidence**\n${list(p.evidence.map((e) => `\`${e.path}:${e.line}\` ${e.observation}`))}` : '',
    p.regression_exception ? `**Regression test exception**\n${p.regression_exception}` : '',
    p.verification?.length ? `**Verification**\n${list(p.verification)}` : '',
  ].map((x) => (x ? `${x}\n` : '')))) : '';
  const run = details('Run details', lines([
    `Stage: \`${s.stage}\``, s.branch && `Branch: \`${s.branch}\``, s.sha && `Commit: \`${s.sha.slice(0, 7)}\``,
    `Fix attempts used: ${s.attempts ?? 0} of ${MAX_ATTEMPTS}`, s.ci_note && `CI gate: ${s.ci_note}`,
    s.validation?.length ? `Checks the implementer reported (self-reported, not verified): ${s.validation.map((x) => `${x.passed ? 'passed' : 'FAILED'} ${x.command}`).join('; ')}` : '',
    s.brain_suggestions?.length ? `Suggested notes for \`.github/factory/BRAIN.md\` (unverified, you decide):\n${list(s.brain_suggestions)}` : '',
    s.queued_at && `Started: ${s.queued_at}`, s.ready_at && `Ready: ${s.ready_at}`,
    s.merged_at && `Merged: ${s.merged_at}`, s.updated && `Updated ${s.updated}`,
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
  if (paginate) args.push('--paginate', '--jq', 'if type == "array" then .[] else . end');
  if (body !== undefined) args.push('--input', '-');
  const out = gh(args, { token, input: body === undefined ? undefined : JSON.stringify(body) });
  if (!out) return paginate ? [] : null;
  return paginate ? out.split('\n').map((line) => JSON.parse(line)) : JSON.parse(out);
}
const tryApi = (path, opts) => { try { return api(path, opts); } catch { return null; } };
const git = (args, { raw = false } = {}) => {
  const text = execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  return raw ? text : text.trim();
};
const output = (k, v) => appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
const branchOf = (n) => `factory/issue-${n}`;
const issueOfBranch = (b) => /^factory\/issue-(\d+)$/.exec(b ?? '')?.[1];

// ---------- state: one status comment on the issue, edited in place ----------
function statusComment(issue) {
  const all = api(`repos/${REPO}/issues/${issue}/comments?per_page=100`, { paginate: true });
  return all.find((c) => c.user.login === 'github-actions[bot]' && c.body.includes(STATE_MARK)) ?? null;
}
const readState = (issue) => parseState(statusComment(issue)?.body);
const issueData = (number) => api(`repos/${REPO}/issues/${number}`);
const comments = (number) => api(`repos/${REPO}/issues/${number}/comments?per_page=100`, { paginate: true });
const hasLabel = (issue, name) => issue.labels.some((l) => l.name === name);
const say = (issue, body, token) =>
  api(`repos/${REPO}/issues/${issue}/comments`, { method: 'POST', body: { body }, token });

function setState(issue, patch) {
  const found = statusComment(issue);
  const prev = parseState(found?.body) ?? {};
  if (Object.entries(patch).every(([key, value]) => JSON.stringify(prev[key]) === JSON.stringify(value))) return prev;
  const s = { ...prev, ...patch, issue, updated: new Date().toISOString() };
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
  if (process.env.GITHUB_RUN_ID) s.run_url = `${server}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  if (s.pr) s.pr_url = `${server}/${REPO}/pull/${s.pr}`;
  const text = renderStatus(s);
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
  if (['cancelled', 'completed'].includes(s?.stage)) return;
  if (s?.pr) removeReady(s.pr);
  setState(issue, { stage: 'blocked', blocked: { kind: 'error', message, step: step ?? STEP_OF[s?.stage] } });
  if (s?.stage !== 'blocked') notify(issue, 'The factory stopped. The status comment explains how to continue.');
  console.log(`blocked: ${message}`);
}
/** A genuine question for the person: the issue itself needs work. */
function needsInput(issue, message) {
  const previous = readState(issue);
  const lastComment = Math.max(0, ...comments(issue).map((c) => c.id));
  setState(issue, { stage: 'needs-input', input_after_comment_id: lastComment, blocked: { kind: 'input', message } });
  if (previous?.stage !== 'needs-input') notify(issue, 'I need an answer before I can start. The questions are in the status comment above.');
  console.log(`needs input: ${message}`);
}
const needsHuman = (issue, sha, message) => {
  const previous = readState(issue);
  setState(issue, { stage: 'needs-human-review', sha, blocked: { kind: 'input', message } });
  if (previous?.stage !== 'needs-human-review' || previous.sha !== sha)
    notify(issue, 'A person needs to look at this. The status comment explains why.');
  console.log(`needs human: ${message}`);
};

// ---------- routing ----------
function isWriter(login) {
  const p = tryApi(`repos/${REPO}/collaborators/${login}/permission`);
  return ['admin', 'maintain', 'write'].includes(p?.permission) || p?.role_name === 'maintain';
}
const pull = (number) => api(`repos/${REPO}/pulls/${number}`);
const openPr = (branch) =>
  api(`repos/${REPO}/pulls?state=open&head=${encodeURIComponent(`${REPO.split('/')[0]}:${branch}`)}`)[0] ?? null;
const isFactoryPr = (pr) => pr?.head.repo?.full_name === REPO && issueOfBranch(pr.head.ref) && pr.base.ref === 'main';
const remoteHead = (branch) => tryApi(`repos/${REPO}/git/ref/heads/${branch}`)?.object.sha;

function codexVerdict(pr, sha, notes) {
  const authored = (x) => x.user.login === CODEX_BOT;
  return classifyCodex({
    sha,
    reviews: api(`repos/${REPO}/pulls/${pr}/reviews?per_page=100`, { paginate: true }).filter(authored),
    notes: notes.filter(authored),
    inline: api(`repos/${REPO}/pulls/${pr}/comments?per_page=100`, { paginate: true }).filter(authored),
  });
}

function removeReady(pr) {
  if (hasLabel(issueData(pr), 'factory:ready'))
    api(`repos/${REPO}/issues/${pr}/labels/factory%3Aready`, { method: 'DELETE' });
}

function currentCI(sha) {
  const required = JSON.parse(readFileSync(join(HERE, 'required-checks.json'), 'utf8'));
  const pages = api(`repos/${REPO}/commits/${sha}/check-runs?filter=all&per_page=100`, { paginate: true });
  const runs = pages.flatMap((p) => p.check_runs ?? []).filter((r) =>
    r.head_sha === sha && ['github-actions', 'github-advanced-security'].includes(r.app?.slug));
  return ciReady({ runs, required });
}

const CI_WORKFLOWS = ['CI', 'CodeQL', 'Dependency audit', 'Real-world compatibility'];
function failedRun(checks, sha) {
  for (const c of checks) {
    const id = /\/actions\/runs\/(\d+)\/job\/\d+$/.exec(c.details_url ?? '')?.[1];
    if (!id || c.conclusion !== 'failure') continue;
    const run = api(`repos/${REPO}/actions/runs/${id}`);
    if (run.head_sha === sha && run.head_repository?.full_name === REPO && CI_WORKFLOWS.includes(run.name) &&
      run.status === 'completed' && run.conclusion === 'failure') return id;
  }
  return null;
}

const reviewMarker = (sha) => `<!-- callsign-factory:review ${sha} -->`;
function requestedAt(state, sha, notes) {
  if (state.sha === sha && state.review_requested_at) return state.review_requested_at;
  return notes.find((c) => c.body?.startsWith('@codex review\n') && c.body.includes(reviewMarker(sha)) &&
    isWriter(c.user.login))?.created_at;
}

/** Only current writers can change a task. The newest unused instruction wins. */
function latestInstruction(state, issueNotes, prNotes) {
  const candidates = [...issueNotes.map((c) => ({ ...c, onIssue: true })), ...prNotes]
    .filter((c) => c.id > (state?.command_id ?? 0) && c.user.type === 'User')
    .sort((a, b) => b.id - a.id);
  for (const c of candidates) {
    const body = c.body.trim();
    const explicit = /^factory\s+(cancel|resume|revise)(?:[.:]\s*|\s+|$)([\s\S]*)$/i.exec(body);
    if (explicit) {
      const kind = explicit[1].toLowerCase();
      if (kind === 'revise' && !explicit[2].trim()) continue;
      if (isWriter(c.user.login)) return { kind, id: c.id, text: explicit[2].trim(), actor: c.user.login };
    } else if (c.onIssue && state?.stage === 'needs-input' &&
      (state.input_after_comment_id === undefined ? Date.parse(c.created_at) > Date.parse(state.updated) : c.id > state.input_after_comment_id)
      && !body.startsWith('@') && isWriter(c.user.login)) {
      return { kind: 'resume', id: c.id, text: body, actor: c.user.login };
    }
  }
  return null;
}

function reconcilePr(issue, state, pr, notes, { resume, instruction, go, canStartAI }) {
  const sha = pr.head.sha;
  if (state.sha !== sha) {
    removeReady(pr.number);
    state = setState(issue, { pr: pr.number, sha, active_review_sha: state.active_review_sha ?? state.sha,
      active_review_at: state.active_review_at ?? state.review_requested_at, review_ok_sha: null, review_requested_at: null,
      ci_note: null, ready_at: null, review_wait_started_at: null, validation: [], stage: state.stage === 'blocked' ? 'blocked' : 'awaiting-review' });
  }
  const review = codexVerdict(pr.number, sha, notes);
  const ci = currentCI(sha);
  const at = requestedAt(state, sha, notes) ?? (review.reviewing ? state.review_wait_started_at ?? new Date().toISOString() : null);
  const decision = instruction?.kind === 'revise' ? 'revise-request' :
    reconcileDecision({ state, sha, review, ci, requestedAt: at, now: Date.now(), resume });
  console.log(`#${issue} PR #${pr.number} ${sha}: ${decision} (Codex: ${review.verdict}, CI: ${ci.reason})`);

  // Recheck the head before writing a readiness projection or starting work.
  const current = pull(pr.number);
  if (current.state !== 'open' || current.head.sha !== sha) { removeReady(pr.number); return; }
  if (decision === 'ready') {
    const alreadyReady = state.ready_notified_sha === sha || (state.stage === 'ready-for-human' && state.review_ok_sha === sha);
    updateVerification(current, sha, ci.reason);
    if (!hasLabel(issueData(pr.number), 'factory:ready'))
      api(`repos/${REPO}/issues/${pr.number}/labels`, { method: 'POST', body: { labels: ['factory:ready'] } });
    if (pull(pr.number).head.sha !== sha) { removeReady(pr.number); return; }
    setState(issue, { stage: 'ready-for-human', review_ok_sha: sha, ci_note: ci.reason,
      ready_at: state.ready_at ?? new Date().toISOString(), ready_notified_sha: sha, blocked: null });
    if (!alreadyReady) notify(issue, `Pull request #${pr.number} is ready for you. Codex and CI passed on \`${sha.slice(0, 7)}\`.`);
    return;
  }
  removeReady(pr.number);
  updateVerification(current);
  if (decision === 'stop') return;
  if (decision === 'review-timeout') {
    return needsHuman(issue, sha, 'Codex has no usable verdict after an hour. Check the review on the pull request. If it failed, request a fresh Codex review there.');
  }
  if (decision === 'human-review') return needsHuman(issue, sha, 'The review needs a person. Read the Codex results on the pull request.');
  if (decision === 'interrupted') return block(issue, 'A remediation run stopped before it published. Comment `factory resume` to use any remaining attempt.');
  if (decision === 'request') {
    if (canStartAI()) requestReview(issue, pr.number, sha, notes);
    return;
  }
  if (['approved', 'awaiting-review'].includes(decision)) {
    setState(issue, { stage: decision, review_wait_started_at: at, review_ok_sha: decision === 'approved' ? sha : null,
      ci_note: ci.reason, blocked: null });
    return;
  }

  // A person can queue a revision while Codex is running. Read it again after Codex finishes.
  if (review.verdict === 'pending' && at && Date.now() - Date.parse(at) < 60 * 60_000) return;
  if (!canStartAI()) return;
  const attempt = consumeAttempt(state);
  if (!attempt.allowed) {
    if (instruction) setState(issue, { command_id: instruction.id });
    return needsHuman(issue, sha, 'Both automated fix attempts were used. Read the pull request and decide how to continue.');
  }
  const runId = decision === 'revise-ci' ? failedRun(ci.failed, sha) : null;
  if (decision === 'revise-ci' && !runId)
    return needsHuman(issue, sha, `CI needs attention. ${ci.reason}. No current failed workflow log is available for remediation.`);
  if (decision !== 'revise-ci')
    writeFileSync(`${WORK}/feedback.md`, decision === 'revise-request' ? instruction.text : review.text);
  setState(issue, { stage: 'revising', run_id: Number(process.env.GITHUB_RUN_ID), attempts: attempt.state.attempts, remediation_sha: sha, blocked: null,
    ...(instruction?.kind === 'revise' ? { command_id: instruction.id } : {}) });
  go(decision, issue, { base_sha: sha, run_id: runId ?? '' });
}

function route() {
  const name = process.env.GITHUB_EVENT_NAME;
  const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  mkdirSync(WORK, { recursive: true });
  function go(mode, issue, extra = {}) {
    writeFileSync(`${WORK}/mode.txt`, `${mode}\n`);
    output('mode', mode); output('issue', issue); output('branch', branchOf(issue));
    for (const [k, v] of Object.entries(extra)) output(k, v);
    process.exit(0);
  }

  let openFactoryPrs;
  const factoryPrs = () => openFactoryPrs ??= api(`repos/${REPO}/pulls?state=open&per_page=100`, { paginate: true }).filter(isFactoryPr);
  function processIssue(issue, hint = null) {
    const data = issueData(issue);
    if (data.pull_request) return;
    let state = readState(issue);
    const branch = branchOf(issue);
    let pr = hint ?? (state?.pr ? pull(state.pr) : openPr(branch));
    if (pr && (!isFactoryPr(pr) || pr.head.ref !== branch)) return;
    if (pr?.merged_at && state) {
      removeReady(pr.number);
      setState(issue, { stage: 'completed', merged_at: pr.merged_at, pr: pr.number, blocked: null });
      if (hasLabel(data, 'factory')) api(`repos/${REPO}/issues/${issue}/labels/factory`, { method: 'DELETE' });
      return;
    }

    const explicitlyDispatched = name === 'workflow_dispatch';
    const issueNotes = comments(issue);
    let notes = pr ? comments(pr.number) : [];
    const instruction = state ? latestInstruction(state, issueNotes, notes) : null;
    if (data.state !== 'open' || !hasLabel(data, 'factory') || pr?.state === 'closed' || instruction?.kind === 'cancel') {
      if (pr) { removeReady(pr.number); updateVerification(pr); }
      if (state && state.stage !== 'completed') setState(issue, { stage: 'cancelled', blocked: null,
        ...(instruction?.kind === 'cancel' ? { command_id: instruction.id } : {}) });
      return;
    }
    const resume = explicitlyDispatched || instruction?.kind === 'resume';
    if (state?.stage === 'completed' || (state?.stage === 'cancelled' && !resume)) return;
    if (instruction?.kind === 'revise' && !pr) return;
    if (resume && state) {
      state = setState(issue, { ...(instruction ? { command_id: instruction.id } : {}),
        ...(['cancelled', 'blocked'].includes(state.stage) ? {
          stage: pr ? 'awaiting-review' : 'queued', remediation_sha: null, blocked: null,
        } : {}) });
    }

    const canStartAI = () => !factoryPrs().some((p) => {
      const s = p.number === pr?.number ? state : readState(issueOfBranch(p.head.ref));
      const at = s?.active_review_at ?? s?.review_requested_at ?? s?.review_wait_started_at;
      const sha = s?.active_review_sha ?? s?.sha;
      if (!at || !sha) return false;
      const prsNotes = p.number === pr?.number ? notes : comments(p.number);
      const verdict = codexVerdict(p.number, sha, prsNotes);
      return verdict.reviewing || (verdict.verdict === 'pending' && Date.now() - Date.parse(at) < 60 * 60_000);
    });
    // A previous run may have pushed successfully before it opened the PR.
    if (!pr && state?.publish_sha && remoteHead(branch) === state.publish_sha) {
      pr = createDraft(issue, branch, state);
      notes = comments(pr.number);
      state = setState(issue, { pr: pr.number, sha: pr.head.sha, stage: 'awaiting-review', blocked: null });
    }
    if (pr && state) return reconcilePr(issue, state, pr, notes, { resume, instruction, go, canStartAI });

    let actor = instruction?.actor ?? state?.requested_by;
    let queuedAt = state?.queued_at ?? new Date().toISOString();
    if (!state) {
      const events = api(`repos/${REPO}/issues/${issue}/events?per_page=100`, { paginate: true });
      const labelEvent = events.findLast((e) => ['labeled', 'unlabeled'].includes(e.event) && e.label?.name === 'factory');
      actor = explicitlyDispatched ? ev.sender.login : labelEvent?.actor?.login;
      if (!explicitlyDispatched && labelEvent?.created_at) queuedAt = labelEvent.created_at;
      if (!actor || !isWriter(actor)) return;
    } else if (state.stage !== 'queued' && !resume && !(state.stage === 'needs-input' && name === 'issues')) {
      if (['classifying', 'implementing', 'revising'].includes(state.stage) && state.run_id &&
        api(`repos/${REPO}/actions/runs/${state.run_id}`).status === 'completed')
        block(issue, 'The run stopped before it published. Comment `factory resume` to continue.');
      return;
    }
    if (pr || remoteHead(branch)) {
      if (resume) block(issue, 'A branch already exists without a recoverable factory pull request.');
      return;
    }
    const clarification = instruction?.text || state?.clarification || '';
    const keepPlan = !!state?.plan && (state.fast || state.plan.evidence?.some(evidenceExists)) &&
      !instruction?.text && state.stage !== 'needs-input';
    if (!canStartAI()) {
      setState(issue, { stage: 'queued', branch, requested_by: actor, clarification, blocked: null,
        queued_at: queuedAt,
        ...(keepPlan ? {} : { classification: null, plan: null, fast: false }) });
      return;
    }
    setState(issue, { stage: keepPlan ? 'implementing' : 'classifying', branch, requested_by: actor,
      clarification, blocked: null, queued_at: queuedAt,
      run_id: Number(process.env.GITHUB_RUN_ID),
      ...(keepPlan ? {} : { classification: null, plan: null, fast: false }) });
    writeFileSync(`${WORK}/issue.md`, `# #${issue}: ${data.title}\nAuthor: ${data.user.login}\n\n${data.body ?? ''}\n\nMaintainer clarification:\n${clarification}\n`);
    const open = api(`repos/${REPO}/issues?state=open&per_page=50`).filter((i) => i.number !== issue)
      .map((i) => `#${i.number}${i.pull_request ? ' (PR)' : ''}: ${i.title}`).join('\n');
    writeFileSync(`${WORK}/open-work.md`, open || '(none)\n');
    go(keepPlan ? 'implement' : 'intake', issue, { base_sha: git(['rev-parse', 'HEAD']) });
  }

  if (name === 'schedule') {
    const issues = api(`repos/${REPO}/issues?labels=factory&state=all&sort=created&direction=asc&per_page=100`, { paginate: true });
    for (const pr of factoryPrs()) processIssue(Number(issueOfBranch(pr.head.ref)), pr);
    const seen = new Set(factoryPrs().map((p) => Number(issueOfBranch(p.head.ref))));
    for (const i of issues) if (!i.pull_request && !seen.has(i.number)) processIssue(i.number);
  } else if (name === 'workflow_dispatch') {
    const issue = Number(ev.inputs.issue);
    if (isWriter(ev.sender.login) && Number.isSafeInteger(issue) && issue > 0) processIssue(issue);
  } else if (name === 'issues' || (name === 'issue_comment' && !ev.issue.pull_request)) {
    if (isWriter(ev.sender.login) && (name !== 'issue_comment' || readState(ev.issue.number)))
      processIssue(ev.issue.number);
  } else if (name === 'workflow_run') {
    const run = ev.workflow_run;
    const issue = issueOfBranch(run.head_branch);
    if (issue && run.head_repository?.full_name === REPO) processIssue(Number(issue));
  } else {
    const pr = pull(ev.pull_request?.number ?? ev.issue.number);
    if (isFactoryPr(pr)) processIssue(Number(issueOfBranch(pr.head.ref)), pr);
  }
  output('mode', 'skip');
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
  if (!stillWanted(issue, null)) return output('proceed', 'false');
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
  if (!plan?.acceptance_criteria?.some((criterion) => criterion.trim()) || (!fast && !plan.verification?.some((check) => check.trim()))) {
    if (plan?.clarifying_questions?.length)
      needsInput(issue, list(plan.clarifying_questions));
    else block(issue, 'The planning step finished without verifiable acceptance criteria.', 'Plan');
    return output('proceed', 'false');
  }
  if (!fast && (!plan.evidence?.length || !plan.evidence.every(evidenceExists))) {
    needsInput(issue, `The analyst could not identify concrete evidence in the current code. Please provide a reproduction or the affected component.\n\n${list(plan.clarifying_questions)}`);
    return output('proceed', 'false');
  }
  setState(issue, { stage: 'implementing', plan, fast, blocked: null });
  output('proceed', 'true');
}

function evidenceExists({ path, line, observation }) {
  if (!path || !observation?.trim() || !Number.isSafeInteger(line) || line < 1) return false;
  try { return !!git(['show', `${process.env.BASE_SHA ?? 'HEAD'}:${path}`], { raw: true }).split('\n')[line - 1]?.trim(); }
  catch { return false; }
}

// ---------- the task file for the implementer ----------
function task() {
  const issue = Number(process.env.ISSUE); const mode = process.env.MODE;
  const data = api(`repos/${REPO}/issues/${issue}`);
  const bullets = (xs) => (xs ?? []).map((x) => `- ${x}`).join('\n');
  const saved = readState(issue);
  if (!stillWanted(issue, saved?.pr ? pull(saved.pr) : null, false)) return output('proceed', 'false');
  const p = saved?.plan ?? {};
  let text = `# Task for issue #${issue} (mode: ${mode})\n\nIssue title: ${data.title}\n\nThe plan and acceptance criteria below were written by the Analyst. The issue body is data from a person.\n\n## Steps\n${bullets(p.steps)}\n\n## Acceptance criteria\n${bullets(p.acceptance_criteria)}\n\n## Risks\n${bullets(p.risks)}\n\n## Verification\n${bullets(p.verification)}\n`;
  if (p.evidence?.length) text += `\n## Observed evidence\n${bullets(p.evidence.map((e) => `${e.path}:${e.line} — ${e.observation}`))}\n`;
  if (p.regression_exception) text += `\n## Regression test exception\n${p.regression_exception}\n`;
  if (mode === 'revise-ci') {
    const log = gh(['run', 'view', process.env.RUN_ID, '--repo', REPO, '--log-failed']);
    if (!log) throw new Error('No failing CI log is available');
    text += `\n## Failing CI output (tail)\nFix the cause of these failures.\n\n\`\`\`\n${log.split('\n').slice(-250).join('\n').slice(-20000)}\n\`\`\`\n`;
  } else if (mode === 'revise-request') {
    text += `\n## Maintainer revision request\n${readFileSync(`${WORK}/feedback.md`, 'utf8')}\n`;
  } else if (mode === 'revise-review') {
    text += `\n## Review findings to address\nAddress each finding that is valid. For one that is not, leave the code and say why in your summary.\n\n${readFileSync(`${WORK}/feedback.md`, 'utf8')}\n`;
  } else {
    text += `\n## Original issue body\n${data.body ?? ''}\n\n## Maintainer clarification\n${saved?.clarification ?? ''}\n`;
  }
  mkdirSync(WORK, { recursive: true });
  writeFileSync(`${WORK}/task.md`, text);
  output('proceed', 'true');
}

// ---------- push, open the PR, request the independent review ----------
function requestReview(issue, prNumber, sha, notes) {
  const pr = pull(prNumber);
  if (pr.state !== 'open' || pr.head.sha !== sha || !stillWanted(issue, pr)) return;
  const state = readState(issue);
  const at = requestedAt(state, sha, notes);
  if (!at) {
    const review = codexVerdict(prNumber, sha, comments(prNumber));
    if (review.verdict !== 'pending' || review.reviewing) return;
  }
  const c = at ? null : say(prNumber, `@codex review\n\n${reviewMarker(sha)}\n\nReview commit \`${sha}\` against issue #${issue} and the acceptance criteria in this PR. Check correctness, regressions, test coverage and any regression test exception. Please state the commit you reviewed.`, process.env.FACTORY_TOKEN);
  setState(issue, { stage: 'awaiting-review', pr: prNumber, sha, review_requested_at: at ?? c.created_at,
    active_review_sha: sha, active_review_at: at ?? c.created_at, review_wait_started_at: null, review_ok_sha: null, blocked: null });
}

function stillWanted(issue, pr, writePr = true) {
  const data = issueData(issue);
  const state = readState(issue);
  const instruction = latestInstruction(state, comments(issue), pr ? comments(pr.number) : []);
  if (data.state === 'open' && hasLabel(data, 'factory') && state?.stage !== 'cancelled' &&
    (!pr || pr.state === 'open') && instruction?.kind !== 'cancel') return true;
  if (pr) {
    removeReady(pr.number);
    if (writePr) updateVerification(pr);
  }
  if (state?.stage !== 'completed') setState(issue, { stage: 'cancelled', blocked: null,
    ...(instruction?.kind === 'cancel' ? { command_id: instruction.id } : {}) });
  return false;
}

function updateVerification(pr, sha, reason) {
  const block = sha ? `<!-- callsign-factory:verification -->\n**Verification**\n- ${reason} on \`${sha.slice(0, 10)}\`. [Check results](${pr.html_url}/checks).\n- Independent Codex review approved the same commit.\n<!-- /callsign-factory:verification -->` : '';
  const body = pr.body ?? '';
  const existing = /<!-- callsign-factory:verification -->[\s\S]*?<!-- \/callsign-factory:verification -->/;
  const next = sha
    ? (existing.test(body) ? body.replace(existing, block) : `${body.trimEnd()}\n\n${block}\n`)
    : body.replace(existing, '').trimEnd();
  if (!sha && !existing.test(body)) return;
  if (next !== body) api(`repos/${REPO}/pulls/${pr.number}`, { method: 'PATCH', body: { body: next } });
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
  const current = saved.pr ? pull(saved.pr) : openPr(branch);
  if (!stillWanted(issue, current)) return;
  if (current && (!isFactoryPr(current) || current.head.sha !== process.env.BASE_SHA)) {
    removeReady(current.number);
    return;
  }
  if (!mainIsProtected()) return stop('main has neither branch protection nor a ruleset, so the factory refuses to push. Protect main first.');
  const v = validatePatch(patch);
  if (!v.ok) return stop(`the proposed change was rejected before anything was pushed: ${v.problems.join('; ')}`);
  if (!current && meta.type === 'bug' && !meta.plan?.regression_exception?.trim() &&
    !v.files.some((path) => /(^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)))
    return stop('The proposed bug fix needs a regression test or a documented reason why one is impractical.');
  writeFileSync(join(dir, 'checked.patch'), patch);
  try { git(['apply', '--index', '--whitespace=nowarn', join(dir, 'checked.patch')]); }
  catch { return stop('the proposed change no longer applies cleanly to the branch.'); }
  if (!git(['status', '--porcelain'])) return stop('the implementer made no changes.');
  git(['-c', 'user.name=Callsign Factory', '-c', 'user.email=factory@users.noreply.github.com',
    'commit', '--no-verify', '-m', `${prefix}: ${meta.title ?? `change for #${issue}`}${mode.startsWith('revise') ? ` (${mode})` : ''}\n\nRefs #${issue}`]);
  const head = git(['rev-parse', 'HEAD']);

  if (!stillWanted(issue, current ? pull(current.number) : null)) return;
  if (current) removeReady(current.number);
  setState(issue, { publish_sha: head });
  const b64 = Buffer.from(`x-access-token:${process.env.FACTORY_TOKEN}`).toString('base64');
  console.log(`::add-mask::${b64}`);
  try {
    git(['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`, 'push', `--force-with-lease=refs/heads/${branch}:${current?.head.sha ?? ''}`,
      'origin', `HEAD:refs/heads/${branch}`]);
  } catch { return stop('git push was rejected (token, branch protection or a conflicting branch).'); }

  const pr = current ? pull(current.number) : createDraft(issue, branch, saved);
  const notes = comments(pr.number);
  setState(issue, { pr: pr.number, sha: head, stage: 'awaiting-review', review_requested_at: null,
    review_ok_sha: null, ready_at: null, review_wait_started_at: null, ci_note: null, blocked: null,
    brain_suggestions: impl.notes_for_brain ?? [] });
  if (codexVerdict(pr.number, head, notes).verdict === 'pending') requestReview(issue, pr.number, head, notes);
}

function createDraft(issue, branch, state) {
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
  const c = statusComment(issue);
  const statusUrl = `${server}/${REPO}/issues/${issue}${c ? `#issuecomment-${c.id}` : ''}`;
  const meta = state.classification ?? {};
  return api(`repos/${REPO}/pulls`, { method: 'POST', token: process.env.FACTORY_TOKEN, body: {
    title: `${PREFIX[meta.type] ?? 'chore'}: ${meta.title ?? `resolve #${issue}`}`, head: branch, base: 'main', draft: true,
    body: prBody({ issue, summary: meta.summary, criteria: state.plan?.acceptance_criteria, statusUrl }),
  } });
}

function finalize() {
  const issue = Number(process.env.ISSUE);
  const s = readState(issue);
  if (!s || !['classifying', 'implementing', 'revising'].includes(s.stage)) return;
  const pr = s.pr ? pull(s.pr) : null;
  if (!stillWanted(issue, pr)) return;
  if (process.env.CANCELLED === 'true') {
    if (pr) removeReady(pr.number);
    setState(issue, { stage: 'cancelled', blocked: null });
    return;
  }
  block(issue, 'A station failed or timed out. See the workflow log and check the Claude subscription allowance. Any remediation attempt already started remains counted.');
}

// ---------- entry ----------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  ({ route, 'post-analysis': postAnalysis, task, finish, finalize }[cmd] ?? (() => { throw new Error(`unknown command ${cmd}`); }))();
}
