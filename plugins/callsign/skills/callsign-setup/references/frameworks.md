# Web frameworks

Only wire what the project already uses. Error responses carry the code and an incident id, never
the message or stack.

- **HTTP APIs:** `@callsign/runtime/http` turns errors into RFC 9457 problem responses that carry
  the code and an incident id.
- **Next.js App Router:** wrap route handlers with `withCallsign` from `@callsign/runtime/next`, and
  export `onRequestError = createOnRequestError()` from `instrumentation.ts`.
- **Express, Hono or Fastify:** register `callsignErrorHandler()` from `@callsign/runtime/express`
  (`app.use(...)` after the routes), `@callsign/runtime/hono` (`app.onError(...)`) or
  `@callsign/runtime/fastify` (`fastify.setErrorHandler(...)`). If the project already has an error
  handler, **ask the user before replacing it**; its custom statuses can move into the `problem`
  option.

All runtime helpers: https://github.com/EvanGribar/Callsign/blob/main/docs/runtime.md
