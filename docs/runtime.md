# Runtime and frameworks

**In short:** `@callsign-dev/runtime` is the small library that ships with your app. It lets the app
read an error's code when the error happens, so you can show it on an error page, return it from an
API or write it to your logs. It never exposes internal details such as messages or stack traces
to users, and it never makes up a code for an error Callsign does not know.

The package has no dependencies, works in Node.js, browsers and edge runtimes, and ships both ES
module and CommonJS builds. It has eight entry points:

| Import from | For |
|---|---|
| `@callsign-dev/runtime` | Attaching and reading codes, and making incident ids |
| `@callsign-dev/runtime/http` | Safe error responses for any HTTP framework ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details) |
| `@callsign-dev/runtime/next` | Next.js App Router helpers |
| `@callsign-dev/runtime/next/client` | `readErrorReport`: read the code and incident id on a Next.js error page, with none of the server helpers |
| `@callsign-dev/runtime/express`, `/hono`, `/fastify` | One-line error handlers for Express, Hono and Fastify |
| `@callsign-dev/runtime/observability` | Putting codes into Sentry, OpenTelemetry, Pino and PostHog |

## Core API

```ts
import {
  identify,
  getErrorCode,
  findErrorCode,
  isIdentified,
  createIncidentId,
  attachIncidentId,
  getIncidentId,
  findIncidentId,
} from "@callsign-dev/runtime";
```

| Function | Returns | What it does |
|---|---|---|
| `identify(error, code)` | the same `error` | Attaches `code` (empty strings are ignored without locking the error). You rarely write this yourself: `callsign generate` inserts it. |
| `getErrorCode(error)` | `string \| undefined` | The code on this error object, or `undefined` |
| `findErrorCode(error, maxDepth = 10)` | `string \| undefined` | The code on this error, its `cause` chain, or `AggregateError.errors` (current error first, then `cause`, then `errors` in order). Use this at boundaries where errors get wrapped or aggregated. |
| `isIdentified(error)` | `boolean` | Whether the error itself carries a code |
| `createIncidentId(now?)` | `string` | A new 20-character, time-sortable id for one occurrence, such as `01M98Y1JXQXC2Y72EZ8C` |
| `attachIncidentId(error, incidentId)` | the same `error` | Attaches an occurrence `incidentId` under `Symbol.for("callsign.incident_id")` (first non-empty id wins; non-enumerable, never throws). Called automatically by HTTP adapters and Next.js helpers. |
| `getIncidentId(error)` | `string \| undefined` | The incident id attached directly to this error object, or `undefined` |
| `findIncidentId(error, maxDepth = 10)` | `string \| undefined` | The incident id on this error, its `cause` chain, or `AggregateError.errors`, falling back to parsing a valid `CODE:INCIDENT` `error.digest`. Never fabricates an id and never throws. |

```ts
try {
  await checkout(order);
} catch (err) {
  const code = findErrorCode(err);        // "APP-8F29C2A1", or undefined if unregistered
  const incidentId = createIncidentId();
  logger.error({ code, incidentId, err });
  showError(`Something went wrong. Error code: ${code ?? "unknown"} (incident ${incidentId})`);
}
```

Guarantees:

- **Never throws.** Every function is safe on any value, including `null`, strings, frozen
  objects, proxies with throwing traps, cyclic `cause` or `AggregateError.errors` references and
  throwing getters.
- **Never changes the error.** The code is stored under the non-enumerable symbol
  `Symbol.for("callsign.code")`. Type, message, stack, `cause` and `instanceof` are unchanged, and
  the code does not appear in `JSON.stringify(error)`.
- **First code wins; empty codes are ignored.** `identify(error, "")` is a no-op that leaves
  `isIdentified(error)` false and allows a later non-empty code to attach. Once an error carries a
  non-empty code, subsequent `identify()` calls keep the original.
- **Never invents a code.** Only a code stored directly on an error counts. An object that merely
  inherits from an identified error (through its prototype) is treated as unidentified.
- **Works across copies.** `Symbol.for` means two copies of the package in one app (for example
  in a monorepo) still see each other's codes.

## Any framework: problem details

```ts
import { toProblemDetails, problemResponse } from "@callsign-dev/runtime/http";

export async function handle(request: Request): Promise<Response> {
  try {
    return await route(request);
  } catch (err) {
    return problemResponse(toProblemDetails(err));
  }
}
```

