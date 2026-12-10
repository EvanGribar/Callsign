# The issue-to-PR factory

**In short:** Label a GitHub issue `factory` and GitHub Actions turns it into a draft pull request:
Claude classifies the issue, plans the change and implements it, then Codex reviews the result
independently. Claude fixes valid findings at most twice. You get a reviewed draft and do the
merging yourself. It is built to run on your Claude and ChatGPT subscriptions with no extra spend,
which is a target that [still needs checking](#cost-what-is-confirmed-and-what-is-not) on your
accounts. It stays off until you switch it on. The four stations follow Vercel's
[Foreman](https://github.com/vercel-labs/eve-software-factory-template) and
[AI SDK factory](https://vercel.com/blog/building-a-software-factory-for-ai-sdk). The issue remains the
source of work, with state reconciliation following [OpenAI Symphony](https://github.com/openai/symphony)
and queueing provided by [GitHub Actions](https://blog.github.com/changelog/2026-05-07-github-actions-concurrency-groups-now-allow-larger-queues/).

## How it works

| Station | Who | What it does |
|---|---|---|
| 1. Classifier | Claude Haiku | Reads only the issue and the list of open issues. Decides type, priority, complexity, scope, duplicates and whether it can be implemented. Asks questions instead when it can't. |
| 2. Analyst | Claude Sonnet (for nontrivial, actionable issues) | Cites evidence from the current code, writes testable acceptance criteria and maps them to verification steps. If the premise cannot be confirmed, asks for a reproduction or more detail before implementation. |
| 3. Implementer | Claude Sonnet | Reads and edits files only (no shell), including tests it writes. It cannot run, install or push anything. Its only output is a patch. CI then runs the tests on the PR, and failures go back to it as text. |
| 4. Reviewer | Codex (ChatGPT) | Reviews the pushed draft PR against the issue's acceptance criteria. It never sees the implementer's reasoning. |

Everything between the stations is plain code in [`.github/factory/factory.mjs`](../.github/factory/factory.mjs),
not a model: who may start a run, duplicate checks, the retry budget, validating the patch, pushing,
opening the PR and judging whether the review and CI really finished.

**Jobs and who can touch what** (see [`factory.yml`](../.github/workflows/factory.yml)):

| Job | Runs | Holds |
|---|---|---|
| `route` | trusted code, no model | issue/PR write; the push token (only to post the review request as you) |
| `analyse`, `implement` | **the models** | read-only repository token and the Claude token. **No** push token, no write permission, no GitHub App token |
| `plan`, `finalize` | trusted code, no model | issue write |
| `publish` | trusted code, no model | the push token, issue/PR write |

The trusted jobs always start from a fresh checkout of the default branch and run a copy of the
helper made before anything the model produced is on disk. The model never gets to edit code that
later receives the push token. `publish` accepts the implementer's patch only after checking it:
at most 1 MB and 40 files, no changes to `.github/`, `.claude/`, `skills/`, `plugins/`, `AGENTS.md`,
`CLAUDE.md`, `package.json`, lockfiles, `.gitattributes`, git internals, or the changelog and release
files; no symlinks, executable files, renames, binaries or path tricks. Git hooks are switched off
while it applies, commits and pushes, and it pushes exactly one ref, `factory/issue-N`. It also
refuses to push at all unless `main` has branch protection or a ruleset.

**What you see.** One status comment on the issue, edited in place, shows the four stations as a
short progress list, what is happening now and what happens next. The classification, plan and run
details are in collapsed sections under it. A new comment (which pings you) appears only when you are
needed: the issue needs an answer, the factory hit an internal error, a person must look at a review,
or the pull request is ready. The text is produced by plain code from the saved state, never by a model.

**Trivial work takes a fast path.** The classifier includes a brief for an obvious, directly
verifiable task. Nontrivial work needs a plan with a current source citation before implementation
starts. The analyst cannot execute a reproduction. For bug fixes, the patch must include a regression
test unless the plan records why one is impractical and how to check the fix instead. Codex reviews
the evidence and coverage independently.

**State lives in GitHub.** The status comment also carries the machine-readable state (classification,
plan, stage, branch, PR, commit, fix attempts, blocker) in a hidden block. The PR is the delivery. There
is no database.

**Fixes and the budget.** If Codex reports problems, or CI fails on a `factory/*` branch, the
implementer gets only those findings. Review fixes and CI fixes share **2** attempts. An attempt is
spent *before* the fix starts, so a crash, timeout or usage-limit stop still counts. After that the run
stops and waits for you.

**When it is called ready.** The factory reads the PR head from GitHub and requires both a Codex
approval for that commit and success from every check in
[`required-checks.json`](../.github/factory/required-checks.json). The factory's own jobs are outside
this list. CI and Codex can finish in either order. New CI runs and created or edited Codex comments
trigger reconciliation, and a deterministic check every 30 minutes covers dropped events. A new
head invalidates the previous readiness and triggers a review only if GitHub has no valid review
or request for the new commit. The ready draft includes the reviewed SHA and a link to its checks.
Keep the check list current when changing CI.

**Never automatic:** merging, releases, tags, deploys, or changes to governing files. The factory's
shared notes live in [`.github/factory/BRAIN.md`](../.github/factory/BRAIN.md). Stations only *suggest*
notes in the status comment, and you decide what goes in.

## One-time setup

1. **Create the Claude token.** In a terminal on your computer run `claude setup-token`, sign in in
   the browser, copy the token. In the repository: Settings > Secrets and variables > Actions > New
   repository secret, name `CLAUDE_CODE_OAUTH_TOKEN`. **Never add `ANTHROPIC_API_KEY`**: that would
   switch to paid API billing. (The Claude GitHub App is not needed: the workflow gives the action only
   its own read-only token. This path is [unverified](#what-is-not-verified-yet); if the action refuses
   to start without the app, install <https://github.com/apps/claude> and tell me.)
2. **Create a push token.** GitHub does not start CI for commits pushed with the built-in token, so the
   factory needs one that acts as you. Settings (your profile) > Developer settings > Fine-grained
   tokens > Generate. Repository access: **only** `Callsign`. Permissions: Contents, Pull requests,
   Issues (each read and write), nothing else. Expiry: 30 to 90 days. Save it as the repository secret
   `FACTORY_TOKEN`.
3. **Protect `main`, with no bypass.** Settings > Branches (or Rules) > protect `main`: require a pull
   request and the CI checks, and turn on **Do not allow bypassing the above settings** (called
   "Include administrators" in older screens). Without that last box, a token that acts as you, an
   administrator, could push straight to `main`. The factory checks that *some* protection exists, but
   GitHub only shows the bypass setting to an administrator, so this one you confirm by eye.
4. **Turn on Codex review.** At <https://chatgpt.com/codex> connect GitHub, enable the Codex GitHub app
   for this repository and its code review. Codex also asked for a cloud environment for the repo; it
   is not known whether review needs one.
5. **Switch off paid overages** (see the cost section): Claude "extra usage" off; ChatGPT/Codex credit
   purchases and auto top-up off.
6. **Switch it on.** Variables > New variable `FACTORY_ENABLED` = `true`. Any other value turns the
   factory off again.

## Using it

1. Label an issue `factory` to start. GitHub verifies that the labeler has write access.
2. Follow the status comment on the issue. A maintainer can answer a clarification request directly
   there. Comment `factory revise: <what should change>` on the issue or draft PR to request a
   revision within the shared two-attempt budget.
3. Comment `factory cancel`, remove the `factory` label, or close the issue or draft PR to stop.
   A model call already underway may finish, but the publish step checks for cancellation before
   it pushes. Comment `factory resume` to continue after reopening or restoring the label if needed.
   Actions → factory → **Run workflow** with the issue number also resumes it.
4. When the draft carries `factory:ready`, verify the displayed commit in the PR and review it.
   Merge it yourself when satisfied. The factory records status after merge.

GitHub's native `queue: max` keeps up to 100 pending factory workflows. The factory checks for a
pending Codex review before starting another issue. The scheduled check reads GitHub state
and can continue authorized work left in the queue. It has no evaluation or self-improvement model.

If Claude stops due to a quota or another station error, the status stays blocked until an authorized
resume. Any attempt spent stays counted. If Codex has no usable result after an hour, the factory
asks a person to check the review. An existing approval is reusable regardless of when it arrived.

The issue status records queue/start and ready timestamps, remediation attempts, and merge time.
The run and PR links provide the underlying Actions timing and CI evidence. These are the first
measurements to compare between runs. See [Warp's factory measurement
guide](https://docs.warp.dev/factories/measure-and-improve/).

## Cost: what is confirmed and what is not

**The goal** is zero extra spending. What the setup guarantees by construction, and what it cannot:

- *Confirmed in the design:* no API key is used or accepted anywhere; model calls use only the Claude
  subscription token (official docs: with an OAuth token, runs use your subscription instead of API
  billing). Codex is used only through its GitHub integration. There is no paid hosting, database or service.
- *Per GitHub's own pricing:* standard GitHub-hosted runners are free for public repositories. This
  repository is public. If it ever became private, Actions minutes would count against your plan.
- *Not confirmed, because it is an account setting I cannot see:* whether your Claude plan lets you
  buy usage beyond the included allowance ("extra usage") and whether it is switched on, and whether
  ChatGPT credits can be bought or auto-topped-up for Codex. Turn both off (setup step 5), or a busy
  day could bill you. With them off, hitting a limit stops the factory instead.
- *Not confirmed:* how much of your allowance a Codex review or an implementer run uses, and whether
  a code review counts against a Codex limit. Watch the first runs.

Treat "no extra cost" as verified only after setup step 5 is done and a first run has been observed.

## What is not verified yet

Checked against current official documentation on 2026-12-10:

- Claude Code's GitHub Action can run on a Claude Pro, Max, Ultra, Team or Enterprise subscription
  through `claude_code_oauth_token` (from `claude setup-token`) and accepts `--model`.
  [Docs](https://code.claude.com/docs/en/github-actions).
- The action refuses bot-triggered runs unless the bot is listed in `allowed_bots`.
- Commits pushed with the default `GITHUB_TOKEN` do not start other workflows, which is why
  `FACTORY_TOKEN` exists.
- Codex code review on GitHub can be started with a `@codex review` comment and reads review rules from
  `AGENTS.md`. [Docs](https://learn.chatgpt.com/docs/third-party/github).

**Not documented, so not assumed.** The first real run settles these; the factory fails closed on each:

- Codex's reply formats can change. Observed on the first live run (issue 78): Codex does review **draft**
  PRs when asked with `@codex review`. It posts a status-only summary comment with a machine-readable
  state block, then a receipt that says "Didn't find any major issues" and names the reviewed commit. The
  factory reads those two, ignores the status-only part until it completes, and accepts approval only for
  the exact commit. Anything else stops for a person to look.
- The spelling `allowed_bots` accepts (both forms are listed).
- That the action works when given only a read-only token, and that its structured output returns the
  whole classification. If either fails, the run stops as `blocked`. (The first live run showed the
  classifier works this way. A subagent for the analyst did not finish before the result came back, so
  the analyst is now a separate sequential step.)
- ChatGPT plan eligibility and Codex usage limits for code review.

## Security model and what an attacker can reach

- Only repository writers can start it; you labeling an issue is the approval. Issue text, CI logs and
  review comments are treated as data. Model steps have no network tools and no `gh`.
- **FACTORY_TOKEN** (acts as you) exists only in `route` and `publish`, which run only code from the
  default branch. Model jobs, and the code they run, never see it.
- **GitHub token in model jobs:** the job's own, read-only (`contents: read`). No write permission, and no
  Claude GitHub App token is created, because that app holds repository write access.
- **Claude token exposure.** The model jobs have no shell, so nothing the agent writes executes in a
  job that holds the Claude token: it can only read and edit files. Tests and builds run afterwards
  on the pushed PR, in CI jobs that have no factory secrets, and failures return to the implementer
  as text (one of the two fix attempts). The cost is that the implementer cannot run tests itself, so
  expect a CI-driven fix round more often. What remains: the action itself and Claude Code's own tools
  run in that job, so a flaw in them, or prompt injection steering the file tools, is still a risk.
  The reach is limited to your Claude subscription. If you suspect misuse, run `claude setup-token`
  again and replace the secret.
- **Branch protection and the push token.** A fine-grained token acts with your rights. If you are an
  administrator and protection can be bypassed, the token could push to `main`. The patch checks and
  one-ref push stop the factory from doing that; setup step 3 stops anything else.
- All actions are pinned by commit SHA; Dependabot keeps them current.

## Tests

[`scripts/test/factory.test.mjs`](../scripts/test/factory.test.mjs) runs in CI and guards each of these
properties: the push token is confined to trusted jobs; model jobs are read-only; patches touching the
helper, workflows, hooks or dependency files are rejected; the CI gate; commit-bound Codex results; the
attempt budget; the protection check; and this page's cost wording.

## Optional: review rules for Codex

Codex reads a `## Code Review Rules` section from `AGENTS.md`. This repository has no root `AGENTS.md`,
and adding one changes governing agent instructions, so it is deliberately not part of this setup. If
you want Codex to follow project rules, add one yourself, for example:

```markdown
## Code Review Rules

- Flag changes that break the registry or manifest formats without updating `spec/` and `docs/spec.md`.
- Flag behaviour changes without a matching `docs/` update, and new behaviour without tests.
- Flag any claim that Callsign improves debugging speed or accuracy.
```
