# Supported patterns

**In short:** Callsign labels the common ways JavaScript and TypeScript code raises errors:
`throw new Error(...)` and the other built-in errors, your own error classes, small helper functions
that build errors, and rejected Promises. It reads your code's structure to be sure each match
really creates an error. When it cannot be sure, it tells you (an *ambiguous* location) and leaves
that code untouched rather than guessing.

## At a glance

```ts
throw new Error("Payment processing failed");      // built-in error
throw new PaymentDeclined(card);                    // class PaymentDeclined extends Error
throw notFound("order");                            // factory: function notFound(x) { return new NotFoundError(x); }
throw Error("Called without new");                  // built-in called without new
return Promise.reject(new TypeError("id is required"));
new Promise((resolve, reject) => reject(new Error("timeout")));
```

Each line above gets its own code. Errors from packages (`http-errors`), path aliases
(`@/lib/errors`) and member expressions (`errors.notFound()`) are reported as ambiguous instead.

## What Callsign detects

Callsign transforms an error location only when it can prove, from source it scans, that the
expression creates a new error object. An *error expression* is one of:

- `new X(...)`, where `X` is a built-in error (`Error`, `TypeError`, `RangeError`,
  `ReferenceError`, `SyntaxError`, `EvalError`, `URIError`);
- `new X(...)`, where `X` is a **custom error class** whose `extends` chain ends at a built-in
  error. The class can be declared in the same file (`class X extends Error`, or
  `const X = class extends Error {}`) or imported from another scanned file through relative
  imports, aliases, `export { A as B }`, `export * from` barrels, default exports, or CommonJS
  (`module.exports = { X }`, `exports.X = X`, destructured `require("./errors")`);
- `Error(...)` called without `new` (built-ins only);
- `f(...)`, where `f` is an **error factory**: a non-async, non-generator function (declared
  with `function`, or assigned to a `const`) that is never reassigned, whose every `return` is an
  error expression, and that always ends in `return` or `throw` (no implicit `undefined`).
  Factories can be local or imported like classes.

Callsign identifies an error expression in these positions:

| Pattern | Becomes |
| --- | --- |
| `throw <error>` | `throw identify(<error>, "APP-…")` |
| `Promise.reject(<error>)` | `Promise.reject(identify(<error>, "APP-…"))` |
| `reject(<error>)` inside `new Promise((resolve, reject) => …)` | `reject(identify(<error>, "APP-…"))` |

A factory call gets its identifier at each call site, so two places that throw `notFound(...)`
get two identifiers. A factory whose returns are already wrapped in `identify()` is left alone.
`identify(<expr>, "CODE")` calls are recognized anywhere, where `identify` is imported or
required from `@callsign/runtime` (aliases are supported).

Names are resolved through lexical scope: a locally declared `Error`, `Promise` or `reject` (an
import, class, parameter, variable or catch binding) is not treated as the built-in, and a local
`identify` that shadows the runtime import is not treated as the helper. Where the runtime import
is shadowed at an error site, `generate` skips that site and says why instead of wrapping it.

The registry `kind` of an identified location is the error's class name, such as `Error`,
`TypeError` or `PaymentDeclined`. For a factory call it is the class the factory creates, and the
`message` is `null` because the message is built inside the factory.

## Ambiguous locations

When a location looks like it raises an error but Callsign cannot prove the expression creates
a new error object, it reports the location as **ambiguous** in `scan` and `generate` (with
`--json`, under `ambiguous`, each with a `reason`) and leaves the code unchanged. Ambiguous
locations do not make `generate` or `check` fail. Typical reasons:

- the class or factory is imported from a package (`http-errors`, `@nestjs/common`) or through a
  path alias (`@/lib/errors`), which Callsign does not follow;
- the constructor or function is a member expression (`new errors.NotFound()`, `Errors.gone()`);
- the class does not extend a known error, or its superclass is computed (`extends mixin(Error)`);
- the function is async, a generator, recursive, assigned with `let`/`var`, has a `return`
  that is not an error expression, or can finish without a `return` (it may return `undefined`);
- the class or function binding is reassigned (`makeError = ...`) or declared more than once,
  so the value called at the site is not known;
- a destructured `require(...)` uses a local `require` function rather than the CommonJS global.
- a class in the `extends` chain has a constructor that returns a value (`return shared;`), which
  can replace the new error with another object.

Wrap an ambiguous location by hand with `identify()` if it should have a code (see [Giving an
error a code by hand](#giving-an-error-a-code-by-hand)); `generate` then registers it like any
other.

## Limits of static analysis

Callsign reads source; it does not run it or type-check it. Its rule is that one source location
should own one identifier, so it only wraps expressions it can show create a fresh error each
time. It does not model dynamic behavior: monkey-patching (`exports.makeError = ...` from another
module, `Object.defineProperty`, `Reflect.construct`), mutation of objects shared between
modules, `eval`, or values that cross package boundaries. CommonJS support is limited to
`module.exports = { A, B }`, `exports.A = ...` / `module.exports.A = ...` assigned once at the top
level, and a destructured `require("./relative")` whose binding is never reassigned. If code
relies on those dynamic patterns, wrap the location with `identify()` by hand.

Not detected (no report): rethrows and other values (`throw err`, `reject(err)`), errors created
and thrown separately (`const e = new Error(); throw e`), and framework-specific handlers. Callsign
does not identify every possible failure and does not diagnose root causes.

## Giving an error a code by hand

Any location can get a code by wrapping it yourself with `identify()` and a code in the project's
format (namespace, a dash, 8 uppercase hexadecimal characters) that is not used anywhere else:

```ts
import { identify } from "@callsign/runtime";
throw identify(errors.gone(), "APP-5C0FFEE1");
```

One way to make a fresh random code:

```bash
node -e "console.log('APP-' + require('crypto').randomBytes(4).toString('hex').toUpperCase())"
```

Make sure it is not in the registry already, including as a retired code (`callsign inspect
<code>` should say it is not registered). Then run `callsign generate` to register it. A
hand-written code is kept exactly as written, and `check` reports it if it is ever duplicated in
source.

## Parse errors

If any file fails to parse, `generate` changes nothing and reports the file, because a partial
scan could retire codes that still exist in the unreadable file. Fix the syntax error or add the
file to `exclude`.

## Languages and syntax

Callsign parses JavaScript and TypeScript, including JSX and TSX, with
[Babel](https://babeljs.io/docs/babel-parser): `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`,
`.mts` and `.cts`. Both ES modules and CommonJS are supported, and `generate` adds the runtime
import in the style the file already uses (see [`generate`](cli.md#generate)).
