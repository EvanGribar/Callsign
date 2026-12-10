#!/usr/bin/env node
// Deterministic glue for .github/workflows/factory.yml. No model calls, no dependencies; it talks
// to GitHub only through the `gh` CLI. State lives in GitHub itself: one status comment on the
// issue (stage, branch, PR, commit, attempts, blockers), one plan comment, one triage comment.
//
// Commands: route | post-analysis | task | finish | block <reason>

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const REPO = process.env.GITHUB_REPOSITORY;
const MAX_ATTEMPTS = 2; // one shared budget for review fixes and CI fixes
const CODEX_BOT = 'chatgpt-codex-connector[bot]';
const MARK = {
  state: '<!-- callsign-factory:state -->',
  plan: '<!-- callsign-factory:plan -->',
  triage: '<!-- callsign-factory:triage -->',
};
// Governing agent instructions and the factory itself: a run that touches these is stopped.
const GOVERNED = [
  /^\.github\//, /^\.claude\//, /^\.agents\//, /^\.claude-plugin\//, /^skills\//, /^plugins\//,
  /^(AGENTS|CLAUDE)\.md$/, /^docs\/agents\.md$/, /^CHANGELOG\.md$/, /^\.release-please-manifest\.json$/,
];
const PREFIX = { bug: 'fix', feature: 'feat', docs: 'docs', chore: 'chore', question: 'chore' };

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
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const output = (k, v) => appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
const exportEnv = (k, v) => appendFileSync(process.env.GITHUB_ENV, `${k}=${v}\n`);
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
  const hidden = enc(s);
  const row = (k, v) => (v === undefined || v === null || v === '' ? '' : `| ${k} | ${v} |\n`);
  const checks = (s.validation ?? []).map((c) => `${c.passed ? 'passed' : 'FAILED'}: \`${c.command}\``).join('<br>');
  const body = `<!-- callsign-factory:data ${hidden} -->
### Factory status

| | |
|---|---|
${row('Stage', `\`${s.stage}\``)}${row('Branch', s.branch && `\`${s.branch}\``)}${row('Pull request', s.pr && `#${s.pr}`)}${row('Commit', s.sha && `\`${s.sha.slice(0, 7)}\``)}${row('Fix attempts', `${s.attempts ?? 0}/${MAX_ATTEMPTS}`)}${row('Validation (reported by the implementer)', checks)}${row('Blocked', s.blocked)}
${s.brain_suggestions?.length ? `Suggested notes for \`.github/factory/BRAIN.md\` (unverified, a human decides):\n${s.brain_suggestions.map((n) => `- ${n}`).join('\n')}\n\n` : ''}_Updated ${s.updated}. To recover an interrupted run, use Actions > factory > Run workflow with this issue number and mode \`resume\`._`;
  upsert(issue, MARK.state, body);
  return s;
}
function block(issue, reason) {
  setState(issue, { stage: 'blocked', blocked: reason });
  label(issue, 'factory:blocked');
  say(issue, `Factory stopped: ${reason}\n\nNothing was retried. See the status comment above for the state, and fix the cause, then run the workflow with mode \`resume\`.`);
  console.log(`blocked: ${reason}`);
}

// ---------- routing ----------
function isWriter(login) {
  const p = tryApi(`repos/${REPO}/collaborators/${login}/permission`);
  return ['admin', 'maintain', 'write'].includes(p?.role_name ?? p?.permission);
}
const openPr = (branch) =>
  api(`repos/${REPO}/pulls?state=open&head=${REPO.split('/')[0]}:${branch}`)[0] ?? null;
const remoteBranchExists = (branch) => !!tryApi(`repos/${REPO}/git/ref/heads/${branch}`);

