# Benchmarks

Development tools for this repository. None is part of a published package, and none adds a
dependency to one.

| Benchmark | What it measures | Runs in CI |
| --- | --- | --- |
| [maintenance](maintenance/README.md) | Error-code lifecycle (new, copied, renamed, edited, removed errors, CI enforcement, parallel branches, release manifests), deterministic, no model | yes |
| [compat](compat/README.md) | Detection and identification on real open-source projects | yes (nightly workflow) |
| [runtime](runtime/README.md) | Runtime speed and size budgets | yes |
| [cli-scale](cli-scale/README.md) | CLI speed at 1k, 10k and 100k error locations | yes (smoke run) |
| [failures](failures/README.md) | Failure-site detection against labelled real code | no |

`fixture/` is the small shop-service project the maintenance benchmark starts from.

## Archived: agent debugging pilots

Does a Callsign error code make a coding agent better at debugging a production error? Two pilots
(16 runs in total, 2026-12-07 and 2026-12-09) found no difference between groups: every run in
every group found the exact location and fixed the bug. They don't separate the groups, so they
are not evidence for or against Callsign, and no debugging claim is made from them.

- [`results/pilot-2026-12-07.md`](results/pilot-2026-12-07.md) and its [grades](results/pilot-2026-12-07.grades.json)
- [`results/pilot-hard-2026-12-09.md`](results/pilot-hard-2026-12-09.md)

The harness that produced them (`bench.mjs`, its task files and the "hard" suite) was removed from
the tree after the pilots; it is in git history at commit `710136a` and earlier. The newer
debugging protocol is in the project files, not in this repository.
