# CLI scale benchmark

**In short:** this measures how fast the `callsign` CLI is, and how much memory it uses, on projects
with 1,000, 10,000 and 100,000 error locations, as one project and as a monorepo. It needs no model,
no network and no extra dependency. It answers one question: do we need incremental scanning or a
cache? (Today: no. See "What the numbers say".)

## Run it

```sh
pnpm bench:cli-scale                                   # 1k, 10k, 100k locations; a few minutes
node benchmark/cli-scale/run.mjs --sizes 1000,10000    # choose sizes
node benchmark/cli-scale/run.mjs --write               # also save results/report.md and results.json
pnpm bench:cli-scale:check                             # what CI runs: tiny sizes, every step must work
```

## What it does

It writes a synthetic project to a temporary directory (deterministic, see `lib/generate.mjs`):
files of 10 locations each, 20 files per directory, a mix of `new Error`/`TypeError`/`RangeError`,
a class declared in the same file, a class imported from the directory's `errors.ts`,
`Promise.reject(new Error(...))`, and 5% locations Callsign cannot prove. It then runs the built
CLI, in a child process, through the steps of a real project's life: `scan`, the first `generate`
(assign every code), `check`, `generate` with nothing to do, `check --changed`, then edits 1% of the
files (a new throw plus a line added at the top, so every line number moves) and runs `check`,
`check --changed` and `generate` (reconcile). The monorepo variant splits the same number of
locations over 5, 10 and 100 workspace packages, each with its own namespace.

Memory is the peak resident set of the CLI process (`process.resourceUsage().maxRSS`, read by a
preloaded script), so no platform-specific tool is needed.

Timings and memory are machine-specific and are **never asserted in CI**; CI only checks that every
step runs on a tiny project. Compare rows within one report, not between machines.

## What the numbers say

Full tables: [`results/report.md`](results/report.md) (4-core x64 server, Node 22).

* **Scanning is linear**: about 100 to 150 µs per location. 1,000 locations take about 0.4 s
  (mostly process start), 9,500 take 1.2 s, 95,000 take 9 to 10 s.
* **`check` costs the same as `scan`** and `generate` with nothing to do costs about the same too.
  1% of files edited changes nothing measurable.
* **`check --changed` is not faster than `check`**, by design: it still analyses the whole project
  (it must, because a changed file can add a duplicate of a code elsewhere) and only filters what it reports.
* **Memory** grows with the project: about 220 MB at 9,500 locations, 1.3 GB at 95,000 in one project.
  A monorepo analyses one package at a time: 210 MB for `check` at 95,000 locations in 100 packages.
* **A bug the benchmark found:** the first `generate` copied the whole table of scanned files once
  per file it rewrote, so it was quadratic: 41 s and 4.3 GB at 95,000 locations. It now shares the
  table (21 to 25 s, 2.5 GB). Run it on its own for a project that large; the one-time assignment is
  the only step that is slower than a plain scan.

### Incremental scanning and caching: not justified

A cache would save at most the 1 to 10 seconds a CI run spends on `check`, only for projects far
larger than the compatibility suite's (Next.js has 1,303 throws and 1,077 identified sites). It would also add a place
where stale data can make `check` pass wrongly, which is the one failure Callsign must not have.
Revisit it if a real project reports `check` over about 30 seconds. Until then the cheaper
levers are enough: narrow `include`, use `exclude`, or split a monorepo into workspace packages.

On a machine with under 4 GB of memory, a single project of about 100,000 locations may need
`NODE_OPTIONS=--max-old-space-size=4096` for its first `generate`.
