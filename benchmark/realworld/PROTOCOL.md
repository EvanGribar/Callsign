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
