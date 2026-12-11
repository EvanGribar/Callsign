# Debugging benchmark: real-application pilot (2026-12-10)

Protocol: [`realworld/PROTOCOL.md`](../realworld/PROTOCOL.md), committed before screening and before any run (amendments dated and listed there). Application: Actual Budget (about 385,000 lines of TypeScript). Four real historical bugs, one per failure type, chosen by a seeded order and stated screening rules ([`screening.md`](../realworld/screening.md)). Groups: A control, B manual codes (harness group `M`), C Callsign. Claude Code (sonnet, medium effort) in WSL with the Claude Code sandbox on, subscription only, full stream-json transcripts, git history removed from every workspace, the fix's regression test hidden. One run per cell: 12 runs. Per-run data: [`pilot-realworld-2026-12-10.runs.json`](pilot-realworld-2026-12-10.runs.json). Transcripts are on the machine that ran them and are not committed.

## Attempt 1 was discarded

A first attempt (7 runs) was invalid. The repository's own agent hooks fail closed without `jq`, which was not installed, so every shell command and most file writes were blocked in every run. It affected all groups equally and no agent had a fair attempt. Nothing from it is scored. The 12 runs below are a complete repeat after fixing the setup. This raised the planned count from 12 to 19 runs in total, which the project owner approved.

## Results

| Bug | Type | A control | B manual codes | C Callsign |
|---|---|---|---|---|
| RW1 | async processing | located, not resolved | located, not resolved | located, not resolved |
| RW2 | configuration | located, **resolved** | located, **resolved** | located, **resolved** |
| RW3 | downstream API | located, not resolved | located, not resolved | located, not resolved |
| RW4 | data/state | **not located**, not resolved | located, not resolved | located, not resolved |
| **Located** | | 3/4 | 4/4 | 4/4 |
| **Resolved** | | 1/4 | 1/4 | 1/4 |

Medians over the four bugs:

| | A | B | C |
|---|---|---|---|
| Seconds | 92 | 88 | 104 |
| Tool calls | 19.5 | 24.5 | 20 |
| Tokens (cache reads included) | 794k | 1,057k | 798k |
| Estimated list-price cost (the runs themselves used a subscription) | $0.32 | $0.34 | $0.31 |
| Files opened that the real fix did not touch | 4.5 | 6.5 | 4.5 |

No agent used the Callsign skill or CLI (0 calls in all 12 runs, including the 4 in group C).

## Against the pre-registered rules

- Pilot rule: group A did not solve all four as fast as C, so the "no benefit at this scale" branch does not apply literally. The other branch needs A to fail or need at least 25% more calls or tokens than C on at least two bugs. It did not: A and C resolved the same single bug, and C used more calls and tokens than A on RW4 (35 vs 29 calls, 1.76M vs 1.25M tokens) and about the same on the rest. The pilot is therefore **inconclusive, with no sign of an advantage for C**. Per the protocol no larger run is proposed.
- The success criteria for claiming a benefit (non-inferior outcomes and at least a 20% efficiency gain with an interval excluding zero) are not met and cannot be evaluated at one run per cell. **No debugging benefit is claimed.**

## What the data does and doesn't say

- **Located:** B and C located the right file in 4/4, A in 3/4. The one miss (RW4-A) fixed the client UI layer instead of the sync/post layer. This is one run, coarse (a file match), and RW4's packet carried a code in groups B and C and none in A. It is a hint, not a finding. In group C the agent grepped for the code in only 2 of the 4 runs (RW1-C, RW4-C), once each, and RW4-C was the slowest run in the set.
- **Resolved:** the same bug was resolved in all three groups (RW2, 9 to 12 tool calls, under a minute). The code in that packet was an OpenSSL error code present in every group. In the nine unresolved runs the agents mostly landed in the right file and wrote a plausible but different fix: RW1 batches requests but drops later responses or issues extra requests, RW3 accepts the desktop origin instead of rewriting it as the maintainers did, RW4 touched one of the two files. Hidden regression tests encode the maintainers' exact design, so "resolved" is strict, and some unresolved fixes may be reasonable alternatives. That limits what "resolved" can show and applies to every group alike.
- **Applicability finding:** only 4 of the 10 historical fixes examined during screening surfaced as an error a code could attach to. In this pilot, 3 of the 4 incident packets carried a code for groups B and C (RW1, RW2, RW4), and RW2's was an OpenSSL code present for all groups. Where the failure is a logic error, a library error or a log line with only a message (RW3), a code cannot help.
- **Integration assumption:** Callsign's runtime stores its code on the error object, and Actual's logger does not print it. The packets show it on a `code:` line, as a structured logger or error reporter would. That favours groups B and C. The Callsign skill was available but never used, so this pilot says nothing about the skill.
- **Side effect worth noting:** in groups B and C, the repository's formatter re-wrapped the injected `coded(...)`/`identify(...)` lines in several agent diffs (RW1-M, RW3-M, RW3-C, RW4-M). Injected instrumentation adds noise to real diffs in a repo with an autoformatter.

## Limits

One run per cell; four bugs; one application; one model and effort; incident packets use an authored symptom sentence plus log output from a repro, not the original reporter's text (the issue tracker was unreachable); "located" is graded at file level; group B is generous (complete, consistent codes); the agent's repo carries its own `AGENTS.md`/`CLAUDE.md` and hooks for every group.

## Conclusion

Three pilots on three different set-ups (synthetic shop service, synthetic incidents, a real 385k-line application) have now shown no measurable debugging advantage for Callsign, and this one shows none either. Callsign's value remains in the lifecycle claims measured elsewhere (maintenance, compatibility). The pre-registered position stands: no public claim of faster or more accurate debugging. A larger run is only worth proposing once Callsign codes reach where debugging actually starts, such as the Sentry integration, so that an incident arrives with the code attached by the tooling and not by an assumed logger.
