# @callsign/runtime

The tiny, dependency-free runtime for [Callsign](https://github.com/EvanGribar/Callsign) error
codes. It ships with your app; the `@callsign/cli` dev dependency inserts the calls for you. Install
both from npm (`npm install @callsign/runtime` and `npm install -D @callsign/cli`) or from a
[GitHub release](https://github.com/EvanGribar/Callsign/releases).

```ts
import { identify, findErrorCode } from "@callsign/runtime";

throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");

findErrorCode(err); // "APP-8F29C2A1", following `cause`
```

- `@callsign/runtime/http`: RFC 9457 problem details (`toProblemDetails`, `problemResponse`).
- `@callsign/runtime/next`: Next.js App Router helpers (`withCallsign`,
  `withExposedErrorCode`, `parseErrorDigest`, `createOnRequestError`). Does not import `next`.
- `@callsign/runtime/next/client`: `readErrorReport(error)` for `error.tsx` and `global-error.tsx`
  (the code and occurrence reference of an error, or `null`). Imports none of the server helpers, so
  it is safe in a client component.
- `@callsign/runtime/express`, `/hono`, `/fastify`: `callsignErrorHandler()`, an error handler that
  answers with a problem response carrying only the code and an incident id. Does not import the
  framework.
- `@callsign/runtime/observability`: puts the code into Sentry (`sentryIntegration`),
  OpenTelemetry (`recordSpanError`), Pino (`pinoLogFormatter`) and PostHog (`errorAttributes`) as
  `callsign.code`. Imports no vendor SDK.

Works in ES modules and CommonJS. The runtime never throws. See the
[runtime guide](https://github.com/EvanGribar/Callsign/blob/main/docs/runtime.md) for details.

MIT License.
