# Supported patterns

**In short:** Callsign labels the common ways JavaScript and TypeScript code raises errors:
`throw new Error(...)` and the other built-in errors, your own error classes, small helper functions
that build errors (called directly or through an object such as `errors.notFound()`), errors from
popular libraries such as NestJS, tRPC, Hono, Fastify and `http-errors` (including error classes made by
factories like `@fastify/error`'s `createError`), errors built up in a variable
before they are thrown, and rejected Promises. It follows imports, including TypeScript path
aliases like `@/lib/errors`. It reads your code's structure to be sure each match really creates an
error. When it cannot be sure, it tells you (an *ambiguous* location) and leaves that code
untouched rather than guessing. Turn on [strict or baseline enforcement](#strict-mode) to make CI fail on those.

## At a glance

```ts
throw new Error("Payment processing failed");      // built-in error
throw new PaymentDeclined(card);                    // class PaymentDeclined extends Error
throw notFound("order");                            // factory: function notFound(x) { return new NotFoundError(x); }
throw errors.notFound("order");                     // the same factory, through an object of helpers
throw Error("Called without new");                  // built-in called without new
throw new NotFoundException("order");               // from @nestjs/common (see "Errors from packages")
throw new FST_ERR_NOT_FOUND();                      // const FST_ERR_NOT_FOUND = createError(...) from @fastify/error
throw new AppError("x");                            // import { AppError } from "@/lib/errors" (a path alias)
const err = new Error("Card declined"); err.status = 402; throw err;   // built in a variable first
throw retryable ? new TimeoutError() : new Error("fatal");            // each branch gets its own code
return Promise.reject(new TypeError("id is required"));
new Promise((resolve, reject) => reject(new Error("timeout")));
next(new NotFoundError("no such order"));           // `next` is a parameter (Express, Connect)
```

Each error above gets its own code. Errors from packages Callsign doesn't know, and objects it can't
trust (`this.errors.notFound()`, or an object that is modified somewhere) are reported as ambiguous
instead.

## What Callsign detects

Callsign transforms an error location only when it can prove, from source it scans, that the
expression creates a new error object. An *error expression* is one of:

- `new X(...)`, where `X` is a built-in error (`Error`, `TypeError`, `RangeError`,
  `ReferenceError`, `SyntaxError`, `EvalError`, `URIError`, `AggregateError`, `DOMException`);
- `new X(...)`, where `X` is a **custom error class** whose `extends` chain ends at a built-in
  error. The class can be declared in the same file (`class X extends Error`, or
  `const X = class extends Error {}`) or imported from another scanned file through relative
  imports, [TypeScript path aliases](#typescript-path-aliases), `export { A as B }`,
  `export * from` barrels, default exports, or CommonJS (`module.exports = { X }`,
  `exports.X = X`, `require("./errors")`). The chain can also end at a [package
  error](#errors-from-packages): `class PaymentRequired extends HttpException {}`;
- `new X(...)` or `f(...)` where `X` or `f` is a known [error from a package](#errors-from-packages);
- `new X(...)` where `X` is a class made by a known package **class factory**, held in a `const`
  or a property of a `const` object: `const NotFound = createError("NOT_FOUND", "Not found")`
  with `@fastify/error` (see [Errors from packages](#errors-from-packages));
- `Error(...)` called without `new` (built-ins other than `DOMException`, which requires `new`);
- `Object.assign(<error>, { ... })`, which returns the error it was given;
- `f(...)`, where `f` is an **error factory**: a non-async, non-generator function (declared
  with `function`, or assigned to a `const`) that is never reassigned, whose every `return` is an
  error expression, and that always ends in `return` or `throw` (no implicit `undefined`).
  Factories can be local or imported like classes. A factory can also:
  - return either of two errors: `return status >= 500 ? new ServerError() : new ClientError();`
  - build the error in a `const` declared inside it and return that:
    `const err = new TypeError(msg); err.code = "E_INVALID"; return err;` (a `const` from outside
    the factory is not followed, since it would be the same object on every call);
  - choose with a `switch` that has a `default` and no `break`, where every path returns.
- `obj.f(...)` or `new obj.X(...)`, where the property leads to one of the above through
  **an object of helpers**:
  - a namespace import of a scanned file: `import * as errors from "./errors"`;
  - a `const` object literal, optionally wrapped in `Object.freeze(...)` or `as const`, whose
    property is a name (`{ notFound }`), an inline function or method
    (`{ gone: () => new Error("gone") }`, `{ gone() { ... } }`), a class, or a nested object
    (`errors.http.notFound()`);
  - a class with a static method or property: `class Errors { static gone() { ... } }`.

  Destructuring reads the same property: `const { gone } = errors` is followed like `errors.gone`,
  and `const { helper, ...codes } = require("./errors")` makes `codes` work like a namespace
  import without `helper`.

  The object can be local or imported like a class. Callsign only trusts it if nothing writes to it
  (`errors.gone = ...`, `delete errors.gone`, `Object.assign(errors, ...)`) in the file that
  declares it or the file that uses it, and if the object literal has no spread (`...base`), which
  could replace any property.

Callsign identifies an error expression in these positions:

| Pattern | Becomes |
| --- | --- |
| `throw <error>` | `throw identify(<error>, "APP-…")` |
| `Promise.reject(<error>)` | `Promise.reject(identify(<error>, "APP-…"))` |
| `reject(<error>)` inside `new Promise((resolve, reject) => …)` | `reject(identify(<error>, "APP-…"))` |
| `next(<error>)` where `next` is a parameter of an enclosing function | `next(identify(<error>, "APP-…"))` |
| `throw a ? <error1> : <error2>` | `throw a ? identify(<error1>, "APP-…") : identify(<error2>, "APP-…")` |
| `const err = <error>; …; throw err;` | `const err = identify(<error>, "APP-…"); …; throw err;` |

A thrown or rejected variable is followed only when it is a `const` declared in the same function
as the `throw`, and its value is an error expression. The code goes where the error is created, so
throwing the same variable twice still means one code. A variable from an outer scope (`const
TIMEOUT = new Error(); … throw TIMEOUT;`) is a shared object and is left alone, like a rethrow.

`next` is also the name of iterator and pagination callbacks, so its argument counts only when it
reads as an error: a constructor or function whose name ends in `Error` or `Exception`, or a
variable named like `err`. `next()`, `next("route")` and `subscriber.next(value)` are not touched.

A factory call gets its identifier at each call site, so two places that throw `notFound(...)`
get two identifiers. A factory whose returns are already wrapped in `identify()` is left alone.
`identify(<expr>, "CODE")` calls are recognized anywhere, where `identify` is imported or
required from `@callsign-dev/runtime` (aliases are supported).

A normalizer such as `throw normalize(err)` may return the incoming error on one
path and construct a fresh error on another. When the first argument is a name,
Callsign can mark proven fresh constructors in the helper itself, including in an
imported file. The call stays ambiguous because it can return an existing value.
A helper that falls through or has been reassigned cannot supply that evidence.

For `new (options?.Err ?? Fallback)(message)`, both choices must resolve to
known error classes. A fixed object member and an immediately invoked arrow's
omitted constructor default can qualify. The exported Zod parser accepts caller
overrides for both parameters. A default or a TypeScript annotation alone cannot
establish which constructor runs, so those sites still require review.

Names are resolved through lexical scope: a locally declared `Error`, `Promise` or `reject` (an
import, class, parameter, variable or catch binding) is not treated as the built-in, and a local
`identify` that shadows the runtime import is not treated as the helper. Where the runtime import
is shadowed at an error site, `generate` skips that site and says why instead of wrapping it.

The registry `kind` of an identified location is the error's class name, such as `Error`,
`TypeError` or `PaymentDeclined`. For a factory call it is the class the factory creates, and the
`message` is `null` because the message is built inside the factory.

## Errors from packages

Callsign does not read `node_modules`, so it cannot see what a package exports. It knows the error
classes and factories of these popular packages, which create a new error on every call:

| Package | Classes | Factories |
| --- | --- | --- |
| `@nestjs/common` | `HttpException` and the built-in exceptions (`NotFoundException`, `BadRequestException`, …) | |
| `@trpc/server` | `TRPCError` | |
| `hono/http-exception` | `HTTPException` | |
| `http-errors` | `createError.NotFound` and the other named errors | `createError(status, …)` (default export) |
| `@hapi/boom` | `Boom` | `Boom.notFound()`, `Boom.badRequest()` and the other helpers |
| `@orpc/server`, `@orpc/client` | `ORPCError` | |
| `graphql` | `GraphQLError` | |
| `axios` | `AxiosError` | |
| `h3` | `H3Error` | `createError(…)` |
| `verror` | `VError`, `VError.WError`, `VError.SError`, `VError.MultiError` | |
| `ts-custom-error` | `CustomError` | |
| `@fastify/error` | `FastifyError` | |
| `zod`, `zod/v3`, `zod/v4` | `ZodError` | |
| `restify-errors` | `BadRequestError`, `NotFoundError`, `InternalServerError` and the other HTTP status errors | |
| `@feathersjs/errors` | `FeathersError`, `BadRequest`, `NotFound`, `Forbidden`, `GeneralError` and the other built-in errors | |
| `apollo-server-errors` | `ApolloError`, `AuthenticationError`, `ForbiddenError`, `UserInputError`, `ValidationError` and the other built-in errors | |

They work through named, default and namespace imports and CommonJS `require`, and your own
classes can extend them. Packages of your own monorepo (pnpm, npm, Yarn or Bun workspaces) are
followed into their source, like relative imports (see [Monorepos](monorepos.md#errors-shared-between-packages)).
Anything else imported from a package is reported as ambiguous, with a reason that names it. To
teach Callsign about another package, list it under
[`packageErrors`](configuration.md#package-errors) in `callsign.config.json`.

Some packages have a **class factory**: a function that returns a new error class, which your code
then throws with `new`. Callsign knows these:

| Package | Class factory | Example |
| --- | --- | --- |
| `@fastify/error` | `createError(code, message, …)` (default and named export) | `const NotFound = createError("NOT_FOUND", "Not found", 404)`, then `throw new NotFound()` or `throw NotFound()` |
| `ts-custom-error` | `customErrorFactory(fn, parent?)` | `const HttpError = customErrorFactory(function HttpError(code) { … })`, then `throw new HttpError(404)` or `throw HttpError(404)` |

The class must be held in a `const` (`const NotFound = createError(…)`) or a property of a `const`
object (`const codes = { NOT_FOUND: createError(…) }`), and it gets that name as its kind
(`NotFound`, `NOT_FOUND`). Like any class, it can be exported, imported, required, destructured
(`const { NOT_FOUND } = require("./errors")`, `const { NOT_FOUND } = codes`) and extended. An errors
file that ends with `module.exports = codes` exports each property of `codes`.

To add a class factory of another package, list it under `classFactories` in
[`packageErrors`](configuration.md#package-errors).

## TypeScript path aliases

Imports through `compilerOptions.paths` (such as `@/lib/errors` or `@server/errors`) and
`baseUrl` (such as `src/lib/errors`) are followed like relative imports. Each file uses the nearest
`tsconfig.json` (or `jsconfig.json`) in its folder or a parent folder inside the project, the same
one your editor uses, including settings it inherits through a relative `extends`. Callsign does
not read configs from packages (`"extends": "@tsconfig/node22"`) or from outside the project. If
the alias points to a file that is not scanned, the location is ambiguous and the reason says so.
To use one specific config, or to turn aliases off, set [`tsconfig`](configuration.md#path-aliases)
in `callsign.config.json`.

## Template literal messages

A message written as a template literal with substitutions, ``new Error(`Order ${id} not found`)``,
has no fixed message, so `message` stays `null` in the registry and manifests. `scan`, `inspect` and
`--json` output also carry `messagePattern`, the fixed text with each substitution replaced by
`${…}`: `Order ${…} not found`. Callsign never evaluates the expressions inside `${...}`; the
pattern is plain text taken from the source.

## Ambiguous locations

When a location looks like it raises an error but Callsign cannot prove the expression creates
a new error object, it reports the location as **ambiguous** in `scan` and `generate` (with
`--json`, under `ambiguous`, each with a `reason`) and leaves the code unchanged. Ambiguous
locations do not make `generate` or `check` fail. Typical reasons:

- the class or factory is imported from a package Callsign doesn't know (add it to
  `packageErrors`), or through a path alias that leads to a file that is not scanned;
- the constructor or function is a property Callsign cannot follow: computed (`errors[name]()`),
  on `this` or a parameter (`this.errors.gone()`), on an object with a spread, a getter, or a
  property that is written somewhere (`errors.gone = ...`), or missing from the object;
- the class does not extend a known error, or its superclass is computed (`extends mixin(Error)`);
- the function is async, a generator, recursive, assigned with `let`/`var`, has a `return`
  that is not an error expression, or can finish without a `return` (it may return `undefined`);
- the class, function or object binding is reassigned (`makeError = ...`) or declared more than once,
  so the value called at the site is not known;
- a destructured `require(...)` uses a local `require` function rather than the CommonJS global.
- a class in the `extends` chain has a constructor that returns a value (`return shared;`), which
  can replace the new error with another object;
- the constructor is held in a variable (`new Ctor("x")`), or chosen with a conditional or logical
  expression (`new (cond ? A : B)("x")`, `new (a ?? B)("x")`) where at least one branch is not a
  known error class.

Every `throw` statement is accounted for, not only the ambiguous ones: see [throw
accounting](cli.md#throw-accounting). A throw that Callsign leaves alone on purpose, such as
`throw "text"` (a primitive cannot carry a code; throw an `Error` instead) or a rethrown `err`,
is listed as skipped with the reason.

If an ambiguous location should have a code and cannot be made provable directly (or listed in
`packageErrors`), put a `callsign-track` comment on the line above it (or at the end of its line),
optionally with a reason, and run `callsign generate`:

```ts
// callsign-track: factory always returns an Error
throw factory.make();
```

`callsign generate` wraps the expression in `identify(..., "<CODE>")`, adds the runtime import, and
registers the code. Keep the `// callsign-track` comment or remove it after generation; re-running
`generate` is idempotent.

If an ambiguous location should not have a code, put a `callsign-ignore` comment on the line above
it (or at the end of its line), optionally with a reason:

```ts
// callsign-ignore: the SDK error is rethrown as-is
throw sdk.toError(response);
```

Callsign then skips that location entirely: it is not reported, transformed or checked (if both
`callsign-ignore` and `callsign-track` appear on the same location, `callsign-ignore` wins). The
comment only applies to the error that starts on the next line (or the same line).

## Strict mode

By default, ambiguous locations are reported but never make `check` fail, so adopting Callsign
never blocks CI. Once a codebase has been cleaned up, `callsign check --strict` (or `"enforcement": "strict"`
in `callsign.config.json`) reports each ambiguous location as an `unresolved-error` issue and
fails, so every new error location is either proven, opted in with `callsign-track` and `generate`,
or marked with `callsign-ignore`. For an existing codebase, baseline enforcement (`callsign baseline`, then
`callsign check --baseline` or `"enforcement": "baseline"`) allows the locations that exist today and
fails only on new ones. See [Enforcement levels](cli.md#enforcement-levels).

## Limits of static analysis

Callsign reads source; it does not run it or type-check it. Its rule is that one source location
should own one identifier, so it only wraps expressions it can show create a fresh error each
time. It does not model dynamic behavior: monkey-patching (`exports.makeError = ...` from another
module, `Object.defineProperty`, `Reflect.construct`), mutation of objects shared between
modules (a helper object written to from a third file), `eval`, or values that cross package boundaries. CommonJS support is limited to
`module.exports = { A, B }`, `exports.A = ...` / `module.exports.A = ...` assigned once at the top
level, and a `require("./relative")` (destructured or not) whose binding is never reassigned. If code
relies on those dynamic patterns, mark the location with `// callsign-track` and run `callsign generate`.

Not detected (no report): rethrows and other values (`throw err` from a `catch`, a parameter, a
`let`, or a variable from an outer scope), and framework-specific handlers other than `next(...)`. Callsign does not
identify every possible failure and does not diagnose root causes.

## Existing hand-wrapped `identify()` calls

Prefer `// callsign-track` plus `callsign generate` whenever an ambiguous location needs a code, so
Callsign mints and registers a unique identifier automatically. Coding agents must never invent
codes or write `identify(...)` calls by hand.

Existing 2-argument `identify(expr, "APP-XXXXXXXX")` calls already in source remain fully
supported: `callsign generate` preserves them as written and registers them, and `callsign check`
validates their format and uniqueness. Incomplete 1-argument `identify(expr)` calls and calls with
non-literal code arguments are rejected as `invalid-identifier`.

## Parse errors

If any file fails to parse, `generate` changes nothing and reports the file, because a partial
scan could retire codes that still exist in the unreadable file. Fix the syntax error or add the
file to `exclude`.

## Languages and syntax

Callsign parses JavaScript and TypeScript, including JSX, TSX and decorators (NestJS, TypeORM and
Angular style, including parameter decorators), with
[Babel](https://babeljs.io/docs/babel-parser): `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`,
`.mts` and `.cts`. Both ES modules and CommonJS are supported, and `generate` adds the runtime
import in the style the file already uses (see [`generate`](cli.md#generate)).
