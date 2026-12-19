# Runtime performance benchmark

**In short:** this measures what `@callsign/runtime` costs a running application: how much time
it adds when an error is created, thrown, handled by a framework adapter or sent to an
observability tool, and how many bytes it adds to a bundle. Comparable operations share a plain JavaScript baseline. Standalone helpers have no baseline. It needs no model, no network and no service, and
adds no dependency to the runtime (the bundler used to measure size is a development dependency of
this repository only).

See [the replication notes](../../BENCHMARKS.md#runtime) for per-round timings. Each
paired value is the median of round-by-round differences. Both throwing variants
share the throwing baseline. Only the full HTTP response is paired with Response
construction. Negative differences remain visible as an indication of noise.

## Run it

```sh
pnpm bench:runtime                         # full run, prints a report (about 30 seconds)
node benchmark/runtime/run.mjs --write     # also saves results/report.md and results/results.json
pnpm bench:runtime:check                   # what CI runs: size budgets, dependency-free, smoke run
```

## What it measures

| Group | Compares |
|---|---|
| Creating and throwing | `new Error` + throw + catch against `identify(new Error(...), code)` + throw + catch |
| Reading a code | `getErrorCode`, `isIdentified`, `findErrorCode` (own code, 2 causes deep, no code), `createIncidentId` |
| Problem responses (`/http`) | a hand-written `new Response(JSON.stringify(...))` against `toProblemDetails` and `problemResponse` |
| Framework error handlers | the smallest handler that sends a JSON 500 in Express, Hono and Fastify against `callsignErrorHandler` |
| Next.js | `withCallsign` against a plain handler, on the success path and the failure path; `exposeErrorCode`, `parseErrorDigest` |
| Observability | `pinoLogFormatter`, `errorAttributes`, `sentryIntegration().processEvent`, `recordSpanError` (against a fake span) |
| Bundle size | each import as a consumer's bundler would ship it: tree-shaken, minified, gzip and brotli |

The adapters run against minimal fake requests and responses, so the numbers cover Callsign's own
work and not the framework's. They are a lower bound on a real request, not an end-to-end figure.

## How it is made stable

* Each scenario is calibrated to run about 30 ms per round, then run for 21 rounds after warm-up;
  the report uses the **median**.
* A baseline and its Callsign twin run **interleaved**, round by round, so slow drift hits both.
* Results are folded into a sink so the engine cannot delete the work.
* Timings still vary between machines and between runs by several percent. Compare rows within one
  report; do not compare reports from different machines. Because shared CI runners are noisy,
  **timings are never asserted in CI.**

## What CI does assert (deterministic)

* The runtime has no `dependencies`, `peerDependencies` or `optionalDependencies`, and its built
  code imports only its own files.
* Every bundle size is within `budgets.json`. A budget is about 15% above the measured size; raise
  it deliberately, in the PR that grows the runtime.
* Every scenario executes (a smoke run with tiny rounds).

## Results

See [results/report.md](results/report.md) (generated; the machine is named in its header).
