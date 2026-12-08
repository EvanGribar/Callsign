# Supported patterns

**In short:** in v0.1, Callsign labels the most common way errors are raised in JavaScript and
TypeScript: `throw new Error(...)` and the other built-in error types. It reads your code's
structure to be sure each match really is a built-in error, and it leaves anything it cannot be sure
about untouched. More patterns, such as custom error classes, are planned.

## What Callsign detects

- `throw new X(...)`, where `X` is one of the built-in errors: `Error`, `TypeError`, `RangeError`,
  `ReferenceError`, `SyntaxError`, `EvalError` or `URIError`.
- `identify(<expr>, "CODE")` calls, where `identify` is imported or required from
  `@callsign/runtime` (aliases such as `import { identify as tag }` are supported). These are the
  locations Callsign has already labeled, or that you labeled by hand.

```ts
throw new Error("Payment processing failed");          // detected
throw new TypeError(`Invalid order id: ${id}`);        // detected (message recorded as null)
throw identify(new RangeError("Too many"), "APP-1A2B3C4D"); // detected, already identified
```

## Scope-aware matching

Names are resolved through lexical scope, the same way JavaScript resolves them. So:

- a locally declared `Error` (an import, class, parameter, variable or `catch` binding) is **not**
  treated as the built-in;
- a local `identify` that shadows the runtime import is **not** treated as the helper. Where the
  runtime import is shadowed at an error location, `generate` skips that location and says why
  instead of wrapping it.

```ts
import { Error } from "./my-errors";
throw new Error("not the built-in");  // ignored: Error is imported
```

## Not yet supported

- Custom error classes (`class PaymentDeclined extends Error`).
- Errors created and thrown separately (`const e = new Error(); throw e`).
- `Promise.reject(...)` and `reject(...)` in a Promise executor.
- Error factories (`throw notFound("order")`).
- Framework-specific error helpers.

You can still give any of these a code by wrapping it yourself with `identify()` and a code in
the project's format (namespace, a dash, 8 uppercase hexadecimal characters) that is not used
anywhere else:

```ts
import { identify } from "@callsign/runtime";
throw identify(new PaymentDeclined(card), "APP-5C0FFEE1");
```

One way to make a fresh random code:

```bash
node -e "console.log('APP-' + require('crypto').randomBytes(4).toString('hex').toUpperCase())"
```

Make sure it is not in the registry already, including as a retired code (`callsign inspect
<code>` should say it is not registered). Then run `callsign generate` to register it. A
hand-written code is kept exactly as written, and `check` reports it if it is ever duplicated in
source.

## Limits of static analysis

Callsign reads source; it does not run it or type-check it. Its rule is that one source location
owns one code, so it only labels expressions it can show create an error at that location.
Consequences:

- It does not identify every possible failure. Errors thrown by libraries, by the JavaScript engine
  (`JSON.parse` on bad input) or by patterns listed above get no code, and Callsign never invents a
  code for an error it has not registered.
- It does not follow dynamic behavior such as `eval`, monkey-patching or values computed at
  runtime.
- It tells you *where* a known failure comes from, not *why* it happened.

## Parse errors

If any file fails to parse, `generate` changes nothing and reports the file, because a partial
scan could retire codes that still exist in the unreadable file. Fix the syntax error or add the
file to `exclude`.

## Languages and syntax

Callsign parses JavaScript and TypeScript, including JSX and TSX, with
[Babel](https://babeljs.io/docs/babel-parser): `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`,
`.mts` and `.cts`. Both ES modules and CommonJS are supported, and `generate` adds the runtime
import in the style the file already uses (see [`generate`](cli.md#generate)).
