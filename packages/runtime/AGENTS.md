# @callsign-dev/runtime

Tiny, dependency-free runtime library for Callsign error codes, RFC 9457 problem details, and framework/observability adapters.

## Rules
- **Zero runtime dependencies.** Do not add entries to `dependencies` in `packages/runtime/package.json`. Adapters (`@sentry/core`, `@opentelemetry/api`, `express`, `fastify`, `hono`, `pino`) stay `devDependencies`/structural types only.
- **Dual ESM + CJS builds & `sideEffects: false`.** Every subpath export (`.`, `./http`, `./next`, `./next/client`, `./observability`, `./express`, `./hono`, `./fastify`) must stay in sync across `exports` and `typesVersions`.
- **Never leak internal details** (internal messages, stack traces, file paths) in client-facing HTTP or Next.js error responses.
- **Size budgets are enforced in CI.**

## Verification
- `pnpm --filter @callsign-dev/runtime build`
- `pnpm --filter @callsign-dev/runtime typecheck`
- `pnpm bench:runtime:check`
