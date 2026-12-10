# Failure candidates

**In short:** Callsign gives codes to errors your program creates. Many real failures never become
an error: a `catch` block ignores a failed request, a response comes back not ok and the code
moves on, a route answers `500`. `callsign scan --failures` finds those places and tells you which
look like real failures and which are normal. It only reports. It changes no file, adds no code,
and never makes `check` fail. It is experimental: the output may change before failure sites can
get codes.

## Words used

- **Failure site**: a place in the code that notices something went wrong and carries on or
  answers with a failure. It is where a persistent identity would belong.
- **Failure candidate**: a failure site that looks like a real, actionable failure: a network call,
  database, queue, payment or similar dependency failed and the program moved on.
- **Expected outcome**: something that looks like a failure but is normal control flow: parsing
  input that may be invalid, checking a browser feature, a user cancelling, a health endpoint
  reporting unhealthy, a cleanup that failed harmlessly, a fallback the author documented. These
  need no code and no annotation.

## What it looks at

Three patterns, nothing else yet:

| Pattern | What it is |
| --- | --- |
| `catch-block` | A `catch` block or `.catch()` handler that ignores the failure (`empty`), continues with a default (`default-value`), or only logs it (`log-only`). Handlers that rethrow, report to an error tracker (Sentry and similar) or do real work with the error are not failure sites |
| `failed-http-request` | `if (!res.ok)` (or `res.ok ? … : null`) on a response, answered with a default or by logging and continuing. A not-ok branch that throws, shows the user a message or returns a failure result is handled, so it is not reported |
| `server-5xx-response` | A server response with a literal 5xx status (`res.status(500)`, `NextResponse.json(…, { status: 503 })`, `new Response(…, { status: 502 })`, Hono `c.json(…, 500)`, Koa `ctx.status = 500`, Fastify `reply.code(500)`). 4xx responses are not reported |

Returned failure objects (`{ success: false }`) and user-facing states (`toast.error`, `setError`)
are not failure sites yet. They are only noted as context: a not-ok branch that shows a message or
returns a failure result is treated as handled.

## How it decides

For a catch block, it looks at what the guarded code calls:

- **Probe or feature check** (`JSON.parse`, `new URL`, `localStorage`, `matchMedia`, clipboard,
  `document.fonts`, DNS lookups, …): expected outcome.
- **A recognized dependency** (`fetch`, `axios`, `prisma`/repositories, `redis`, `stripe`, queues,
  mail, file storage, `fs`, subprocesses): failure candidate. A failure that is only logged gets
  medium confidence.
- **An unrecognized call**: if it only logs, a candidate; if it silently returns a default, an
  expected outcome with low confidence (usually a local parse or computation).
- **Cleanup calls** (`unlink`, `close`, `destroy`, …), **predicate functions** (`isX`, `hasX`,
  `supportsX` returning a default), and **code with a comment documenting the fallback**
  ("best effort", "falls back", "ignore"): expected outcome.
- A 5xx inside a **central error handler** or a **health or readiness endpoint**: expected outcome.
  A 5xx in a catch block says what failed.

Every site carries `reasons` in plain sentences, a `confidence`, the `guarded` call, and `evidence`
(logs the error, author comment). Evidence never changes the classification.

`// callsign-ignore` on the line above skips a site, as it does for error locations.

## Reading the output

```bash
callsign scan --failures              # candidates, with reasons
callsign scan --failures --expected   # also list expected outcomes
callsign scan --failures --json       # adds a `failures` object to the scan output
```

The `failures` object has `summary` (`failureCandidates`, `expectedOutcomes`, counts by pattern and
confidence, `catchBlocks` and how many `handledCatches`), `sites` and `problems`. Each site:
`file`, `line`, `column`, `symbol`, `pattern`, `handling`, `classification`
(`failure-candidate` or `expected-outcome`), `confidence` (`high`, `medium`, `low`), `dependency`,
`guarded`, `reasons`, `evidence`. Without `--failures`, `scan --json` is exactly what it was.
Test files, stories and type declarations are skipped.

## How accurate it is

It is a heuristic over the syntax tree: no type checker, no network, no AI. We measured it against
code from Outline, Immich, Dub, Excalidraw and Vercel Commerce, with labels written by independent
model labelers who saw only the code (never the tool's output), not by people. The numbers below
are from a sample of 180 sites drawn after the rules were last changed (earlier tuning used a
separate sample of 217). Treat them as indicative; the margin is roughly ±15 points on the candidate
figure.

| Measure | Result |
| --- | --- |
| Reported candidates that labelers called real failures | **50%** (21 of 42). 5xx responses: 4 of 4. Catch blocks: 17 of 35. Not-ok responses: 0 of 3 |
| Reported expected outcomes that labelers agreed were expected | **87%** (46 of 53) |
| Failures labelers found in catch blocks the tool did not report | 12 of 85 unreported catch blocks (the rest were handled properly or expected) |

So a candidate is a prompt to look, not a verdict: about half are real. The main reason for a
wrong candidate is best-effort work that the author did not label as such (prefetches, optional
metadata, cache reads that fall back). Each repository's scan finishes in seconds (Outline, 2,037
files, about 4 s). Details and how to rerun: [`benchmark/failures`](../benchmark/failures/README.md).

## Limits

- Detection reads one file at a time. It does not follow a function across files to learn whether
  the caller handles `null`.
- Dependencies are recognized by name (`prisma`, `redis`, `stripe`, …). A project that wraps them
  in its own names shows up as an unrecognized call.
- It cannot know that a failure is acceptable for your product. That is the reason nothing here is
  automatic.

## What comes next

Failure sites cannot get codes yet. After reviewing real reports, the plan is an explicit,
reviewable annotation that gives a chosen site a code, with the registry design in
[Failure sites: registry design](failure-sites-design.md). Expected outcomes will never need an
annotation, and none of this will be required by `check` unless a project turns it on.