The response is a `500` with content type `application/problem+json` and `cache-control: no-store`:

```json
{
  "type": "about:blank",
  "title": "Internal Server Error",
  "status": 500,
  "code": "APP-8F29C2A1",
  "incidentId": "01M98Y1JXQXC2Y72EZ8C"
}
```

`toProblemDetails(error, options?)` accepts:

| Option | Default | Meaning |
|---|---|---|
| `status` | `500` | HTTP status (400 to 599; anything else becomes 500) |
| `title` | the standard phrase for the status | Short, client-safe summary |
| `type` | `"about:blank"` | URI identifying the problem type |
| `detail` | none | Client-safe explanation. Never filled in from the error automatically. |
| `instance` | none | URI of this occurrence, such as the request path |
| `incidentId` | a new id | Use this id, or `false` to omit it |
| `extensions` | none | Extra fields. They cannot override `status`, `code` or `incidentId`. A member that cannot be serialized to JSON (a circular reference, a `BigInt`, a throwing `toJSON`) is left out of the response instead of failing it. |

`code` is present only when the error (or something in its `cause` chain) has a registered code.
Messages, stack traces and source locations are never included unless you pass them yourself.

`problemResponse(problem, { headers? })` turns the object into a standard `Response`, so it works in
any runtime or framework built on the Fetch API.

To give each error its own `type` URI and `instance`, see [RFC 9457 problem details](rfc9457.md).

## Next.js (App Router)

The Next.js helpers do not import `next`, so they do not tie you to a particular Next.js version.
The [demo app](../examples/nextjs-app) shows all of them working against a production build.

### Route handlers: `withCallsign`

```ts
// app/api/checkout/route.ts
import { withCallsign } from "@callsign-dev/runtime/next";

export const POST = withCallsign(async (request: Request) => {
  const charge = await processPayment(await request.json());
  return Response.json({ ok: true, charge });
});
```

When the handler throws, `withCallsign`:

1. lets Next.js control errors through (`redirect()`, `notFound()` and similar);
2. logs the error with its code and a new incident id (by default
   `console.error("[callsign] APP-8F29C2A1 incident=01M98…", error)`);
3. responds with problem details carrying the code, the incident id and the request path as
   `instance`. An error with an integer `status` or `statusCode` from 400 to 599 keeps that status
   (anything else becomes `500`), while messages and stack traces are never sent.

Options:

| Option | Meaning |
|---|---|
| `onError(error, { code, incidentId, request })` | Replace the default log, for example to send to your logger or error tracker. If it throws, the response is still sent. |
| `problem` | Problem options, or a function `(error, info) => options`, to override the status or add a client-safe `detail`. By default an error's integer `status` or `statusCode` (400 to 599) is kept, and anything else is `500`. If the function throws, the response falls back to the default. |
| `rethrow` | Called first with each error; throw to let Next.js handle it. Pass `unstable_rethrow` from `next/navigation` for exact parity with your Next.js version. |

```ts
export const POST = withCallsign(handler, {
  problem: (error) =>
    error instanceof PaymentDeclined ? { status: 402, title: "Payment declined" } : {},
});
```

### Error pages: the code reaches `error.tsx` and the default page

In production, Next.js replaces a server error's message with a generic one and gives the browser
only `error.digest`. It keeps a digest that is already set on the error. So Callsign sets one, and
the code reaches the error page without wrapping anything:

```ts
// anywhere on the server (Server Component, Server Action, lib code), written by `callsign generate`
import { identify } from "@callsign-dev/runtime/next";

throw identify(new Error("Payment failed"), "APP-8F29C2A1");
```

`generate` imports `identify` from `@callsign-dev/runtime/next` in projects that depend on `next`, and
from `@callsign-dev/runtime` elsewhere. Both are the same to Callsign: an existing project can change the
import by hand and no code changes. The Next.js `identify` also gives the error a `digest` of the form
`APP-8F29C2A1:01M98Y2GQ2WPANGBWVRS`: the **stable code**, then a **reference** that is new for every
error. It is a plain property, like the digest Next.js sets itself, so it appears in Next.js's own
error log line. An error that already has a digest is left alone.

What the page receives, measured on production builds of Next.js 14, 15 and 16
(`scripts/verify-next-boundaries.mjs`, run in CI):

