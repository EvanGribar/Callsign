# Resolve

**Every error should be traceable. Automatically.**

Resolve gives the errors in your JavaScript and TypeScript code persistent identifiers, keeps a
local registry of them, and lets humans and coding agents look any identifier up from the
command line. No account, hosted service or AI model is involved.

> Status: v0.1 in development. Package and command names are provisional.

```text
$ resolve init
  128 source files analyzed
  34 supported error locations discovered
  29 errors without identifiers
  5 existing identifiers preserved

$ resolve generate
  + APP-8F29C2A1  src/payments/checkout.ts:84 (processPayment)
  ...

$ resolve inspect APP-8F29C2A1 --json
{ "code": "APP-8F29C2A1", "status": "active",
  "source": { "file": "src/payments/checkout.ts", "line": 84, "symbol": "processPayment" }, ... }
```

## How it works

1. **Scan.** Resolve parses your source files (it does not text-match) and finds supported error
   expressions.
2. **Generate.** `resolve generate` wraps each unidentified error with the runtime helper and a new
   identifier, and records it in `.resolve/errors.json`:

   ```ts
   // before
   throw new Error("Payment processing failed");
   // after
   throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");
   ```

   `identify()` returns the same error object. Type, message, stack, cause and control flow are
   unchanged; the identifier is attached under a non-enumerable symbol.
3. **Check.** `resolve check` fails (exit 1) when an error has no identifier, an identifier is
   duplicated or malformed, or the registry is out of date. Run it in CI. It never modifies files.
4. **Inspect.** `resolve inspect <code>` returns the error's current file, line, function and type.

The identifier in source is the source of truth. It survives file renames, moved functions, edited
messages and shifting line numbers. Removed errors are marked `retired` and their identifiers are
never reused. Copied identifiers are reported as duplicates rather than silently reassigned.

## Packages

| Package | What it is |
|---|---|
| [`@resolve-errors/cli`](packages/cli) | Scanner, registry and the `resolve` command. Install as a dev dependency. |
| [`@resolve-errors/runtime`](packages/runtime) | `identify()`, `getErrorCode()`, `findErrorCode()`, `createIncidentId()`. Zero dependencies; ships with your app. |

## Commands

Every command accepts `--json` for stable, machine-readable output and `--cwd <dir>`.

| Command | Purpose |
|---|---|
| `resolve init [--namespace APP]` | Create `resolve.config.json` and report what would be identified |
| `resolve scan` | List supported error locations; changes nothing |
| `resolve generate [--dry-run]` | Assign identifiers and update the registry |
| `resolve check` | Validate identifiers and registry; exit 1 on problems |
| `resolve inspect <code>` | Look up one identifier |
| `resolve list [--status active\|retired] [--file <prefix>]` | List registered identifiers |
| `resolve manifest --release <version> [--out file]` | Snapshot identifiers with file and line for a release |

Exit codes: `0` success, `1` validation failure or not found, `2` invalid configuration, invalid
registry, usage error or internal error.

## Using the identifier at runtime

```ts
import { findErrorCode, createIncidentId } from "@resolve-errors/runtime";

try {
  await processPayment(order);
} catch (err) {
  const code = findErrorCode(err); // undefined for unregistered errors; never invented
  const incidentId = createIncidentId();
  logger.error({ err, code, incidentId });
  return Response.json(
    { title: "Unable to complete request", status: 500, code, incidentId },
    { status: 500 },
  );
}
```

## Configuration

`resolve.config.json` (all fields optional):

```json
{
  "namespace": "APP",
  "include": ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
  "exclude": ["**/*.test.*"],
  "registry": ".resolve/errors.json"
}
```

`node_modules`, `dist`, `build`, `out`, `coverage`, `.next`, `.turbo`, `.vercel`, `*.d.ts` and
`*.min.js` are always excluded.

## Supported patterns (v0.1)

Resolve detects only:

- `throw new X(...)` where `X` is `Error`, `TypeError`, `RangeError`, `ReferenceError`,
  `SyntaxError`, `EvalError` or `URIError`.
- `identify(<expr>, "CODE")` calls, where `identify` is imported or required from
  `@resolve-errors/runtime` (aliases are supported).

Not yet supported: custom error classes, errors created and thrown separately
(`const e = new Error(); throw e`), `Promise.reject(...)`, error factories, and framework-specific
handlers. Resolve does not identify every possible failure and does not diagnose root causes.

If any file fails to parse, `generate` changes nothing and reports the file.

## Agent skill

[`skills/resolve/SKILL.md`](skills/resolve/SKILL.md) tells coding agents how to inspect identifiers,
preserve them, and register new errors before finishing a task.

## Development

```bash
pnpm install
pnpm test        # builds, then runs vitest
pnpm typecheck
```

Requires Node.js 22.12 or newer.

## License

MIT
