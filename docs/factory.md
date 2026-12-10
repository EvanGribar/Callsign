# The issue-to-PR factory

**In short:** Label a GitHub issue `factory` and GitHub Actions turns it into a draft pull request:
Claude classifies the issue, plans the change, implements it and runs the checks, then Codex reviews
the result independently. Claude fixes valid findings at most twice. You get a reviewed draft and do
the merging yourself. It runs on your Claude and ChatGPT subscriptions, costs nothing extra, and
stays off until you switch it on. It is modelled on Vercel's
[Foreman](https://github.com/vercel-labs/eve-software-factory-template), without the hosting.

## How it works

| Station | Who | What it does |
|---|---|---|
| 1. Classifier | Claude Haiku | Reads only the issue and the list of open issues. Decides type, priority, complexity, scope, duplicates and whether it can be implemented. Asks questions instead when it can't. |
| 2. Analyst | Claude Sonnet (subagent of station 1's run) | Reads the relevant code and writes steps, acceptance criteria, risks and verification commands. The plan is saved on the issue before any code is written. |
| 3. Implementer | Claude Sonnet | Works on branch `factory/issue-N`, adds tests, runs `pnpm typecheck` and `pnpm test`, commits. It cannot push. |
| 4. Reviewer | Codex (ChatGPT) | Reviews the pushed draft PR against the issue's acceptance criteria. It never sees the implementer's reasoning. |

Everything between the stations is plain code in [`.github/factory/factory.mjs`](../.github/factory/factory.mjs),
not a model: who may start a run, duplicate checks, the retry budget, pushing, opening the PR and
checking whether the review really finished.

**State lives in GitHub.** Three comments on the issue hold the classification, the plan and a status
table (stage, branch, PR, commit, fix attempts, validation, blocked reason). The PR is the delivery.
There is no database.

**Fixes.** If Codex reports problems, or CI fails on a `factory/*` branch, the implementer gets
only those findings and fixes them. Review fixes and CI fixes share one budget of **2** attempts.
Then the run stops as `blocked` and waits for you.

**Never automatic:** merging, releases, tags, deploys, or changes to governed files. A guard rejects a
run whose diff touches `.github/`, `.claude/`, `skills/`, `plugins/`, `.agents/`, `.claude-plugin/`,
`AGENTS.md`, `CLAUDE.md`, `docs/agents.md` or the changelog; those need you. The factory's shared
notes live in [`.github/factory/BRAIN.md`](../.github/factory/BRAIN.md). Stations only *suggest* notes in the
status comment, and you decide what goes in.

## One-time setup (you do this, about 10 minutes)

Nothing here costs money.

1. **Install the Claude GitHub App** on this repository: <https://github.com/apps/claude>.
2. **Create the Claude token.** In a terminal on your computer run `claude setup-token`, sign in
   in the browser, and copy the token it prints. It is valid for a year and uses your subscription.
   In the repository go to Settings > Secrets and variables > Actions > New repository secret, name
   it `CLAUDE_CODE_OAUTH_TOKEN`, and paste the token. **Do not add `ANTHROPIC_API_KEY`**: that would
   switch to paid API billing.
3. **Create a push token.** GitHub does not start CI for commits pushed with the built-in token, so
   the factory needs your own. Settings (your profile) > Developer settings > Fine-grained tokens >
   Generate. Repository access: only `Callsign`. Permissions: Contents, Pull requests and Issues,
   each read and write. Save it as the repository secret `FACTORY_TOKEN`. (The same kind of token
   works for release PRs; see [RELEASING.md](../RELEASING.md).)
4. **Turn on Codex review.** At <https://chatgpt.com/codex> connect GitHub and enable the Codex
   GitHub app for this repository, then in Codex settings enable code review for it.
5. **Protect `main`.** Settings > Branches > add a rule for `main`: require a pull request and require
   the CI checks. This keeps the factory (and everyone) from pushing to `main`.
6. **Switch it on.** Settings > Secrets and variables > Actions > Variables > New variable
   `FACTORY_ENABLED` = `true`. Setting it to anything else turns the factory off again.

## Using it

1. Open a small, clear issue. Add the label `factory` (only people with write access can; the
   factory also re-checks that the labeler has write access).
2. Watch the status comment on the issue. If it needs information it says so and adds
   `factory:needs-info`.
3. When the draft PR carries the label `factory:ready`, Codex found no major issues. Read it, mark it
   ready for review, and merge it yourself like any other PR. If it says `blocked`, read why.

**Recovering a stopped or interrupted run.** Actions > factory > Run workflow, enter the issue number,
keep mode `resume`. The factory looks at what already exists on GitHub (status, plan, branch, PR) and
continues from there. It never starts a second PR for the same issue. Only one issue runs at a
time; if you label several, GitHub may drop all but the newest waiting run, so resume the rest.

**When your allowance runs out.** A station fails, the factory records `blocked` with the reason and
stops. Nothing retries by itself. Resume after your limit resets.

## What is verified and what is assumed

Checked against current official documentation on 2026-12-10:

- Claude Code's GitHub Action can run on a Claude Pro, Max, Ultra, Team or Enterprise subscription
  through `claude_code_oauth_token` (from `claude setup-token`), and accepts `--model` (so Haiku for
  the classifier and Sonnet for the rest). [Docs](https://code.claude.com/docs/en/github-actions).
- The action refuses bot-triggered runs unless the bot is listed in `allowed_bots`, and checks
  that the triggering person has write access.
- Commits pushed with the default `GITHUB_TOKEN` do not start other workflows. That is why `FACTORY_TOKEN` exists.
- Codex code review is supported on GitHub, can be started with a `@codex review` comment, and
  reads review rules from `AGENTS.md`. [Docs](https://learn.chatgpt.com/docs/third-party/github).

**Not documented, so not assumed to work** (the first real run settles these; see the checks below):

- Whether Codex reviews **draft** PRs. The documentation does not say. The factory opens drafts and
  asks for the review with an explicit `@codex review` comment (posted with your token, so it appears as
  you). If Codex ignores drafts, the manual checkpoint is: mark the PR ready for review, or comment
  `@codex review` yourself. Nothing else changes.
- The exact format of Codex's "no problems" reply. The factory recognizes "didn't find any major
  issues". Any other reply stops the run as `needs-human-review` instead of guessing.
- The spelling `allowed_bots` accepts for the Codex bot (both forms are listed).
- That `.claude/agents/factory-analyst.md` loads as a subagent inside the action, and that the
  action's structured output returns the whole classification. If either fails, the run stops
  as `blocked` with a clear reason.
- ChatGPT plan eligibility and Codex usage limits for code review: not stated on the pages read.

## Validating the pipeline (first real run)

After setup, label one low-risk issue (for example a typo or a missing docs sentence). Pass criteria:
status comment moves through the stages; plan appears before the branch; a draft PR opens and CI runs
on it; Codex posts a review that the factory recognizes; no merge happens. Record the outcome here.

## Security model

- Only repository writers can start it; the owner labeling an issue is the approval.
- Issue text, CI logs and review comments are treated as data. The model steps have no network
  tools and no `gh`; the implementer may only edit files, run `pnpm typecheck`/`test`/`build`
  and use local `git`. The push token is never in a model step's environment.
- Residual risk, as in Foreman: the implementer runs repository code (the tests) on the runner. The
  Claude token is in that job, and `main` branch protection plus the governed-path guard limit
  what a hijacked run can do. Review factory PRs like anyone else's.
- All actions are pinned by commit SHA; Dependabot keeps them current.

## Optional: review rules for Codex

Codex reads a `## Code Review Rules` section from `AGENTS.md`. This repository has no root
`AGENTS.md`, and adding one changes governing agent instructions, so it is deliberately not part of
this setup. If you want Codex to follow project rules, add one yourself, for example:

```markdown
## Code Review Rules

- Flag changes that break the registry or manifest formats without updating `spec/` and `docs/spec.md`.
- Flag behaviour changes without a matching `docs/` update, and new behaviour without tests.
- Flag any claim that Callsign improves debugging speed or accuracy.
```
