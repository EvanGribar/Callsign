# Benchmarks

Development tools for this repository. None is part of a published package, and none adds a
dependency to one.

| Benchmark | What it measures | Runs in CI |
| --- | --- | --- |
| [maintenance](maintenance/README.md) | Error-code lifecycle (new, copied, renamed, edited, removed errors, CI enforcement, parallel branches, release manifests), deterministic, no model | yes |
| [compat](compat/README.md) | Detection and identification on real open-source projects | yes (monthly workflow) |
| [runtime](runtime/README.md) | Runtime speed and size budgets | yes |
| [cli-scale](cli-scale/README.md) | CLI speed at 1k, 10k and 100k error locations | yes (smoke run) |
| [failures](failures/README.md) | Failure-site detection against labelled real code | no |

[1.0 readiness](results/v1-readiness-2026-12-26.md) records a run on 64 published packages, what it
found, and speed before and after the fixes.

`fixture/` is the small shop-service project the maintenance benchmark starts from.

## Archived: agent debugging pilots (completed, closed)

Does a Callsign error code make a coding agent better at debugging? Four pilots found no
difference between groups, and **no debugging benefit is claimed**. Debugging is not Callsign's
scope (see the project scope in the main README); these records are kept so the negative results
can be checked and reproduced. The experiment is closed. Running more agent benchmarks needs the
project owner's approval.

| Pilot | Report | Protocol |
| --- | --- | --- |
| Synthetic shop service, 8 runs (2026-12-07) | [results](results/pilot-2026-12-07.md), [grades](results/pilot-2026-12-07.grades.json) | this README's history |
| Harder synthetic tasks (2026-12-09) | [results](results/pilot-hard-2026-12-09.md) | `tasks/hard.mjs` |
| Synthetic incidents, 12 runs (2026-12-10) | [results](results/pilot-incident-2026-12-10.md) | [incident/PROTOCOL.md](incident/PROTOCOL.md) |
| Real application (Actual Budget), 12 runs (2026-12-10) | [results](results/pilot-realworld-2026-12-10.md), [per-run data](results/pilot-realworld-2026-12-10.runs.json) | [realworld/PROTOCOL.md](realworld/PROTOCOL.md), [screening](realworld/screening.md) |

The harness is frozen, not maintained: `bench.mjs`, `lib/`, `tasks/`, `hard/`, `incident/`,
`realworld/`, `variants/`. Its validation (`pnpm bench:validate`) needs no model but is not in CI.
Transcripts of the real-application pilot are in [`realworld/transcripts/`](realworld/transcripts/README.md).
