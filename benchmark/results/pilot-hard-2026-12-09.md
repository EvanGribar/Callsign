# Agent benchmark: hard-suite pilot (2026-12-09)

Tasks H01 (partner webhook, 11 sites share one message) and H05 (volume pricing that exists twice after a rewrite), groups A, B, B2 and C, one run each: 8 runs.

## How it was run

Same method as the [first pilot](pilot-2026-12-07.md): one fresh Sonnet subagent per run inside the Claude Code cloud session (subscription only, no API key, no sandbox), workspaces built by `bench.mjs prepare` in neutral temp paths, answers graded by the harness's own `gradeRun` (`bench.mjs grade`). Differences from `bench.mjs run`: no stream-json transcript, so Callsign CLI/skill use isn't measurable, and the Callsign skill in the C workspace is not auto-loaded for subagents. Tool-use counts and tokens are the subagent tool's figures.

## Results

| Run | Exact location | Fixed | Tool uses | Tokens |
|---|---|---|---|---|
| H01-A | yes | yes | 3 | 51,880 |
| H01-B | yes | yes | 3 | 53,106 |
| H01-B2 | yes | yes | 4 | 50,726 |
| H01-C | yes | yes | 5 | 52,611 |
| H05-A | yes | yes | 6 | 53,185 |
| H05-B | yes | yes | 5 | 50,983 |
| H05-B2 | yes | yes | 4 | 50,733 |
| H05-C | yes | yes | 5 | 51,598 |

No existing tests modified; `callsign check` still passed in both C runs.

## What it shows

- The harness and the hard suite work end to end (24 task x group workspaces validate without a model).
- **The hard suite still has a ceiling effect.** 8 of 8 runs found the exact line and fixed it, group A included, in 3 to 6 tool calls. The differences in effort are within what one run per cell can't distinguish. A full run on these tasks would mostly measure noise.
- Why: even with 11 identical messages, the support note still names the business event ("freight partner", "timestamps with milliseconds", "very large order"), and the fixture is about 1,000 lines. An agent greps for the event type or the 500 limit and lands on the site. Removing the code from the response didn't remove the clue.

## Implication

Making tasks that separate the groups needs the code to be the *only* usable clue: a larger codebase (thousands of lines, several services), notes that don't describe the business event, or logs that carry only the code. That is a redesign of the scenario, not more of the same, and it makes the benchmark less like a real support note. I stopped at the pilot as agreed. No full run was started.
