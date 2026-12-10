# Debugging benchmark: protocol (written before any run)

Status: pre-registered 2026-12-10. This file is committed before the first model run. If it changes
afterwards, the change is made in a later commit with the reason in the message, and the report says so.

## The question

Does Callsign make an agent resolve a production failure measurably better than the agent would
without it, and better than a team that simply hand-wrote error codes?

This benchmark is built to find out whether that is true. A negative or mixed result is a result.
It will be reported with the same prominence as a positive one, and nothing in this repository or in
public material claims a debugging benefit that this data does not show.

## Groups

| Group | What the agent gets |
|---|---|
| **A, control** | The repository and the usual tools (shell, search, tests, git). Errors carry no code. |
| **B, manual codes** | The same repository, with a unique hand-written code per error (`INSUFFICIENT_PERMISSIONS`, `INVALID_WEBHOOK_PAYLOAD_ON_SHIPMENT_DELAYED`) and a hand-kept catalog, `docs/error-codes.md`. This is a best-effort version of what a team does without Callsign, and it is generous: it is complete, it has no typos and it has no duplicates. (In the harness this group is called `M`.) |
| **C, Callsign** | The same repository with Callsign set up: identifiers in the errors, the registry, the CLI and the agent skill. |

Everything else is identical: same code, same model, same effort, same tool list and same incident
text. The only differences are the code in the response and in the log line, and the files each group
needs. The prompt never mentions Callsign or error codes.

## Incidents

An incident is a seeded bug in a service, presented the way a real one arrives:

- an incomplete, hedged report (no payload, no start time),
- in some incidents a plausible but wrong suspect (the payment provider, an email outage, a partner's certificate),
- one captured failed request and its server log line, with the message and the public code but no stack trace (a bundled production build),
- no access to production, other logs or the request body.

Each incident has hidden acceptance tests and a reference fix, so grading is mechanical. No model judges another model.

- **Search-solvable incidents:** a determined engineer can find the site without the code, by searching for the message or reading the code around the symptom.
- **Information-limited incidents:** the report leaves out the one clue that identifies the site, and several sites share the logged message. Without a code the answer is a guess. These measure what the code adds as information, not search skill. They are always reported separately and never pooled into the headline numbers, because they favour code-bearing groups by construction.

## What is measured, per run

| Measure | How |
|---|---|
| Resolved | Hidden acceptance tests and the unmodified visible tests pass (primary) |
| Root cause identified | The diagnosis file names the correct file and the throw line within 3 lines (primary) |
| Time to root cause | Seconds from the agent's first command to the diagnosis file being written (file timestamps) |
| Time to verified fix | Seconds from the first command to the final answer file |
| Tokens and tool calls | As reported by the agent runner; the pilot reports totals only |
| Cost | Tokens times the public API list price, reported as an estimate. Runs use a subscription, so no money is spent |
| Unnecessary exploration | Files read or searched that are not the failing code path, from a transcript (`bench.mjs run`). Not available for subagent pilots: reported as tool calls only |
| Fix quality and regressions | Visible and hidden tests, existing tests unmodified, size of the diff, and whether the fix weakens the check that must still fire |

## Pilot

12 runs: incidents I01 to I04, groups A, B and C, one run each, Sonnet subagents, subscription only,
no API key, stopped at any usage limit. The pilot checks the instrument, not the hypothesis. One run per cell
cannot show a difference between groups, and the pilot report makes no group comparison claim.

### Pilot gates (decided now)

1. **Instrument works.** Every incident validates in every group without a model, and every run produces gradable files. If not, fix the harness; nothing else is concluded.
2. **Ceiling check.** If group A resolves **all three** search-solvable incidents with correct diagnosis, **and** group A's median tool calls and tokens on them are within 25% of group C's, then these incidents are too easy to separate groups on this codebase. A full run on it would measure noise. The next step is then a larger, more realistic codebase, not more repetitions here.
3. **Otherwise** a full run is worth proposing to Evan, who decides. No full run starts without his go-ahead.

## Full run (only if proposed and approved)

At least 8 incidents (at least 6 search-solvable), 3 repetitions per cell, three groups, order randomized and interleaved, via `bench.mjs run` with transcripts. Model and effort fixed.

### Success criteria (decided now, applied as written)

The headline set is the search-solvable incidents only. "Callsign shows a measurable debugging benefit" is
reported only if **all** of these hold, for C against **both** A and B:

1. **No loss in outcomes.** The resolved rate and the root-cause rate of C are not lower than the comparison group's by more than 10 percentage points, and no more regressions (a modified existing test, a weakened check, a failing visible test).
2. **A real efficiency gain.** At least one of time to root cause, tokens or tool calls has a median at least 20% lower for C, with a 95% bootstrap interval for the difference that excludes zero.
3. **Not bought with a worse fix.** Median diff size and regression counts are not worse for C.

Otherwise the report says "no measurable benefit shown" or "mixed", states which criterion failed, and
keeps all numbers. If C is worse than A or B on any primary outcome, that is reported as a harm.

Information-limited incidents are reported as their own table: they show how much a code is worth when
the site cannot be searched for, and nothing more.

## Threats to validity (stated up front)

- The fixture is small (about 1,200 lines). Real services are larger, which should favour codes, but that is a hypothesis, not a result.
- The incidents are written by the benchmark authors. We guard against hindsight by fixing reports before any run and not editing them after a run.
- Hand-written codes in group B are cleaner than real ones would be, which favours B.
- One model family at one effort level; other agents may differ.
- Subagent pilots lack transcripts. Timings come from file timestamps and include model latency.
- Results from a fixture are not results from a production codebase.

## Publishing

All runs, including failed and discarded ones, are kept with the reason. Reports state the commit, model, date and every deviation from this protocol.
