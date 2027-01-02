# Callsign benchmark results

[Release-to-release performance (Apple M5)](#release-to-release-performance-on-apple-m5)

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

## Release-to-release performance on Apple M5

At 95,000 provable error locations, paired runs of Callsign 1.1.0 used 49% less peak memory
than 0.1.0 for both `check` and a no-op `generate`. Median times fell from 3.97 s to 3.15 s
and from 4.51 s to 3.01 s, respectively. In the runtime, incident ID generation was 4.1×
as fast, while `identify` plus throw and catch stayed in the same range. The gzip size
for importing `identify` and `getErrorCode` increased from 291 to 310 bytes.

### Method

The comparison used one Mac with an Apple M5 (10 cores), 16 GB RAM, and Node.js 24.22.3.
It covered every release tag from `v0.1.0` through `v1.0.2` and an `origin/main` checkout
reporting version 1.1.0. The exact commit for that checkout was not recorded in the
retained summary.

- **Runtime speed:** 446 scenario measurements, each with 21 interleaved rounds using the
  [runtime benchmark method](benchmark/runtime/README.md).
- **Bundle size:** 184 bundles with the same bundler and import entries across versions.
- **CLI scale:** 63 suite runs at nominal fixture sizes of 1,000, 10,000, and 100,000 error
  locations, in single projects and in monorepos where supported. Extra comparisons alternated
  versions round by round on identical projects, with five rounds at 10,000 and three at 100,000.
  Peak memory is the CLI process's maximum resident set. See the [fixture and CLI benchmark](benchmark/cli-scale/README.md).

The compatibility, failure-detection, and maintenance benchmarks are outside this comparison.
Single runs at the largest size varied by up to about 30% in time. Use the paired medians for
comparisons. Peak memory was more stable. The timings apply to this machine and workload.
The temporary checkouts and raw per-round measurements were removed. The tables contain the
retained comparison figures.

### Runtime speed

Times are in nanoseconds per operation. A leading plus sign marks additional cost over the
corresponding baseline. Framework adapters use synthetic requests. A dash marks a version
before the adapter existed.

| Operation | 0.1.0 | 0.4.0 | 0.7.0 | 1.1.0 | Change to 1.1.0 |
|---|---:|---:|---:|---:|---|
| `identify` + throw + catch | +83 | +65 | +95 | +94 | About the same |
| `getErrorCode` | 9 | 10 | 10 | 10 | About the same |
| `findErrorCode` (own code) | 22 | 25 | 27 | 13 | 1.7× as fast |
| `createIncidentId` | 783 | 225 | 200 | 193 | 4.1× as fast |
| `toProblemDetails` | 798 | 249 | 231 | 218 | 3.7× as fast |
| `problemResponse` | 1,897 | 1,207 | 1,310 | 1,190 | 1.6× as fast |
| Express handler | — | 506 | 377 | 283 | 4.0× as fast as 0.3.0 |
| Hono handler | — | 1,364 | 1,376 | 1,173 | 1.8× as fast as 0.3.0 |
| Fastify handler | — | 515 | 383 | 288 | 4.0× as fast as 0.3.0 |
| `withCallsign` failure | +2,149 | +1,431 | +1,767 | +1,524 | 29% less overhead |
| `exposeErrorCode` | 1,435 | 899 | 1,134 | 1,042 | 27% less time |

Framework handlers first shipped in 0.3.0. The largest step in incident ID generation
landed in 0.4.0, which batched random bytes.

### Runtime size

The import rows report gzip bytes after bundling and minification. The whole-package
row reports the uncompressed size of the distributed ESM JavaScript files. Growth across
the releases includes new adapters, observability helpers, and safety checks.

| Import or distribution | 0.1.0 | 1.1.0 | Change |
|---|---:|---:|---:|
| `{ identify, getErrorCode }` | 291 | 310 | +7% |
| Core (`identify`, `getErrorCode`, `findErrorCode`, `isIdentified`, `createIncidentId`) | 590 | 726 | +23% |
| `/http` problem helpers | 1,005 | 1,538 | +53% |
| `/next { withCallsign }` | 1,556 | 2,588 | +66% |
| Whole package, ESM | 13,596 | 45,020 | +231% |

### CLI scale

#### 10,000 nominal locations, single project

| Step | 0.1.0 time / peak memory | 1.1.0 time / peak memory | Time change | Peak memory change |
|---|---:|---:|---:|---:|
| `scan` | 436 ms / 301 MB | 337 ms / 224 MB | −23% | −26% |
| `generate` first run | 836 ms / 468 MB | 738 ms / 308 MB | −12% | −34% |
| `check` | 463 ms / 316 MB | 360 ms / 199 MB | −22% | −37% |
| `generate` no-op | 476 ms / 324 MB | 368 ms / 206 MB | −23% | −36% |

#### 100,000 nominal locations, single project

This fixture had 95,000 provable error locations. Both paired tables report medians.

| Step | 0.1.0 time / peak memory | 1.1.0 time / peak memory | Time change | Peak memory change |
|---|---:|---:|---:|---:|
| `scan` | 4.49 s / 1,315 MB | 3.19 s / 1,072 MB | −29% | −19% |
| `check` | 3.97 s / 1,348 MB | 3.15 s / 691 MB | −20% | −49% |
| `generate` no-op | 4.51 s / 1,404 MB | 3.01 s / 722 MB | −33% | −49% |

The first `generate` writes source and registry files. These figures are single runs at
100,000 nominal locations. The observed change from 0.1.0 to 1.1.0 was 45% less time and
35% less peak memory.

| Version | First `generate` time | Peak memory |
|---|---:|---:|
| 0.1.0 | 12.03 s | 1,650 MB |
| 0.5.0 | 7.55 s | 2,128 MB |
| 0.7.0 | 6.90 s | 1,090 MB |
| 1.1.0 | 6.63 s | 1,077 MB |

The larger CLI gains landed in 0.5.0 (quadratic work in first `generate`),
0.7.0 (memory and shared scans), and 0.8.1 (hot-path cleanup). Times for 1.0.x and 1.1.0
were within run-to-run variation. [Quadratic fix (#62)](https://github.com/EvanGribar/Callsign/issues/62) ·
[Memory work (#178)](https://github.com/EvanGribar/Callsign/issues/178)

### Additional CLI comparisons

- `check --changed` first shipped in 0.2.0. At 10,000 nominal locations it went from
  539 ms / 327 MB in 0.2.0 to 421 ms / 204 MB in 1.1.0. The paired 1.1.0 result at
  100,000 nominal locations was 2.85 s / 692 MB.
- Monorepo scanning first shipped in 0.3.0. At 10,000 nominal locations, `check`
  went from 541 ms / 304 MB in 0.3.0 to 441 ms / 262 MB in 1.1.0.
