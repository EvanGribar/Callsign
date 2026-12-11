# Agent effectiveness benchmark

Does a Callsign error code make a coding agent better at debugging a production error? This
benchmark was built to measure it against two baselines. It is a development tool for this repository: it is
not part of either package, adds no dependency to them, and is never published.

> **Conclusion (2026-12-09): this benchmark is concluded, not continued.** Neither pilot (16 runs
> in total) demonstrated a debugging advantage for Callsign, in accuracy, speed or tokens: every
> run in every group found the exact location and fixed the bug. Nothing here supports a claim that
> Callsign improves agent debugging, and none is made. Possible future research, not planned work:
> much larger multi-service codebases, and incidents that carry only a log line with the code.
> The methodology, tasks, harness and limitations below are kept as they are. Callsign's value is
> measured elsewhere: the deterministic [maintenance](maintenance/README.md) benchmark (code lifecycle
> and CI enforcement) and the [compatibility](compat/README.md) benchmark (real projects).
>
> **Update (2026-12-10):** a protocol for a broader debugging benchmark (groups A control, B manual codes, C Callsign; incident reports with misleading suspects and logs) is in [`incident/PROTOCOL.md`](incident/PROTOCOL.md). Its 12-run pilot ([`results/pilot-incident-2026-12-10.md`](results/pilot-incident-2026-12-10.md)) hit the pre-registered ceiling gate again: no difference between groups, no full run, no claim. A second pilot on a real application (Actual Budget, four historical bugs, 12 runs with transcripts: [`realworld/`](realworld/PROTOCOL.md), [results](results/pilot-realworld-2026-12-10.md)) also showed no advantage.
>
> **Status:** an 8-run pilot (T01 and T15 in groups A, B, B2 and C) is in
> [`results/pilot-2026-12-07.md`](results/pilot-2026-12-07.md). Every run found the exact location
> and fixed the bug, in every group. The pilot shows that the harness works with a real model.
> These two tasks don't separate the groups, so the pilot is not evidence for or against Callsign.
> The pilot ran as subagents rather than through `bench.mjs run`; the write-up lists the
> differences. A separate, deterministic benchmark that needs no model measures error-code
> maintenance (new, copied, renamed, edited and removed errors, CI enforcement, parallel branches and
> release manifests): see [`maintenance/`](maintenance/README.md).

## The question

A user reports a production failure. The agent gets what support gets: the failing route, a
description in the user's words, and the HTTP response. Production responses don't contain
messages or stack traces, and there is no request payload to replay. Can the agent find where
the error was thrown, and fix the cause?

| Group | What the response contains | What the workspace contains |
|---|---|---|
| **A** | No error code (generic `500 Internal Server Error` problem response) | The repository and the usual tools |
| **B** | A conventional category code, e.g. `"code": "NOT_FOUND"`, shared by every error of that kind (2 to 11 locations each, 6.5 on average) | The same, with codes attached by a hand-written `coded()` helper |
| **C** | A Callsign identifier, e.g. `"code": "SHOP-5594D068"` | The same, plus `callsign.config.json`, `.callsign/errors.json`, the `callsign` CLI and the Callsign agent skill in `.claude/skills/callsign` |
| B2 (optional) | A hand-written unique code per location, e.g. `"code": "USER_NOT_FOUND"` | As B |