function codexVerdict(pr, since, sha) {
  const mine = (x, at) => x.user.login === CODEX_BOT && x[at] > since;
  const reviews = api(`repos/${REPO}/pulls/${pr}/reviews?per_page=100`, { paginate: true }).filter((r) => mine(r, 'submitted_at'));
  const notes = api(`repos/${REPO}/issues/${pr}/comments?per_page=100`, { paginate: true }).filter((c) => mine(c, 'created_at'));
  const inline = api(`repos/${REPO}/pulls/${pr}/comments?per_page=100`, { paginate: true })
    .filter((c) => mine(c, 'created_at') && (c.commit_id === sha || c.original_commit_id === sha));
  if (inline.length) {
    const text = [...reviews.map((r) => r.body).filter(Boolean),
      ...inline.map((c) => `- ${c.path}${c.line ? `:${c.line}` : ''}: ${c.body}`)].join('\n\n');
    return { verdict: 'findings', text };
  }
  const bodies = [...reviews.map((r) => r.body), ...notes.map((c) => c.body)].filter(Boolean);
  if (bodies.some((b) => /didn'?t find any major issues|no major issues/i.test(b))) return { verdict: 'approved' };
  if (bodies.length) return { verdict: 'unrecognized', text: bodies.join('\n\n') };
  return { verdict: 'pending' };
}

function route() {
  const name = process.env.GITHUB_EVENT_NAME;
  const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  mkdirSync('.factory', { recursive: true });
  appendFileSync('.git/info/exclude', '\n.factory/\n');
  const skip = (why) => { console.log(`skip: ${why}`); output('mode', 'skip'); process.exit(0); };
  const go = (mode, issue, extra = {}) => {
    output('mode', mode); output('issue', issue); output('branch', branchOf(issue));
    exportEnv('MODE', mode); exportEnv('ISSUE', issue);
    for (const [k, v] of Object.entries(extra)) { output(k, v); exportEnv(k.toUpperCase(), v); }
    if (mode !== 'intake') exportEnv('GO', 'true');
    process.exit(0);
  };

  // --- start or resume, by an authorized person ---
  if (name === 'issues' || name === 'workflow_dispatch') {
    const actor = ev.sender.login;
    if (!isWriter(actor)) skip(`${actor} is not authorized`);
    const issue = name === 'issues' ? ev.issue.number : Number(ev.inputs.issue);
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
    setState(issue, { stage: 'classifying', branch, attempts: state?.attempts ?? 0, blocked: null });
    if (resume && botComments(issue, MARK.plan).length) { setState(issue, { stage: 'implementing' }); }
    const issueText = `# #${issue}: ${data.title}\nAuthor: ${data.user.login}\nLabels: ${data.labels.map((l) => l.name).join(', ')}\n\n${data.body ?? ''}\n`;
    writeFileSync('.factory/issue.md', issueText);
    const open = api(`repos/${REPO}/issues?state=open&per_page=50`).filter((i) => i.number !== issue)
      .map((i) => `#${i.number}${i.pull_request ? ' (PR)' : ''}: ${i.title}`).join('\n');
    writeFileSync('.factory/open-work.md', open || '(none)\n');
    go(resume && botComments(issue, MARK.plan).length ? 'implement' : 'intake', issue);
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
  const sha = pr.head.sha;
  const extra = { pr: pr.number };

  if (name === 'workflow_run') {
    if (ev.workflow_run.head_sha !== sha) skip('stale CI run');
    if (!['awaiting-review', 'ready-for-human'].includes(state.stage)) skip(`stage is ${state.stage}`);
    if ((state.attempts ?? 0) >= MAX_ATTEMPTS) { block(issue, `CI failed and the fix budget (${MAX_ATTEMPTS}) is used up.`); skip('budget'); }
    go('revise-ci', issue, { ...extra, run_id: ev.workflow_run.id });
  }
  if (state.stage !== 'awaiting-review') skip(`not waiting for a review (stage ${state.stage})`);
  const v = codexVerdict(pr.number, state.review_requested_at, sha);
  console.log(`codex verdict: ${v.verdict}`);
  if (v.verdict === 'pending') skip('Codex review not complete yet');
  if (v.verdict === 'unrecognized') {
    setState(issue, { stage: 'needs-human-review', sha, blocked: 'Codex replied in a format the factory does not recognize. Read it and decide.' });
    say(pr.number, 'Codex replied, but the factory cannot tell whether it approves. A human should read the review.');
    skip('unrecognized review');
  }
  if (v.verdict === 'approved') {
    const runs = tryApi(`repos/${REPO}/commits/${sha}/check-runs?per_page=100`)?.check_runs ?? [];
    const failed = runs.filter((r) => r.conclusion === 'failure').length;
    const pending = runs.filter((r) => r.status !== 'completed').length;
    setState(issue, { stage: 'ready-for-human', sha });
    label(pr.number, 'factory:ready');
    say(pr.number, `Codex reviewed commit \`${sha.slice(0, 7)}\` and reported no major issues. CI right now: ${runs.length - failed - pending} passed, ${failed} failed, ${pending} still running. This draft is ready for your review. The factory never merges.`);
    skip('approved');
  }
  if ((state.attempts ?? 0) >= MAX_ATTEMPTS) { block(issue, `Codex found problems and the fix budget (${MAX_ATTEMPTS}) is used up.`); skip('budget'); }
  writeFileSync('.factory/feedback.md', `Findings from the independent reviewer on commit ${sha}:\n\n${v.text}\n`);
  go('revise-review', issue, extra);
}

// ---------- station 1+2 result ----------
function postAnalysis() {
  const issue = Number(process.env.ISSUE);
  let a;
  try { a = JSON.parse(process.env.ANALYSIS || ''); } catch { /* handled below */ }
  if (!a?.type) return block(issue, 'The classifier returned no usable result.');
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
    say(issue, `${why}\n${(a.clarifying_questions ?? []).map((q) => `- ${q}`).join('\n')}\n\nAnswer, then re-add the \`factory\` label (remove it first) or run the workflow with mode \`resume\`.`);
    return output('proceed', 'false');
  }
  const p = a.plan;
  upsert(issue, MARK.plan, `<!-- callsign-factory:data ${enc({ plan: p, type: a.type, title: a.title })} -->
### Factory plan

${list('Steps', p.steps)}${list('Acceptance criteria', p.acceptance_criteria)}${list('Affected components', p.affected_components)}${list('Risks', p.risks)}${list('Verification', p.verification)}`);
  setState(issue, { stage: 'implementing' });
  exportEnv('GO', 'true');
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
    text += `\n## Review findings to address\nAddress each finding that is valid. For one that is not, leave the code and note why in your summary.\n\n${readFileSync('.factory/feedback.md', 'utf8')}\n`;
  } else {
    text += `\n## Original issue body\n${data.body ?? ''}\n`;
  }
  mkdirSync('.factory', { recursive: true });
  writeFileSync('.factory/task.md', text);
}

// ---------- push, open the PR, request the independent review ----------
function requestReview(issue, prNumber, sha) {
  const c = say(prNumber, `@codex review\n\nReview this pull request against issue #${issue} and the acceptance criteria in its description. Focus on correctness, regressions, security, test coverage, compatibility and unnecessary complexity.`, process.env.FACTORY_TOKEN);
  setState(issue, { stage: 'awaiting-review', pr: prNumber, sha, review_requested_at: c.created_at, blocked: null });
}

function finish() {
  const issue = Number(process.env.ISSUE); const mode = process.env.MODE;
  const branch = branchOf(issue); const start = process.env.START_SHA;
  const impl = (() => { try { return JSON.parse(process.env.IMPL || '{}'); } catch { return {}; } })();
  const state = readState(issue) ?? {};
  const meta = readHidden(issue, MARK.plan) ?? {};
  const prefix = PREFIX[meta.type] ?? 'chore';
  sh('git', ['config', 'user.name', 'Callsign Factory']);
  sh('git', ['config', 'user.email', 'factory@users.noreply.github.com']);
  if (sh('git', ['status', '--porcelain'])) {
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-m', `${prefix}: apply factory changes for #${issue}`]);
  }
  const head = sh('git', ['rev-parse', 'HEAD']);
  if (head === start) return block(issue, 'The implementer made no changes.');
  const touched = sh('git', ['diff', '--name-only', 'origin/main...HEAD']).split('\n').filter(Boolean);
  const governed = touched.filter((f) => GOVERNED.some((re) => re.test(f)));
  if (governed.length) return block(issue, `The change touches governed files, which need a human: ${governed.join(', ')}. Nothing was pushed.`);

  const b64 = Buffer.from(`x-access-token:${process.env.FACTORY_TOKEN}`).toString('base64');
  console.log(`::add-mask::${b64}`);
  try {
    sh('git', ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`, 'push', 'origin', `HEAD:refs/heads/${branch}`]);
  } catch { return block(issue, 'git push was rejected (token, branch protection or a conflicting branch).'); }

  let pr = openPr(branch);
  if (!pr) {
    const criteria = (meta.plan?.acceptance_criteria ?? []).map((x) => `- ${x}`).join('\n');
    pr = api(`repos/${REPO}/pulls`, { method: 'POST', token: process.env.FACTORY_TOKEN, body: {
      title: `${prefix}: ${meta.title ?? `resolve #${issue}`}`, head: branch, base: 'main', draft: true,
      body: `Closes #${issue}\n\nOpened by the factory pipeline as a draft. It is reviewed independently and never merged automatically.\n\n## Acceptance criteria\n${criteria}\n`,
    } });
  }
  const attempts = (state.attempts ?? 0) + (mode.startsWith('revise') ? 1 : 0);
  setState(issue, { attempts, validation: impl.checks ?? [], brain_suggestions: impl.notes_for_brain ?? [], blocked: null });
  requestReview(issue, pr.number, head);
}

// ---------- entry ----------
const [cmd, ...rest] = process.argv.slice(2);
({ route, 'post-analysis': postAnalysis, task, finish,
  block: () => block(Number(process.env.ISSUE), rest.join(' ') || 'unknown'),
}[cmd] ?? (() => { throw new Error(`unknown command ${cmd}`); }))();
