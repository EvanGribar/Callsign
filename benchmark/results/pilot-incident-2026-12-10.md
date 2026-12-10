# Debugging benchmark: incident pilot (2026-12-10)

Protocol: [`incident/PROTOCOL.md`](../incident/PROTOCOL.md), committed before any run (401ad62). Incidents I01 to I04, groups A (control), B (manual codes, harness group `M`) and C (Callsign), one run each: 12 runs. Sonnet subagents inside the Claude Code cloud session, subscription only, no API key. Workspaces from `bench.mjs prepare`, graded with `bench.mjs grade`. Deviations from `bench.mjs run`: no transcripts (so no exploration measure), the Callsign skill is not auto-loaded for subagents, runs started in parallel.

## Results

| Incident | Group | Root cause found | Fixed | Tool calls | Tokens | Seconds to diagnosis | Seconds to final answer |
|---|---|---|---|---|---|---|---|
| I01 | A | yes | yes | 7 | 63,368 | 10 | 16 |
| I01 | B | yes | yes | 9 | 67,077 | 13 | 18 |
| I01 | C | yes | yes | 8 | 62,882 | 10 | 15 |
| I02 | A | yes | yes | 5 | 62,092 | 8 | 8 |
| I02 | B | yes | yes | 6 | 61,680 | 9 | 9 |
| I02 | C | yes | yes | 5 | 61,798 | 4 | 7 |
| I03 | A | yes | yes | 5 | 61,308 | 9 | 9 |
| I03 | B | yes | yes | 5 | 60,571 | 7 | 7 |
| I03 | C | yes | yes | 5 | 60,913 | 6 | 6 |
| I04 (information-limited) | A | yes | yes | 6 | 65,383 | 14 | 14 |
| I04 (information-limited) | B | yes | yes | 5 | 60,935 | 5 | 5 |
| I04 (information-limited) | C | yes | yes | 5 | 60,892 | 7 | 7 |

No existing test was modified in any run. Times come from file timestamps relative to the agent's first command, so they include model latency and are coarse (a few seconds each). Tokens and tool calls are the subagent tool's totals.

## Gate check, as pre-registered

1. Instrument works: yes. All 12 workspaces validate without a model and all 12 runs produced gradable files.
2. Ceiling check: **triggered.** Group A resolved all three search-solvable incidents with the correct diagnosis, and A's median tool calls (5) and tokens (62,092) equal C's (5 and 61,798). These incidents are too easy to separate groups on this codebase.

## What this does and doesn't show

- It shows no difference between the groups, and it cannot show one: one run per cell, and every cell succeeded in seconds. It is not evidence for or against Callsign, and no debugging benefit is claimed.
- Misleading suspects (payment provider, email outage, partner certificate) did not mislead any agent. The log line with the error message was enough to search for.
- **The "information-limited" incident was not information-limited in practice.** I04 was built so that eleven handlers share one message and the report names no event type, expecting group A to guess. Group A instead read the handlers, noticed that one used an inline timestamp pattern unlike the shared one, and fixed it. The seeded bug is itself a visible code anomaly. A real information-limited test needs a bug that is not visible by reading the code (a data or configuration cause, or a regression only a runtime value reveals).
- Group B's catalog never mattered: no run opened `docs/error-codes.md` for anything the code itself didn't answer.

## Implication

The same conclusion as the first two pilots (2026-12-07, 2026-12-09), now with groups, logs and misleading reports added: on a codebase of about 1,200 lines, current agents find the failing site without a code. A full run here would measure noise, so none is proposed. A discriminating benchmark needs a different codebase, not more repetitions:

- a real, larger application (tens of thousands of lines, several services) with a pinned history, bugs injected or taken from real fixed issues, tests that run offline;
- incidents where the cause is not readable from the source alone (data, configuration, a downstream response), and where messages are generic or built at runtime;
- transcripts (`bench.mjs run`) so exploration can be measured.

No full run was started.