B2 is not part of the default run. It answers the obvious objection to B ("we'd just write
unique codes by hand"). If C and B2 come out the same, the finding is that Callsign's value is
in generating and maintaining unique codes automatically, not in the lookup itself. That would
be a legitimate result and should be reported as such.

Everything else is held constant:

- **Same code.** The fixture is stored once, in Callsign form, with identifiers produced by the
  real `callsign generate`. A and B are derived mechanically from it (`lib/workspace.mjs`):
  `throw identify(new Error("Order not found"), "SHOP-A3CE9CBA")` becomes
  `throw new Error("Order not found")` in A and `throw coded(new Error("Order not found"), "NOT_FOUND")` in B.
  Control flow, messages and file layout are identical.
- **Same prompt.** `lib/prompt.mjs` builds one prompt for every group. The only difference is
  the JSON body of the response, which is the response the buggy service actually returned for
  the hidden scenario in that group's workspace. The prompt never mentions Callsign: whether the
  agent notices and uses the CLI or skill is part of what group C measures.
- **Same model, tools and limits.** Every run uses the same agent, model, effort and timeout,
  and the tools `Bash, Read, Edit, Write, Glob, Grep, Skill, TodoWrite`. Web access and
  subagents are disabled so every step is visible in the transcript.
- **Fresh sessions.** Each run is a new `claude -p` process with `--no-session-persistence`, in
  a new workspace (a fresh git repository) under the OS temp directory, outside this repository
  so the agent cannot find the tasks or reference fixes. With `--isolate-config`, each run also
  gets an empty Claude Code config directory, so no user `CLAUDE.md`, skills, plugins, memory or
  MCP servers can load.
- **Randomized order.** Runs for all tasks, groups and repetitions are interleaved in a seeded
  random order, so time-of-day effects such as API latency are spread across groups.

## Tasks

`fixture/` is a small order and payment API (14 source files, about 700 lines of TypeScript,
32 registered error locations, a visible test suite). `tasks/tasks.mjs` defines 30 seeded bugs.
Each makes a legitimate request fail at exactly one registered location, and each targets a
different one. 21 bugs sit beside the throw; 9 are elsewhere (another function or file), so
finding the throw site is not the same as finding the cause.

| Task | Failing route | Throw site | Bug in | Locations sharing the B code |
|---|---|---|---|---|
| T01 | `GET /api/me` | `src/db.ts` `getUser` | same file | 4 |
| T02 | `POST /api/cart/price` | `src/db.ts` `getProduct` | same file | 4 |
| T03 | `GET /api/orders/ORD_1001` | `src/db.ts` `getOrderRecord` | same file | 4 |
| T04 | `GET /api/me` | `src/auth.ts` `authenticate` | same file | 2 |
| T05 | `GET /api/me` | `src/auth.ts` `authenticate` | same file | 2 |
| T06 | `POST /api/orders/ord_1001/refund` | `src/auth.ts` `requireRole` | `src/app.ts` | 2 |
| T07 | `POST /api/checkout/quote` | `src/money.ts` `convertCents` | same file | 11 |
| T08 | `POST /api/cart/price` | `src/cart.ts` `priceCart` | `src/app.ts` | 11 |
| T09 | `POST /api/cart/price` | `src/cart.ts` `priceCart` | same file | 11 |
| T10 | `POST /api/cart/price` | `src/cart.ts` `priceCart` | same file | 11 |
| T11 | `POST /api/checkout` | `src/inventory.ts` `reserveStock` | same file, `commitShipment` | 5 |
| T12 | `POST /api/orders/ord_1001/cancel` | `src/inventory.ts` `releaseStock` | same file, `reserveStock` | 5 |
| T13 | `POST /api/checkout` | `src/coupons.ts` `findCoupon` | same file | 4 |
| T14 | `POST /api/checkout` | `src/coupons.ts` `applyCoupon` | same file | 11 |
| T15 | `POST /api/checkout` | `src/coupons.ts` `applyCoupon` | `src/orders.ts` | 11 |
| T16 | `POST /api/checkout` | `src/coupons.ts` `applyCoupon` | same file (data) | 5 |
| T17 | `POST /api/checkout` | `src/tax.ts` `taxRateFor` | same file | 11 |
| T18 | `POST /api/shipping/quote` | `src/shipping.ts` `validatePostalCode` | same file (data) | 11 |
| T19 | `POST /api/checkout` | `src/shipping.ts` `carrierFor` | same file (data) | 11 |
| T20 | `POST /api/checkout` | `src/shipping.ts` `quoteShipping` | same file (data) | 11 |
| T21 | `POST /api/checkout` | `src/payments.ts` `chargeCard` | `src/money.ts` | 3 |
| T22 | `POST /api/checkout` | `src/payments.ts` `chargeCard` | same file | 3 |
| T23 | `POST /api/checkout` | `src/payments.ts` `chargeCard` | same file | 3 |
| T24 | `POST /api/orders/ord_1001/refund` | `src/payments.ts` `refundCharge` | same file | 5 |
| T25 | `GET /api/orders/ord_1001` | `src/orders.ts` `getOrderForUser` | same file | 2 |
| T26 | `POST /api/orders/ord_1001/cancel` | `src/orders.ts` `cancelOrder` | same file, `refundOrder` | 5 |
| T27 | `POST /api/orders/ord_1001/ship` | `src/notifications.ts` `renderTemplate` | `src/orders.ts` | 5 |
| T28 | `POST /api/orders/ord_1001/cancel` | `src/notifications.ts` `renderTemplate` | `src/orders.ts` | 5 |
| T29 | `POST /api/checkout` | `src/orders.ts` `quoteOrder` | same file | 11 |
| T30 | `POST /api/checkout` | `src/orders.ts` `checkout` | same file | 5 |

In group A, any of the 32 locations is a candidate; in B, the locations sharing the code; in B2
and C, one. That is a property of the input, not an agent result (`bench.mjs candidates`).

Each task also has a hidden scenario and hidden acceptance tests. `bench.mjs validate` proves,
for every task in every group and without a model, that:

1. the visible test suite passes with the bug seeded, so tests don't give the bug away;
2. the hidden scenario returns HTTP 500 with exactly the expected code for the group;
3. the hidden acceptance tests fail on the buggy code;
4. the reference fix (the reverse of the seeded patch) passes the acceptance tests and the
   visible suite;
5. in group C, `callsign check` passes on the workspace the agent receives.

CI runs this for all four groups on every push.

## Hard suite

`--suite hard` (default is `core`, the 30 tasks above; `all` runs both) adds six tasks, H01 to H06
(`tasks/hard.mjs`), on a fixture with extra files laid over it from `hard/` (a partner-webhook gateway
and a copy-pasted volume-pricing module; `hard/.callsign/errors.json` is the full registry, 48
locations). They remove the shortcuts that made T01 and T15 trivial:

- **Identical messages.** H01 to H04: ten webhook handlers and the dispatcher throw the same
  message. The route is identical for every event type, and only the note separates them.
- **Copied code.** H05 and H06: `pricing/volume.ts` is live and `pricing/volume-v1.ts` is a leftover
  with the same throws. Under B2 the two copies get the same hand-written code, as they would in real life.
- **B2 with shared messages.** Hand-written codes add the function name when a message is shared
  (`INVALID_WEBHOOK_PAYLOAD_ON_REFUND_ISSUED`).
- `bench.mjs candidates --suite hard`: A 48 candidate sites, B 27, B2 1 to 2, C 1.

`pnpm bench:validate` validates both suites in all four groups without a model. `bench.mjs prepare`
and `bench.mjs grade --task H01 --group A --out <workspace> [--info <file>]` let you run a task by hand
or with subagents and grade it with the same mechanical grader.

**Result:** the pilot found no separation either (see above), and the benchmark is concluded.
The hard suite is a harder *mechanism*, but the notes still describe the business event and the
codebase is small. No full run is planned.

## Metrics

All grading is mechanical; no model judges another model.

| Metric | Definition |
|---|---|
| Location: exact | The answer's file is the throw site's file and its line is within ±3 of the throw statement (in the code as the agent received it) |
| Location: function | Correct file and enclosing function |
| Location: file | Correct file |
| Fix | Hidden acceptance tests (the reported request now succeeds and the error still fires for genuinely invalid input) and a pristine copy of the visible suite both pass |
| Wall time | From process start to exit, including model latency |
| Tool calls | Distinct tool calls in the transcript |
| Tool calls before opening the target file | How many tool calls happened before the agent first read the throw site's file |
| Tokens | Input + output + cache creation + cache read, as reported by Claude Code's `result` event; output tokens separately |
| Cost | `total_cost_usd` as reported by Claude Code. Not meaningful on a subscription plan |

Also recorded per run: the agent's diff, whether existing tests were modified, Callsign CLI calls
and skill use (group C), whether `callsign check` still passes after the fix (group C), and
contamination flags (any tool call that references this repository, or the Callsign skill being
available outside group C).

`summary.md` reports each rate with a Wilson 95% confidence interval and each count as a median
with its interquartile range, plus a paired comparison per task (C minus A, C minus B, and C
minus B2 when run): the mean and median per-task difference and the number of tasks where C did
better, the same, or worse.

## Running it

Requirements: Node 22.12+, pnpm, git, and [Claude Code](https://docs.claude.com/en/docs/claude-code)
signed in. Run it on a machine or VM where it's acceptable for an agent to run shell commands
inside temporary directories: the agent is allowed `Bash` without prompts.

```bash
pnpm install && pnpm build
node benchmark/bench.mjs validate                     # no model; about a minute

# Pilot: 2 tasks x 4 groups x 1 repetition = 8 runs, on your subscription, sandboxed.
node benchmark/bench.mjs run --model claude-sonnet-5-5 --tasks T01,T15 --groups A,B,B2,C --reps 1 \
  --subscription-only --sandbox

# Full run: 30 tasks x 3 groups x 3 repetitions = 270 runs.
ANTHROPIC_API_KEY=... node benchmark/bench.mjs run --model claude-sonnet-5-5 --reps 3 --isolate-config

# With the unique-hand-written-codes control:
node benchmark/bench.mjs run --model claude-sonnet-5-5 --groups A,B,B2,C --reps 3 --isolate-config
```

Results go to `benchmark/results/<timestamp>-<agent>/`: `runs.jsonl` (one record per run,
including the exact prompt), `transcripts/` (full stream-json transcripts), `meta.json`, and
`summary.md`/`summary.json`. `node benchmark/bench.mjs report <dir>` rebuilds the summary.

Isolation and billing options:

- `--sandbox`: file tools may only read and write the workspace; `Bash` runs in Claude Code's OS
  sandbox with your home directory and this repository unreadable (the Node.js install stays
  readable so tests run); nothing may run outside the sandbox; anything that would need a
  permission prompt is denied. Workspaces are in the OS temp directory, outside your home.
  Claude Code's Bash sandbox runs on macOS, Linux and WSL2 only: on native Windows the file tools
  stay confined but shell commands are not sandboxed, so use WSL2 there.
- `--subscription-only`: removes `ANTHROPIC_API_KEY` and similar variables from the agent's
  environment so runs use your signed-in Claude subscription and nothing is billed to an API key.
  Turning off paid extra usage is an account setting the harness can't change; check it before
  running.
- A run that hits a usage or rate limit stops the whole benchmark; the remaining runs are not
  started. Runs that fail for infrastructure reasons (sign-in, API errors, limits, crashes) are
  listed separately and excluded from the results; a timeout counts as a failed attempt.

Useful options: `--tasks T01,T02`, `--groups A,C`, `--reps N`, `--seed N`, `--effort high`,
`--timeout-min 15`, `--concurrency 2`, `--keep-workspaces` (to inspect what the agent did),
`--claude-arg <arg>` (repeatable, passed through to `claude`).
`node benchmark/bench.mjs prepare --task T07 --group C --out /tmp/t07` builds a single
workspace and prompt so you can try a task by hand.

`--isolate-config` needs `ANTHROPIC_API_KEY` (or another credential that doesn't live in the
macOS keychain), because the empty config directory has no sign-in. Without it, your user-level
Claude Code configuration (global `CLAUDE.md`, user skills, plugins) may load into every run.
That affects all groups equally, but it should be noted in any published result.

The `oracle` agent (`--agent oracle`) applies the reference fix and writes the correct answer;
`noop` does nothing. They test the pipeline and should score 100% and 0%. Their summaries are
labelled as pipeline tests.

## Limitations

Read these before quoting a number.

- **The scenario favours codes by design.** The incident has no stack trace, log line or request
  payload, because that is the situation Callsign is built for. When an agent can reproduce the
  failure locally, it gets a stack trace and the code matters much less. Results apply to
  debugging from a production report, not to debugging in general.
- **The fixture and tasks were written by the people building Callsign.** The notes were written
  not to name files, functions or messages (a unit test enforces this), and every task was
  checked to be solvable from the code alone, but authorship bias can't be ruled out. Tasks
  written by someone else would make the result stronger.
- **The codebase is small.** About 700 lines in 14 files. A larger codebase has a larger search
  space, which would likely widen any gap between groups, but this benchmark doesn't show that.
- **B is one convention among several.** Category codes are common, but teams that maintain
  unique codes by hand are closer to B2. Report B2 if the comparison matters to the claim.
- **Finding the throw site isn't finding the root cause.** Location accuracy measures the first;
  the fix rate measures the second. For 9 tasks the bug is away from the throw site.
- **Hidden tests check behaviour, not quality.** Guard tests stop "fixes" that delete the check,
  but an agent can still special-case the scenario. Review a sample of diffs (`runs.jsonl`
  includes the changed files; use `--keep-workspaces` for full diffs).
- **One agent, one model.** Results are for the model and Claude Code version recorded in
  `summary.md`. Other agents need an adapter in `lib/agents.mjs`.
- **Nondeterminism.** Agents vary between runs. Use at least 3 repetitions and report the
  confidence intervals, not just the point estimates. With 30 tasks x 3 repetitions, each group
  has 90 runs.
- **Wall time is noisy.** It includes API latency and queueing. Tool calls and tokens are more
  stable measures of effort.
- **Group C has more material in the workspace** (registry, CLI, skill). That is the treatment
  being measured, but it means C's improvement can't be attributed to the code alone versus the
  tooling around it. Running C without the skill (delete `.claude/skills` in
  `lib/workspace.mjs`) would separate them.
