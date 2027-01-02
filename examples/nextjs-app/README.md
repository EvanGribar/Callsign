# Callsign + Next.js demo

A small App Router shop that shows the complete Callsign workflow:

1. A request fails in production.
2. The user (or client) sees only a safe reference: an error code and an incident id.
3. A coding agent runs `callsign inspect <code> --json` and lands on the exact line that threw.

## Run it

From the repository root:

```bash
pnpm install
pnpm example:build     # builds the Callsign packages, then `next build`
pnpm --filter callsign-example-nextjs start
```

Inside this example, run the CLI with `pnpm callsign <command>` (the workspace build
provides it; in your own app, `npx --no -- callsign <command>` runs the installed CLI).

## 1. A route handler fails

```bash
curl -s -X POST localhost:3000/api/checkout -d '{"amount":500,"card":"4000000000000077"}'
```

```json
{
  "type": "about:blank",
  "title": "Internal Server Error",
  "status": 500,
  "instance": "/api/checkout",
  "code": "SHOP-140FC1D9",
  "incidentId": "01M98Y1JXQXC2Y72EZ8C"
}
```

The body follows RFC 9457 (`application/problem+json`). The internal message
("Payment provider unavailable") and the stack trace stay on the server. The server log
line carries the same reference:

```text
[callsign] SHOP-140FC1D9 incident=01M98Y1JXQXC2Y72EZ8C Error: Payment provider unavailable
```

This is all the route needs ([app/api/checkout/route.ts](app/api/checkout/route.ts)):

```ts
export const POST = withCallsign(async (request: Request) => { ... });
```

## 2. A page fails

Open <http://localhost:3000/orders/9999>. The error boundary shows:

```text
Something went wrong.
We couldn't load this order.
Error code: SHOP-F208F4C2 (incident 01M98Y2GQ2WPANGBWVRS)
```

The page wraps its data loading in `withExposedErrorCode`, which puts the registered
identifier into the `digest` that Next.js passes to `error.tsx`. The boundary reads it
with `readErrorReport` (from `@callsign-dev/runtime/next/client`). See [app/orders/[id]/page.tsx](app/orders/[id]/page.tsx) and
[error.tsx](app/orders/[id]/error.tsx). `instrumentation.ts` logs every server error with
its code and digest.

## 3. An agent investigates

> Investigate and fix error SHOP-140FC1D9.

```bash
$ pnpm callsign inspect SHOP-140FC1D9 --json
{
  "schemaVersion": 1,
  "command": "inspect",
  "ok": true,
  "code": "SHOP-140FC1D9",
  "status": "active",
  "kind": "Error",
  "message": "Payment provider unavailable",
  "source": { "file": "lib/payments.ts", "line": 24, "column": 11, "symbol": "processPayment" },
  "sourceVerified": true
}
```

[lib/payments.ts](lib/payments.ts) line 24 is the planted bug: every test card starting
with `4000` is treated as a provider outage. The agent can then fix it, run the tests, and
run `callsign check` before finishing (see [the agent skill](../../skills/callsign/SKILL.md)).

## Automated proof

[`scripts/e2e.test.mjs`](scripts/e2e.test.mjs) runs this workflow against the production
build and asserts that:

- the project passes `callsign check`;
- failing route handlers return problem+json with a code and incident id, and no internal message;
- `callsign inspect` on that code returns the file, function and the exact line that contains it;
- the incident id in the response matches the server log line;
- a custom error class is identified and still maps to a 4xx, and unregistered errors get no invented code;
- a failing Server Component exposes the code through the error-boundary digest;
- successful requests and pages are unaffected.

```bash
pnpm example:build && pnpm example:e2e
```

## What is not identified

`PaymentDeclined` is a custom error class (`class PaymentDeclined extends Error`), so Callsign
identifies it like any built-in error, and the route still maps it to a 402. Errors that have
no throw site in source, such as the `SyntaxError` that `JSON.parse` raises for malformed
`metadata`, carry no `code`: Callsign never invents a code for an error it has not registered.
