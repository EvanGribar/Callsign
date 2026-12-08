# Runtime and frameworks

**In short:** `@callsign/runtime` is the small library that ships with your app. It lets the app
read an error's code when the error happens, so you can show it on an error page, return it from an
API or write it to your logs. It never exposes internal details such as messages or stack traces
to users, and it never makes up a code for an error Callsign does not know.

The package has no dependencies, works in Node.js, browsers and edge runtimes, and ships both ES
module and CommonJS builds. It has three entry points:

| Import from | For |
|---|---|
| `@callsign/runtime` | Attaching and reading codes, and making incident ids |
| `@callsign/runtime/http` | Safe error responses for any HTTP framework ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details) |
| `@callsign/runtime/next` | Next.js App Router helpers |

## Core API

```ts
import { identify, getErrorCode, findErrorCode, isIdentified, createIncidentId } from "@callsign/runtime";
```

| Function | Returns | What it does |
|---|---|---|
| `identify(error, code)` | the same `error` | Attaches `code`. You rarely write this yourself: `callsign generate` inserts it. |
| `getErrorCode(error)` | `string \| undefined` | The code on this error object, or `undefined` |
| `findErrorCode(error, maxDepth = 10)` | `string \| undefined` | The code on this error or the nearest one in its `cause` chain. Use this at boundaries where errors get wrapped. |
| `isIdentified(error)` | `boolean` | Whether the error itself carries a code |
| `createIncidentId(now?)` | `string` | A new 20-character, time-sortable id for one occurrence, such as `01M98Y1JXQXC2Y72EZ8C` |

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
  objects, proxies with throwing traps, cyclic `cause` chains and throwing getters.
- **Never changes the error.** The code is stored under the non-enumerable symbol
  `Symbol.for("callsign.code")`. Type, message, stack, `cause` and `instanceof` are unchanged, and
  the code does not appear in `JSON.stringify(error)`.
- **First code wins.** `identify()` on an error that already has a code keeps the original.
- **Never invents a code.** Only a code stored directly on an error counts. An object that merely
  inherits from an identified error (through its prototype) is treated as unidentified.
- **Works across copies.** `Symbol.for` means two copies of the package in one app (for example
  in a monorepo) still see each other's codes.

## Any framework: problem details

```ts
import { toProblemDetails, problemResponse } from "@callsign/runtime/http";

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
| `extensions` | none | Extra fields. They cannot override `status`, `code` or `incidentId`. |

`code` is present only when the error (or something in its `cause` chain) has a registered code.
Messages, stack traces and source locations are never included unless you pass them yourself.

`problemResponse(problem, { headers? })` turns the object into a standard `Response`, so it works in
any runtime or framework built on the Fetch API.

## Next.js (App Router)

The Next.js helpers do not import `next`, so they do not tie you to a particular Next.js version.
The [demo app](../examples/nextjs-app) shows all of them working against a production build.

### Route handlers: `withCallsign`

```ts
// app/api/checkout/route.ts
import { withCallsign } from "@callsign/runtime/next";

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
   `instance`.

Options:

| Option | Meaning |
|---|---|
| `onError(error, { code, incidentId, request })` | Replace the default log, for example to send to your logger or error tracker. If it throws, the response is still sent. |
| `problem` | Problem options, or a function `(error, info) => options`, to map known errors to 4xx statuses. If the function throws, the response falls back to a 500. |
| `rethrow` | Called first with each error; throw to let Next.js handle it. Pass `unstable_rethrow` from `next/navigation` for exact parity with your Next.js version. |

```ts
export const POST = withCallsign(handler, {
  problem: (error) =>
    error instanceof PaymentDeclined ? { status: 402, title: "Payment declined" } : {},
});
```

### Pages and Server Components: `withExposedErrorCode` and `parseErrorDigest`

In production, Next.js hides server error messages from the browser and gives `error.tsx` only an
opaque `digest`. `withExposedErrorCode` puts the code and an incident id into that digest, and
`parseErrorDigest` reads them back in the error boundary:

```tsx
// app/orders/[id]/page.tsx (Server Component)
import { withExposedErrorCode } from "@callsign/runtime/next";

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await withExposedErrorCode(() => getOrder(id));
  return <Order order={order} />;
}
```

```tsx
// app/orders/[id]/error.tsx
"use client";
import { parseErrorDigest } from "@callsign/runtime/next";

export default function OrderError({ error }: { error: Error & { digest?: string } }) {
  const ref = parseErrorDigest(error.digest); // { code, incidentId } or null
  return <p>Something went wrong. {ref && `Error code: ${ref.code}`}</p>;
}
```

The digest has the form `APP-8F29C2A1:01M98Y2GQ2WPANGBWVRS`. Unregistered errors, Next.js control
errors and errors that already have a digest are left alone. `exposeErrorCode(error)` does the same
for a single error you are about to re-throw, for example in a Server Action.

### Logging every server error: `createOnRequestError`

```ts
// instrumentation.ts
import { createOnRequestError } from "@callsign/runtime/next";

export const onRequestError = createOnRequestError();
```

Next.js calls this for every server error (route handlers, Server Components, Server Actions,
middleware). It logs `[callsign] APP-8F29C2A1 digest=… POST /api/checkout`, which connects the
digest a user sees to the code. Pass your own function to log elsewhere; it receives
`{ code, digest, path, method, routeType, error }`. Control errors are ignored, and the hook never
throws.

`isNextControlError(error)` is also exported, if you need the same check elsewhere.
