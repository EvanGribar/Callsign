# Web frameworks

Only wire what the project already uses. Error responses carry the code and an incident id, never
the message or stack.

- **HTTP APIs:** `@callsign-dev/runtime/http` turns errors into RFC 9457 problem responses that carry
  the code and an incident id.
- **Next.js App Router:** wrap route handlers with `withCallsign` from `@callsign-dev/runtime/next`, and
  export `onRequestError = createOnRequestError()` from `instrumentation.ts`.
- **Express, Hono or Fastify:** register `callsignErrorHandler()` from `@callsign-dev/runtime/express`
  (`app.use(...)` after the routes), `@callsign-dev/runtime/hono` (`app.onError(...)`) or
  `@callsign-dev/runtime/fastify` (`fastify.setErrorHandler(...)`). If the project already has an error
  handler, **ask the user before replacing it**; its custom statuses can move into the `problem`
  option.

All runtime helpers: https://github.com/EvanGribar/Callsign/blob/main/docs/runtime.md
