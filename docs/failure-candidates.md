# Failure candidates

**In short:** Callsign gives codes to errors your program creates. Many real failures never become
an error: a `catch` block ignores a failed request, a response comes back not ok and the code
moves on, a route answers `500`. `callsign scan --failures` finds those places and tells you which
look like real failures and which are normal. It only reports. It changes no file, adds no code,
and never makes `check` fail. It is experimental: the output may change. A candidate gets a code only when you mark it with a
[failure annotation](failure-annotations.md); `scan --failures` never does.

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
| `catch-block` | A `catch` block or `.catch()` handler that ignores the failure (`empty`), continues with a default (`default-value`), or only logs it (`log-only`). A handler that returns a message (`return "Error adding item to cart"`, `return { error: "..." }`) is reported first only when it is in a **server action** (`"use server"`, in the file or the function), because a returned string alone does not show that a person sees it (evidence `returns-message`, confidence low or medium, reason says "not verified"). A validation-looking call (`parse`, `validate`, `check...`) lowers the priority but is not assumed to be an expected outcome; input probes such as `JSON.parse` stay expected. Catch blocks around a recognized dependency that wrap and rethrow, report to an error tracker (Sentry and similar), or show a user-facing error (`toast.error`, `setError`, …) are reported as `secondary`, `low`-confidence `surfaced` candidates; bare rethrows and other handled catches are not reported |
| `failed-http-request` (experimental) | `if (!res.ok)` (or `res.ok ? … : null`) on a response, answered with a default or by logging and continuing. A not-ok branch that throws, shows the user a message or returns a failure result is handled, so it is not reported |
| `server-5xx-response` | A server response with a literal 5xx status (`res.status(500)`, `NextResponse.json(…, { status: 503 })`, `new Response(…, { status: 502 })`, Hono `c.json(…, 500)`, Koa `ctx.status = 500`, Fastify `reply.code(500)`). 4xx responses are not reported |

Plain returned failure objects (`{ success: false }`, outside a server-action message return) are not
failure sites yet. For `failed-http-request`, a not-ok branch that shows a user-facing message or
returns a failure result is treated as handled and not reported; in `catch-block`, user-facing error
calls (`toast.error`, `setError`, …) around a recognized dependency are reported as `secondary`,
`low`-confidence `surfaced` candidates.

## How it decides

For a catch block, it looks at what the guarded code calls:

- **Probe or feature check** (`JSON.parse`, `new URL`, `localStorage`, `matchMedia`, clipboard,
  `document.fonts`, DNS lookups, …): expected outcome.
- **A recognized dependency** (`fetch`, `axios`, `prisma`/repositories, `redis`, `stripe`, queues,
  mail and webhook senders such as `sendWebhooks`, file storage, `fs`, subprocesses): failure candidate. A failure that is only logged gets
  medium confidence.
- **Parsing input and skipping what does not parse** (`new URL`, `JSON.parse`, … with nothing
  awaited, answered by `continue` or `return null`): expected outcome. Other calls are allowed only
  where they fill in an object or array being built.
- **An unrecognized call**: if it only logs, a candidate (a log helper named like `captureWebhookLog`,
  also inside `waitUntil`, and a stand-in `new Response("…")` with no status count as log and default); if it silently returns a default, an
  expected outcome with low confidence (usually a local parse or computation).
- **Cleanup calls** (`unlink`, `close`, `destroy`, …), **predicate functions** (`isX`, `hasX`,
  `supportsX` returning a default), **reads that fall back to a default** (`get`, `fetch`, `load`,
  `find`, … answered with `null` or `[]`: the data was usually optional), and **code with a comment
  documenting the fallback** ("best effort", "falls back", "returns null if it can't load"):
  expected outcome. A comment counts when it sits inside the handler, just above the code, or at the
  top of the file *and names the function*; a file header alone never exempts every catch block.
- A 5xx inside a **central error handler** or a **health or readiness endpoint**: expected outcome.
  A 5xx in a catch block says what failed.

Every site carries `reasons` in plain sentences, a `confidence`, the `guarded` call, and `evidence`
(logs the error, author comment). Evidence never changes the classification.

`// callsign-ignore` on the line above skips a site, as it does for error locations.

## Reading the output

```bash
callsign scan --failures              # candidates, with reasons
callsign scan --failures --secondary  # also list lower-priority candidates
callsign scan --failures --expected   # also list expected outcomes
callsign scan --failures --json       # adds a `failures` object to the scan output
```