| Where the error is thrown | Code reaches the page |
|---|---|
| Server Component, Server Action (form or `try/catch`), root layout (`global-error`) | Yes, when thrown with the Next.js `identify` |
| Next.js's default error page (no `error.tsx`) | Yes: it prints the digest, so the code appears with no UI work |
| A browser (client) component | Yes: the code is on the error object |
| Server error with no code | No code is made up: only Next.js's own hash |
| Server error thrown with the core `identify` (`@callsign-dev/runtime`) | **No**: Next.js reduces it to a hash. Use the Next.js entry |
| `notFound()`, `redirect()` | Untouched |

Next.js does not document a custom digest as a contract. If a future version stops respecting it,
the code degrades to Next.js's hash and nothing unsafe is shown; the CI job above would fail first.

**Showing it.** Callsign ships no page or component. Read the data and render it your way:

```tsx
// app/error.tsx
"use client";
import { readErrorReport } from "@callsign-dev/runtime/next/client";

export default function ErrorPage({ error }: { error: Error & { digest?: string } }) {
  const { code, incidentId } = readErrorReport(error); // each is null when there is none
  return <p>Something went wrong.{code && ` Error code ${code}${incidentId ? `, incident ${incidentId}` : ""}`}</p>;
}
```

`readErrorReport` never throws and never makes up a code. It returns `{ code, incidentId, reference, digest }`
(`reference` is a deprecated alias of `incidentId` with the same value) and puts Next.js's own hash in
`digest` when the error has no code. It is in a separate entry, `@callsign-dev/runtime/next/client`, that
imports none of the server helpers, so it adds about 0.5 kB gzipped to a client bundle. The
occurrence `incidentId` differs every time the failure happens; the code does not. The `digest` it
returns is an arbitrary string: it may be Next.js's hash or a value another library set, so treat it
as opaque and never display it as a trusted message. A code is only reported when it has the
Callsign format, and if the error's own code and the digest's code disagree, no `incidentId` is
returned. Sentry: with the real SDK the code tag and the `["callsign", code]` fingerprint are the
same across occurrences and the incident id is not in the grouping inputs (verified at SDK level in
the tests). How the Sentry backend groups events was not run.
`callsign exposure` lists your `error.tsx` and `global-error.tsx` files and notes the ones that never
read a code (a note, never a failure; reading is not showing).

**Errors wrapped in another error.** If a coded error is caught and re-thrown inside a new error, the
new error has no digest. Wrap the entry point with `withExposedErrorCode`, which finds the code in
the `cause` chain and sets the digest (`exposeErrorCode(error)` does it for a single error):

```tsx
const order = await withExposedErrorCode(() => getOrder(id));
```

Cost, measured: a throw with the core `identify` adds about 0.16 µs over a plain throw; the Next.js
`identify` adds about 1.1 µs, which is the cost of creating the reference
([runtime benchmark](../benchmark/runtime/README.md)).

### Logging every server error: `createOnRequestError`

```ts
// instrumentation.ts
import { createOnRequestError } from "@callsign-dev/runtime/next";

export const onRequestError = createOnRequestError();
```

Next.js calls this for every server error (route handlers, Server Components, Server Actions,
middleware). By default it logs `[callsign] APP-8F29C2A1 incident=01M98… POST /api/checkout`
alongside the `error` object for Callsign errors (falling back to `digest=…` for non-Callsign
hashes), which connects the incident id a user sees to the server log and stack trace. Pass your own
function to log elsewhere; it receives `{ code, incidentId, digest, path, method, routeType, error }`.
Control errors are ignored, and the hook never throws.

`isNextControlError(error)` is also exported, if you need the same check elsewhere. So is
`parseErrorDigest(digest)`, which splits a digest made by the Next.js `identify` into `{ code, incidentId }`
and returns `null` for any other, such as Next.js's own hash.

## Express, Hono and Fastify

**In short:** add one error handler to your server. When a request fails, the client gets a plain
error response with the error's code and an incident id, and nothing else: no message, no stack
trace, no file paths. Whoever gets the report runs `callsign inspect <code>` to find the source.

```ts
// Express (4 and 5): after your routes
import { callsignErrorHandler } from "@callsign-dev/runtime/express";
app.use(callsignErrorHandler());

// Hono (any runtime)
import { callsignErrorHandler } from "@callsign-dev/runtime/hono";
app.onError(callsignErrorHandler());

// Fastify
import { callsignErrorHandler } from "@callsign-dev/runtime/fastify";
fastify.setErrorHandler(callsignErrorHandler());
```

