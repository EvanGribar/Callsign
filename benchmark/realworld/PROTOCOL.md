# Real-application debugging pilot: protocol addendum (written before screening or any run)

Pre-registered 2026-12-10. This extends [`../incident/PROTOCOL.md`](../incident/PROTOCOL.md). That protocol's groups,
measures, success criteria and honesty rules are unchanged, and this addendum does not change them. The earlier
pilot results stay as published, including the finding that they showed no difference.

## Why this exists

Three pilots on a small synthetic service hit a ceiling: every group solved everything. Making a
synthetic app harder until Callsign wins would be biased, so this pilot uses an existing application and
bugs that really happened, chosen by rules fixed in advance.

## Application and bugs

- **Application:** Actual Budget (`actualbudget/actual`), an established open-source TypeScript application: a sync server, a local-first data layer, bank-sync integrations (SimpleFIN, GoCardless, Pluggy, Akahu), a database with migrations, and a large test suite that runs offline. Chosen because it covers the failure types asked for. It was not chosen by looking at how Callsign handles it.
- **Bugs:** real fix commits from the project's history (2026-06-10 to 2026-12-05). The pool and categories are in `candidates.json`, committed before screening. One bug per category: async processing, configuration, downstream API, data/state inconsistency. In each category the first candidate in the seeded order (`select.mjs`) that passes screening is used. Screening rules: the fix's regression test fails on the parent commit and passes on the fix; it runs in under 3 minutes; and the linked issue or PR describes a failure that surfaces as an error (a thrown error, rejected promise, failed response or logged failure). Every skipped candidate is recorded with its reason. We do not look for bugs Callsign handles well.
- **No access to the solution:** the agent's workspace is the parent commit's files with **git history removed** (a fresh repository with one commit), the fix's regression test removed, and no network access to the project's repository or issue tracker. Agents never see the fix or its pull request.

## Incident packet (identical across groups except for the code)

1. The original GitHub issue text, verbatim, as filed (title and the reporter's first post). Maintainer replies and anything that links to the fix are removed.
2. The failure output the application produces when the bug triggers, with the stack trace when the failure is an exception, as a developer or on-call would see it in logs. Stack traces are included whenever the real failure produces one. No source maps are removed. Captured by running the failing scenario on the buggy code, not written by us.
3. Group C only: the Callsign code on the error, shown the way the runtime exposes it. Group B only: nothing extra in the packet; its codes are in the repository.

## Groups

A control: repository and normal tools. B manual codes: the same repository after a person-style best-effort pass that gives every thrown error a unique hand-written code and keeps a catalog, built mechanically with the same script as the incident pilot. C Callsign: Callsign set up on the repository (`callsign init` defaults, `generate`), CLI and agent skill available. The prompt never mentions Callsign or codes.

## Measures

As in the main protocol, with **two separate outcomes**:

- **Locating:** the diagnosis file names the file and function where the failure originates (the throw site or the first frame in application code), recorded before any code change.
- **Resolving:** the underlying cause is fixed. Graded by the project's own regression test (hidden from the agent) plus the project's existing tests in the touched package, and by whether the diff touches the same function as the real fix (reported, not required: other correct fixes exist).

Plus tokens, tool calls, files read, files read that the real fix did not touch, wall time, and the complete transcript of every run.

## Pilot budget (strict)

- At most **12 runs**: 4 bugs × 3 groups × 1 run. No reruns of an unsatisfactory result. A run that dies for infrastructure reasons may be repeated once and is reported as such.
- Model and effort fixed for all runs. Per-run cap: 25 minutes of wall time. Stop everything at a usage limit and report what finished.
- Subscription only: no API key and no extra usage.
- Complete transcripts require `claude -p` with stream-json output, which needs a signed-in Claude Code. The cloud container has none. If transcripts cannot be captured, the runs are not started and Evan is asked, rather than falling back silently to untranscribed subagents.

## Pilot interpretation (decided now)

One run per cell cannot establish a difference. The pilot decides only whether a larger run is worth proposing:

- If group A solves a bug as quickly as C (within 25% on tool calls and tokens) on **all four**, the real application also shows no benefit at this scale; the report says so and no larger run is proposed.
- If A fails or needs at least 25% more tool calls/tokens than C on **at least two** bugs, with C not worse than B, a larger run (more bugs, repetitions) is proposed to Evan, with the main protocol's success criteria unchanged.
- Anything in between is reported as inconclusive. We do not extend the pilot to chase a result.

Whatever happens, the report includes every run, the packets, and the screening log.

## Amendments made before any run (2026-12-10, after screening)

These replace the matching parts above. They were made because the project's issue tracker was not reachable from the
build environment and because the first packet design leaked test internals. No model run had happened.

- **Incident packet** = one authored symptom sentence or two (`bugs.json`, hedged, no files/functions/causes, written from the commit title and failing behavior) plus **what the application logs** when the failure occurs. The log text is not written by us: a small repro test (`repros/RW*.test.ts`) drives the real application code on the buggy workspace and prints the error, its stack frames in application code, and anything the code itself logs. Test-runner frames are removed. Repro tests only trigger the failure; they assert nothing about the fix.
- **Where a code appears:** the code is printed on a `code:` line when the thrown error object carries one, as a structured logger or error reporter that includes the identifier would print it. Applies to groups B and C equally. Actual's own logger does not print it today; that is an integration assumption favouring B and C. It is stated in the report. Where the error is raised by a library or the code logs only a message (RW2, RW3), no group sees a code.
- **Locating** is graded as: the diagnosis names a file that the real fix changed. This is coarse (it rewards finding the right file, not the right line) and is applied identically to all groups.
- **Resolving** is graded by the project's own regression tests, replaced by the fix's versions of those test files (hidden from the agent), plus whether the diff touches the same files as the real fix (reported only).
- **Hidden-test accommodation:** RW2's hidden test imports `parseHTTPSConfig`, which the fix exports. The seeded workspace exports it already (one word, no behavior change).
- **Group B** is built mechanically from Callsign's own scan: every thrown error that Callsign identifies in group C gets a unique, message-derived hand-style code through a `coded()` helper, plus `docs/error-codes.md`. That is generous to B (complete coverage, no typos).
- **Run setup:** workspaces are outside the Callsign repository and the home directory, with the Claude Code sandbox on, subscription only, no network for the agent beyond the model API. The repository's own `AGENTS.md` and `CLAUDE.md` are left in place for every group.

## Pilot attempt 1 was invalidated by a setup defect (2026-12-10)

The first 7 runs are discarded, not scored. Actual's own `.claude` hooks (a git guard on Bash, a check on new files) fail closed when `jq` is missing, and `jq` was not installed in the WSL machine. Every Bash call was blocked in every run, and Write was blocked in six of seven. Agents located causes with Read and Grep, tried to write the diagnosis, were blocked and stopped. The one run that edited code (RW2-M) did so with Edit, which is not hooked. The runs are kept in the record (`results/`) with this reason. The same setup fault affected all groups equally, but the agents never had a fair attempt, which is the infrastructure-failure case this protocol already allows to repeat. The repeat is a full 12 runs with the same plan after installing `jq`. `validate` now fails if `jq`, `git` or `openssl` is missing, and the transcript contamination check was narrowed to the hidden directories (it flagged every run because the workspace path started with the root path).