The `failures` object has `summary` (`failureCandidates`, `secondaryCandidates` (of those, the lower-priority ones), `expectedOutcomes`, counts by pattern and
confidence, `catchBlocks` and how many `handledCatches`), `sites` and `problems`. Each site:
`file`, `line`, `column`, `symbol`, `pattern`, `handling`, `classification`
(`failure-candidate` or `expected-outcome`), `priority` (`primary` for swallowed failures,
`secondary` for failures that are surfaced, wrapped or reported rather than swallowed, and for
expected outcomes), `confidence` (`high`, `medium`, `low`), `dependency`,
`guarded`, `reasons`, `evidence`. Without `--failures`, `scan --json` is exactly what it was.
Test files, stories and type declarations are skipped.

## How accurate it is

It is a heuristic over the syntax tree: no type checker, no network, no AI. It is advisory: a
candidate is a prompt to look, never proof of an actionable failure. We measured it against code
from Outline, Immich, Dub, Excalidraw and Vercel Commerce. The labels were written by independent
model labelers who saw only the code (never the tool's output), not by people. The maintainer also
labeled 48 of the sites; they are not a software engineer, so those labels are low-confidence, kept only as
a caveated set and not used to measure or tune the tool (see the benchmark README). Rule changes were made against earlier samples. The figures below are
from the original 172-site holdout. **Two rules added on December 24 (parse-and-skip, and log helpers
with a stand-in response or a webhook sender) were written from sites in that holdout, so these
figures are no longer an independent measurement.** The last independent ones were 60.5% precision (26 of
43) and 65.0% recall; a new hold-out has not been drawn yet. See the [quality audit](../benchmark/failures/QUALITY.md) for a separate catch review.

| Measure (holdout, used by the latest rules) | Result |
| --- | --- |
| Catch-block candidates that labelers called real failures | **63.6%** (28 of 44), roughly ±15 points |
| ...by confidence | high 1 of 3, medium 26 of 39, low 1 of 2 (high and low have too few sites to say). Confidence does not yet predict precision |
| Reported expected outcomes that labelers agreed were expected | **90%** (53 of 59) |
| Swallowed failures among catch blocks the tool did not report | 6 of 58 (10%) |

The two other patterns had no unlabeled sites left to draw, so they come from the earlier samples,
under the current rules: **5xx responses 8 of 11** real, **failed HTTP requests 1 of 4**. Treat
failed-request detection as experimental: its candidates never rank above low confidence.

So about six in ten catch-block candidates are real. The usual wrong candidate is best-effort work
the author did not label as such (prefetches, optional metadata, cache reads). Each repository's scan
takes seconds (Outline, 2,037 files, about 2 s). Method, per-pattern and per-confidence tables, and
how to rerun: [`benchmark/failures`](../benchmark/failures/README.md).

## Precision and recall by dataset and pattern

All numbers come from the labeled sites in [`benchmark/failures`](../benchmark/failures/README.md)
(committed in `results/results.json` and `results/quality.json`, reproduced by `pnpm bench:failures`
and `node benchmark/failures/quality.mjs`). They describe labeled samples with unequal inclusion
probabilities, **not** whole repositories, so recall below means "of the labeled sites that were real
failures, how many the tool reported", never a population-wide recall. Labels are from independent
model labelers (the `human` set is one non-engineer's low-confidence opinion).

**By labeled set** (candidate = primary catch-block, 5xx or failed-request site reported as a
failure candidate; expected = site reported as an expected outcome):

| Set | Sites | Candidate precision / recall | Expected-outcome precision / recall | Use it for |
| --- | ---: | --- | --- | --- |
| `tuning` | 217 | 62.5% / 52.1% | 80.0% / 74.1% | Finding mistakes. Rules were tuned on it, so it is not evidence |
| `tuning-2` | 180 | 57.9% / 61.1% | 87.1% / 77.1% | Same: first hold-out, then used for tuning |
| `holdout` | 172 | 63.6% / 70.0% | 89.8% / 72.6% | Two rules were since written from its sites, so it is no longer independent |
| `human` | 48 | 70.0% / 53.8% | 21.4% / 50.0% | Transparency only: one non-engineer labeler, n=48 |
| `calibration`, `fresh` | 14 + 14 | 42.9% / 100%, 37.5% / 100% | 100% / 42.9%, 50.0% / 20.0% | The separate new catch review; far too small for a claim |

**By pattern** (candidate precision, real failures among reported primary candidates):

| Pattern | Result | How much to trust it |
| --- | --- | --- |
| `catch-block` | holdout 28 of 44 (63.6%); tuning 21 of 32; tuning-2 17 of 31 | The only pattern measured on a hold-out. Medium confidence is the bulk: 26 of 39 on it |
| `server-5xx-response` | tuning 4 of 7; tuning-2 4 of 4 (all `high` confidence) | Earlier samples only, none left to draw: about 8 of 11 combined |
| `failed-http-request` | tuning 0 of 1; tuning-2 1 of 3 | Experimental. Never above `low` confidence |

**By confidence** (holdout, `catch-block`): `high` 1 of 3, `medium` 26 of 39, `low` 1 of 2. The two
`high` misses are optional package-manager probes and server restart polling. `high` and `low` have
too few sites to say anything, and confidence does not yet predict precision.

**By repository** (what a default-configuration scan reports at the pinned commits; counts are
sites, not labeled samples):

| Repository | Files | Candidates | Secondary | Expected outcomes |
| --- | ---: | ---: | ---: | ---: |
| Outline | 2,037 | 109 | 15 | 167 |
| Immich (server) | 377 | 56 | 19 | 21 |
| Dub (web) | 1,463 | 103 | 61 | 88 |
| Excalidraw | 586 | 45 | 4 | 46 |
| Vercel Commerce | 66 | 4 | 1 | 0 |

### Patterns behind the false positives

Catalogued from the labeled sites. Each is a deterministic pattern, not a one-off.

- **Optional work that the author did not label.** Prefetches, optional metadata, cache reads and
  package-manager probes whose failure is fine. This is the usual wrong candidate, and a comment
  documenting the fallback is the only signal the tool can use.
- **Invalid input treated as a skip.** A utility that skips a malformed row with a parser of its own,
  which the tool does not recognize, still reads like a swallowed failure.
- **Polling and retry loops.** A failed attempt that the loop retries on purpose.

### Patterns behind the false negatives

Of 58 holdout catch blocks the tool did not report, 6 (10%) were labeled swallowed failures. They are
mostly handlers that log and return a fallback, or that lose the failure behind a `false` or `null`
return that looks like normal control flow. Returned
failure objects (`{ success: false }`) outside a server action are not detected at all.

### Reading the numbers

- About six in ten catch-block candidates are real failures; about nine in ten reported expected
  outcomes really are expected. A candidate is a prompt to look, never proof.
- Do not compare `tuning` numbers with `holdout` ones: rules were changed to fit `tuning`.
- A new rule or threshold needs a fresh hold-out from `sample.mjs` before any claim. Two to six
  sites per tier cannot justify a threshold change.

## What to do with a result

| Situation | Do this |
| --- | --- |
| It is a real failure a person or an on-call engineer should be able to name | Mark it with [`// callsign:failure`](failure-annotations.md) (or let `callsign annotate --plan` propose it and review the label). Add `[user-facing]` if a person is meant to see the code, `[internal]` if it is only for logs and tools |
| It is real work that is allowed to fail (prefetch, cache read, best-effort cleanup) | Leave it unmarked. Explain it with a comment that says it is best effort and names the function, so the tool classifies it as expected on the next scan |
| The site is never relevant (generated code, a probe, a test helper in a scanned folder) | Put `// callsign-ignore` on the line above, or exclude the file in `callsign.config.json`. This hides the site from `scan --failures` |
| The failure is a returned object (`{ success: false }`) or happens across files | Nothing is detected yet. Mark the line where the failure is noticed by hand if you want a code |
| The candidate is a wrong guess about a recognizable pattern | Do not work around it with an ignore comment: file a bug with the file and the code, so the rule can be fixed |

What stays **report-only**, always: everything `scan --failures` prints. It never writes a mark,
never creates a registry entry, never changes `schemaVersion`, and never makes `check` fail. Only an
explicit `callsign:failure` mark becomes a code, and `exposure: "strict"` only makes `check` fail when a mark shows an older, retired code of the same failure (see [configuration](configuration.md)). Expected outcomes never need a mark.

## Limits

- Detection reads one file at a time. It does not follow a function across files to learn whether
  the caller handles `null`.
- Dependencies are recognized by name (`prisma`, `redis`, `stripe`, …). A project that wraps them
  in its own names shows up as an unrecognized call.
- It cannot know that a failure is acceptable for your product. That is the reason nothing here is
  automatic.

## What comes next

A candidate can be given a permanent code with an explicit [failure annotation](failure-annotations.md):
a `// callsign:failure` comment that you or your agent writes. The detector never writes one, and
expected outcomes never need one. `check` does not require marks.
