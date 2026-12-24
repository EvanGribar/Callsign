# Callsign benchmark results

## Error-code lifecycle

Across 11 scripted changes and three releases of a 32-location shop API, Callsign
and a hand-maintained catalog with registry CI both finished with zero drift.
The catalog required 25 manual edits. Callsign required no manual code or catalog
edits, six generated source-file writes and 28 maintenance commands, including a
duplicate fix. Both started fully instrumented. A simpler lint required 18 manual
edits and left seven stale entries. It shipped zero duplicates, one changed code
and one reuse. Without checks the script recorded 11 edits, 11 drift problems,
four duplicate code/release pairs and one reuse.

Run `pnpm bench:maintenance:check` to replay and compare the [raw event history](benchmark/maintenance/results/results.json).
See [definitions, initial setup and developer assumptions](benchmark/maintenance/README.md),
[fixture](benchmark/fixture), [lint](benchmark/maintenance/baseline/check-error-codes.mjs)
and [registry CI](benchmark/maintenance/lib/profiles.mjs). These results describe
the scripted repairs. They do not estimate production effort or debugging speed.

## Reproduction environment

The product build is Callsign 0.6.0 at f46f37609cced66d192063106bc65c889f3af367.
Use this revision of the benchmark scripts with the [frozen lockfile](pnpm-lock.yaml),
including Babel parser 8.1.7 and Rolldown 1.5.0. The two companion harness revisions
below contain the Windows-specific changes and use the same product sources.
Start each clean checkout with `pnpm install --frozen-lockfile` and `pnpm build`.
Windows 11 Pro 10.0.26300 x64, Ryzen 7 PRO 8840HS, 16 logical CPUs, 59.7 GiB usable
RAM, Node 24.13.0, pnpm 10.28.0. Other development tasks ran concurrently. Treat
wall times as observations on a shared machine. Corpus setup fetches pinned
sources and upstream packages. The lifecycle replay needs no network or inference.

## Runtime

[First run](benchmark/runtime/results/report.md) and [scenario samples](benchmark/runtime/results/results.json).
Each operation calibrates its iteration count from 64 toward 30 ms, warms up for
three rounds, then runs 21 rounds interleaved with the other scenarios. Each pair
subtracts the baseline time per operation in that round. The median additional
time for identifying a new Error, throwing and catching it was 787, 698 and
740 ns in three processes. Negative rounds were 5, 4 and 0 of 21. Short timings
can fall below the measurement noise. Individual samples include iteration counts,
and the first run also reports quartiles. Adapters use synthetic request objects.

Run `node benchmark/runtime/run.mjs --rows run1.json` three times with distinct
output names. Compare [run 1](benchmark/runtime/results/windows-1.json),
[run 2](benchmark/runtime/results/windows-2.json) and [run 3](benchmark/runtime/results/windows-3.json).
[Entry points](benchmark/runtime/lib/sizes.mjs) use tree-shaken browser ESM,
Rolldown minification and Node gzip level 9. Importing identify and getErrorCode
together measured 496 bytes minified and 308 bytes gzipped.

## CLI scale

At [4498a98](https://github.com/EvanGribar/Callsign/tree/4498a985a32877a2a6bb4c6c09dccb312d28e929/benchmark/cli-scale)
run `pnpm bench:cli-scale --sizes 100000 --write`. Each project had 10,000 files
and 95,000 actual locations. One cold assignment took 68.4 s and peaked at 2,434
MiB for the single project, versus 26.1 s and 598 MiB for 100 packages. Full
checks took 40.9 s and 11.9 s at 1,483 and 261 MiB. Each step ran once in a
fresh CLI process, including startup. The harness reads process.resourceUsage().maxRSS
at exit and divides KiB by 1024. It excludes the harness and other processes.
[Raw steps](https://github.com/EvanGribar/Callsign/blob/4498a985a32877a2a6bb4c6c09dccb312d28e929/benchmark/cli-scale/results/windows-100k.json)
use repository-local line ending settings, streamed Git warnings and retried cleanup.

## Compatibility

At [7f401c9](https://github.com/EvanGribar/Callsign/tree/7f401c9666e13d88057ef317c3e1602a0fcd5eab/benchmark/compat)
run `pnpm bench:compat` and `pnpm bench:compat --crlf`. All 366 changed files
round-tripped in each run. Covered throws were 1034/1303 Next.js, 15/15 Express,
129/162 Hono, 89/92 Fastify and 122/131 Zod. The [pins](benchmark/compat/repos.json)
and [before/after results](https://github.com/EvanGribar/Callsign/blob/7f401c9666e13d88057ef317c3e1602a0fcd5eab/benchmark/compat/results/windows.json)
distinguish sites from throws. The LF suites had no new named failures. Hono and
Zod retained 18 and 11 baseline failures. Next.js coverage was limited to 56 route
validation tests. No full-build or general behavioral equivalence claim follows.

## Failure detection

The [labeled evaluation](benchmark/failures/QUALITY.md) found 60.5% precision and
65.0% recall for primary candidates in the original holdout, the last independent
figures. Later rules were written from some of its sites, where it now reads 63.6%
and 70.0%. Expected-outcome precision is 89.8% there and 15.4% in the overlapping
human review. In the new
14-site holdout only 3 of 8 candidates were judged actionable. Review each
annotation before applying it. These convenience samples do not estimate repository-wide accuracy.

The [archived agent pilots](benchmark/README.md) were inconclusive. No agent was
timed debugging in this study. Detection labels include model judgments, while
the measured classifier and scoring code make no model calls.