A failing request gets the same [problem response](#any-framework-problem-details) as everywhere
else, with the request path as `instance` (the query string is left out):

```json
{
  "type": "about:blank",
  "title": "Internal Server Error",
  "status": 500,
  "instance": "/checkout",
  "code": "BILLING-8F29C2A1",
  "incidentId": "01M98Y1JXQXC2Y72EZ8C"
}
```

The code works the same in a [monorepo](monorepos.md): each package's errors keep their own
namespace, so an API that calls a shared package returns that package's code.

How each handler behaves:

- **Status.** An error with a `status` or `statusCode` from 400 to 599 keeps it, as in each
  framework's own handler, so a bad JSON body is still a `400` and Fastify's validation errors are
  still `400`. Anything else is a `500`. The title is the standard phrase for the status.
- **Message.** Never sent, not even for `4xx` errors. To show a client-safe explanation, return a
  `detail` from the `problem` option (below).
- **Logging.** Each handled error is logged with its code and incident id, so the id a user reports
  finds the log line: `console.error("[callsign] BILLING-8F29C2A1 incident=...", error)`, or
  `request.log.error(...)` with `callsign.code` and `incidentId` fields under Fastify.
- **Express:** when the response has already started, the error is passed on to Express.
- **Hono:** an `HTTPException` without a code keeps the response it was thrown with, as in Hono's
  default handler, so `throw new HTTPException(401, { message: "Sign in first" })` is unchanged.

All three take the same options:

| Option | Default | Meaning |
|---|---|---|
| `onError(error, info)` | log as above | Called for every handled error before the response is sent. `info` has `code` (or `undefined`), `incidentId` and the framework's `request` (Express `req`, Hono context, Fastify `request`). |
| `problem` | none | [Problem options](#any-framework-problem-details), or a function `(error, info) => options`. Use it to set a status, a `type` or a client-safe `detail`. |

```ts
app.use(
  callsignErrorHandler({
    onError: (error, info) => logger.error({ err: error, "callsign.code": info.code, incidentId: info.incidentId }),
    problem: (error, info) =>
      error instanceof PaymentDeclined ? { status: 402, detail: "Your payment was declined." } : {},
  }),
);
```

A failing `onError` or `problem` never turns a handled error into a crash: the response falls back
to the default. The handlers do not import the frameworks, so they work with any version that has
these hooks.

## Monitoring tools: Sentry, OpenTelemetry, Pino and PostHog

**In short:** add one line to the monitoring setup you already have, and every production error carries
its stable `callsign.code` and, whenever an HTTP adapter, Next.js `identify()`/`exposeErrorCode()`,
or `attachIncidentId()` attached one, its per-occurrence `callsign.incident_id`. Whoever picks up a
customer report can search `callsign.incident_id:<id>` directly in Sentry or OpenTelemetry to jump to
the exact occurrence, and run `callsign inspect <code>` to open the exact file and line.

**Status:** Sentry and OpenTelemetry are actively supported integrations. The Pino and PostHog helpers are frozen: they keep working and are tested for compatibility, but get no new features.

```ts
import {
  sentryIntegration,
  callsignSpanProcessor,
  recordSpanError,
  pinoLogFormatter,
  errorAttributes,
  CODE_ATTRIBUTE,
  INCIDENT_ID_ATTRIBUTE,
} from "@callsign-dev/runtime/observability";
```

None of these import a vendor SDK, so Callsign adds no dependencies and works with whichever SDK
version you use. Each helper follows the `cause` chain and `AggregateError.errors` like
`findErrorCode` / `findIncidentId`, falls back to valid `CODE:INCIDENT` digests, never fabricates a
code or incident id when none exists, and never throws or drops an event.

| Tool | Setup | Where the code and incident id show up |
|---|---|---|
| Sentry (JavaScript SDK v8+) | `Sentry.init({ dsn, integrations: [sentryIntegration()] })` | Tags `callsign.code` and `callsign.incident_id` on events, searchable as `callsign.code:APP-8F29C2A1` and `callsign.incident_id:<id>` |
| OpenTelemetry | `spanProcessors: [callsignSpanProcessor(), ...]` (or `recordSpanError(span, err)` per catch) | Span attributes `callsign.code` and `callsign.incident_id` stamped automatically whenever `span.recordException(err)` is called |
| Pino | `pino({ formatters: { log: pinoLogFormatter() } })` | Top-level `"callsign.code"` and `"callsign.incident_id"` fields on lines that log an error (`logger.error(err, "...")`) |
| PostHog | `posthog.captureException(err, errorAttributes(err))` (browser), `client.captureException(err, { distinctId, properties: errorAttributes(err) })` (Node) | Properties `callsign.code` and `callsign.incident_id` on the `$exception` event |

### Sentry

```ts
import * as Sentry from "@sentry/node"; // or @sentry/nextjs, @sentry/react, ...
import { sentryIntegration } from "@callsign-dev/runtime/observability";

Sentry.init({ dsn: process.env.SENTRY_DSN, integrations: [sentryIntegration()] });
```

When an error carries an incident id (attached by Express/Hono/Fastify `callsignErrorHandler`,
Next.js `withCallsign`/`createOnRequestError`, `attachIncidentId`, or a Next.js `CODE:INCIDENT`
digest), `sentryIntegration()` tags both `callsign.code` and `callsign.incident_id` without
overwriting tags already on the event. When no adapter or digest created an incident id,
`callsign.incident_id` is omitted.

By default Sentry keeps grouping issues its own way. Pass `sentryIntegration({ groupByCode: true })`
to make each code exactly one issue (fingerprint `["callsign", code]`). This changes how existing
issues group, so turn it on deliberately. Events that already have a fingerprint keep it, and
`callsign.incident_id` is never added to the fingerprint.

### OpenTelemetry

Register `callsignSpanProcessor()` once at startup so every span that records an exception
automatically gets `callsign.code` and `callsign.incident_id` attributes — no per-catch
`recordSpanError` boilerplate required:

```ts
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { callsignSpanProcessor } from "@callsign-dev/runtime/observability";

const sdk = new NodeSDK({
  spanProcessors: [callsignSpanProcessor(), new BatchSpanProcessor(exporter)],
});
sdk.start();
```

If you prefer recording errors manually in a `catch` block, `recordSpanError(span, err)` sets both
`callsign.code` and `callsign.incident_id` (when available), calls `span.recordException(err)`, and
sets the span status to error:

```ts
import { trace } from "@opentelemetry/api";
import { recordSpanError } from "@callsign-dev/runtime/observability";

await trace.getTracer("checkout").startActiveSpan("charge", async (span) => {
  try {
    return await charge(order);
  } catch (err) {
    recordSpanError(span, err); // returns the code, or undefined
    throw err;
  } finally {
    span.end();
  }
});
```

Pass `{ setStatus: false }` to leave the span status alone. Use `errorAttributes(err)` anywhere else
you set attributes, such as `span.setAttributes(errorAttributes(err))` or an OpenTelemetry log record.

### Pino

```ts
import pino from "pino";
import { pinoLogFormatter } from "@callsign-dev/runtime/observability";

const logger = pino({ formatters: { log: pinoLogFormatter() } });
logger.error(err, "checkout failed");
// {"level":50,...,"callsign.code":"APP-8F29C2A1","err":{"type":"Error",...},"msg":"checkout failed"}
```

It reads Pino's error key (`err`). If you set Pino's `errorKey` option, pass the same name:
`pinoLogFormatter({ errorKey: "error" })`. If you already have a `formatters.log`, call both:
`log: (o) => mine(callsignLog(o))`.

### Winston and JSON loggers

Extract the code from the original error before a serializer copies its enumerable
properties. Object spread and JSON.stringify omit the non-enumerable code symbol.
Pass ordinary metadata to Winston or emit one structured line to a stream.

```ts
import { errorAttributes } from "@callsign-dev/runtime/observability";

const fields = { operation: "checkout", ...errorAttributes(err) };
logger.error("checkout failed", fields); // Winston with a JSON formatter
process.stderr.write(JSON.stringify({ level: "error", ...fields }) + "\n");
```

Pick one destination. Test the emitted JSON for the literal key `callsign.code`
using a coded error and an uncoded error. Keep customer data and raw request bodies
out of the metadata. For a large rollout, format the original files first, run
`callsign generate`, then format only changed files. Review wrapper changes separately
from line wrapping and run `callsign check` after formatting.

### PostHog and anything else

`errorAttributes(err)` returns `{ "callsign.code": "APP-8F29C2A1" }` (and `"callsign.incident_id"`
when an incident id is present) and `{}` otherwise, so it can be spread into any properties object:
PostHog, a custom logger, an analytics event. The constants `CODE_ATTRIBUTE` and
`INCIDENT_ID_ATTRIBUTE` hold `"callsign.code"` and `"callsign.incident_id"`.

### Failures that do not throw

**A comment alone sends nothing to Sentry.** `// callsign:failure` only gives the place a code. To get an
event in Sentry you add the `captureFailure` call yourself; it is runtime code in your app.

A place marked with [`// callsign:failure`](failure-annotations.md) has a code but no error to
carry it. Report it to Sentry with `captureFailure`, using the code `callsign generate` wrote into
the comment:

```ts
import * as Sentry from "@sentry/node";
import { captureFailure } from "@callsign-dev/runtime/observability";

try {
  await stripe.invoices.list();
} catch (err) {
  // callsign:failure APP-1A2B3C4D Invoice sync could not reach Stripe
  captureFailure(Sentry, "APP-1A2B3C4D", err);
  return [];
}
```

The event gets the tag `callsign.code` as usual, plus `callsign.type: failure-site`, so you can
tell it apart from a thrown error. Pass `{ groupByCode: true }` to make the code one issue, and
`{ level: "warning" }` to change the severity. Without an error argument it creates a plain
`Error` so Sentry has a stack trace. If the error you pass already has its own code, the event still carries the failure site's code (tag and, with `groupByCode`, grouping). A value that is not a Callsign code is ignored, and the
helper never throws. The code in the call is not checked against the registry at run time, so
copy it from the comment `callsign generate` wrote.

### From a monitoring alert back to the source

1. Open the Sentry issue (or trace, log line or PostHog event) and read `callsign.code`.
2. Run `callsign context APP-8F29C2A1 --json` in the repository. It gives the file, line,
   function, error class, the surrounding source, recent commits and, for an older release, where
   the code was then. With a saved telemetry event (Sentry, OpenTelemetry, PostHog or Pino), run
   `callsign context --event event.json --json` and Callsign reads the code and release itself.
3. `callsign inspect APP-8F29C2A1 --json` is the shorter lookup, and `--manifest <version>` adds the
   old-release location. See [CLI](cli.md#context).

The `callsign` agent skill tells coding agents to do this whenever they are handed a Sentry issue or
a log with a code in it.

## Performance

**In short:** tagging an error adds a median +787 ns (about +0.8 µs) on top of the roughly 4.9 µs
it takes JavaScript to create, throw and catch one (+301 ns without throwing), and typical imports
add 0.3 to 2.3 KB gzipped (0.3 KB for core `identify`/`getErrorCode`, 1.9 to 2.0 KB for framework
error handlers, 2.3 KB for `/next` `withCallsign`). The larger numbers below are what a handled
error costs inside an error handler, and errors are the rare path.

Measured with [`benchmark/runtime`](../benchmark/runtime/README.md) (`@callsign-dev/runtime` 0.6.0,
Node 24.13.0, 16-core win32 x64; absolute numbers differ by machine, re-run `pnpm bench:runtime`
to see yours):

| Operation | Cost |
|---|---:|
| `identify(new Error(...), code)` on top of `new Error(...)`, throw and catch | +787 ns (+301 ns without throw) |
| `getErrorCode` / `isIdentified` | 15.6 to 33.2 ns |
| `findErrorCode`, two `cause` levels deep | 142 ns |
| `createIncidentId()` | 655 ns |
| Express, Hono, Fastify `callsignErrorHandler`, one handled error | +2.14 to +2.33 µs more than a hand-written JSON 500 (Hono: +3.75 µs) |
| Sentry, Pino, OpenTelemetry helpers, one captured error | 68.6 to 77.9 ns |

| Import | Gzipped |
|---|---:|
| `identify`, `getErrorCode` | 0.3 KB |
| `/express`, `/hono` or `/fastify` handler | 1.9 to 2.0 KB |
| `/next` `withCallsign` | 2.3 KB |

Importing a name pulls in only that code (the package is `sideEffects: false`), and the package has
no dependencies. The full tables are in [`benchmark/runtime/results/report.md`](../benchmark/runtime/results/report.md).
