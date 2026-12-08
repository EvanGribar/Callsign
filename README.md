# Callsign

[![CI](https://github.com/EvanGribar/Callsign/actions/workflows/ci.yml/badge.svg)](https://github.com/EvanGribar/Callsign/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Automate the lifecycle of your error codes.**

Callsign makes every supported error in your JavaScript and TypeScript code persistently
identifiable. It assigns identifiers, keeps a local registry of them, keeps both in sync as the
code changes, and lets humans and coding agents look any identifier up from the command line.
No account, hosted service or AI model is involved.

> Status: v0.1, not released yet. Callsign is distributed through GitHub Releases and coding agent
> plugins, not the npm registry. See [Install](#install).

```text
$ callsign init
  128 source files analyzed
  34 supported error locations discovered
  29 errors without identifiers
  5 existing identifiers preserved

$ callsign generate
  + APP-8F29C2A1  src/payments/checkout.ts:84 (processPayment)
  ...

$ callsign inspect APP-8F29C2A1 --json
{ "code": "APP-8F29C2A1", "status": "active",
  "source": { "file": "src/payments/checkout.ts", "line": 84, "symbol": "processPayment" }, ... }
```

## Install

Callsign is distributed through [GitHub Releases](https://github.com/EvanGribar/Callsign/releases)
and coding agent plugins. It is **not** published to the npm registry, so don't install
`@callsign/*` by name.

### With a coding agent (recommended)

Install the Callsign plugin or skill, then ask your agent:

> Set up Callsign and maintain error codes throughout this project.

The agent finds the latest release, installs both packages from it, runs `callsign init` and
`generate`, and adds `callsign check` to CI.

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add EvanGribar/Callsign`, then `/plugin install callsign@callsign` |
| Codex | `codex plugin marketplace add EvanGribar/Callsign`, then `codex plugin add callsign@callsign` (or install it from the Plugins Directory) |
| Other agents ([skills.sh](https://skills.sh)) | `npx skills add EvanGribar/Callsign` |

The plugin and the skills provide two skills: `callsign-setup` (install, configure, upgrade) and
`callsign` (investigate codes, preserve them, register new errors). Their source is in
[`skills/`](skills).

### By hand

Install both packages from the same release, using versioned URLs (shown for v0.1.0):

```bash
npm install https://github.com/EvanGribar/Callsign/releases/download/v0.1.0/callsign-runtime-0.1.0.tgz
npm install --save-dev https://github.com/EvanGribar/Callsign/releases/download/v0.1.0/callsign-cli-0.1.0.tgz
```

`pnpm add` takes the same URLs. Your `package.json` records the URL and your lockfile pins it with
an integrity hash, so installs are reproducible. Each release also has a `SHA256SUMS` file. To
upgrade, install the new release's URLs.

Then:

```bash
npx --no -- callsign init --namespace APP   # create callsign.config.json, report what it found
npx --no -- callsign generate --dry-run     # preview
npx --no -- callsign generate               # add identifiers and write the registry
npx --no -- callsign check                  # add this to CI
```

`--no` keeps npx on the locally installed CLI. A different package named `callsign` exists on the
npm registry, and a bare `npx callsign` would download it if the local install were missing.
With pnpm, use `pnpm exec callsign`.

Commit `callsign.config.json`, `.callsign/errors.json` and the source changes.

## The error code lifecycle

Hand-maintained error codes drift: new errors ship without one, copied code duplicates them,
and nobody retires the old ones. Callsign handles each step deterministically:

| When this happens | Callsign |
|---|---|
| New errors are introduced | `generate` identifies and registers them |
| Code is copied | `check` reports the duplicated identifier |
| Files are renamed or functions moved | Existing identifiers are preserved |
| Error messages change | The identifier stays the same |
| Errors are removed | Their identifiers are retired and never reused |
| Several people contribute | `check` in CI enforces identification on every change |
| A release ships | `manifest` writes a version-specific snapshot of every identifier |

## Design principles

- **Agent-first.** Every command has stable `--json` output and documented exit codes, and an
  [agent skill](skills/callsign/SKILL.md) teaches coding agents the workflow. Callsign does not
  depend on agents, though: the same codes serve people reading logs and support tickets.
- **Local-first.** Your source and a JSON registry in your repo are the whole system.
- **Deterministic.** Parsing, not text matching or AI inference. The same input gives the same
  result.
- **Invisible at runtime.** `identify()` returns the same error object and has no dependencies.

## How it works

1. **Scan.** Callsign parses your source files (it does not text-match) and finds supported error
   expressions.
2. **Generate.** `callsign generate` wraps each unidentified error with the runtime helper and a new
   identifier, and records it in `.callsign/errors.json`:

   ```ts
   // before
   throw new Error("Payment processing failed");
   // after
   throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");
   ```

   `identify()` returns the same error object. Type, message, stack, cause and control flow are
   unchanged; the identifier is attached under a non-enumerable symbol.
3. **Check.** `callsign check` fails (exit 1) when an error has no identifier, an identifier is
   duplicated or malformed, or the registry is out of date. Run it in CI. It never modifies files.
4. **Inspect.** `callsign inspect <code>` returns the error's current file, line, function and type.

The identifier in source is the source of truth. It survives file renames, moved functions, edited
messages and shifting line numbers. Removed errors are marked `retired` and their identifiers are
never reused. Copied identifiers are reported as duplicates rather than silently reassigned.

## Packages

| Package | What it is |
|---|---|
| [`@callsign/cli`](packages/cli) | Scanner, registry and the `callsign` command. Install as a dev dependency. |
| [`@callsign/runtime`](packages/runtime) | `identify()`, `getErrorCode()`, `findErrorCode()`, `createIncidentId()`, plus `/http` (RFC 9457) and `/next` (Next.js) entry points. Zero dependencies; ships with your app. |

## Commands

Every command accepts `--json` for stable, machine-readable output and `--cwd <dir>`.

| Command | Purpose |
|---|---|
| `callsign init [--namespace APP]` | Create `callsign.config.json` and report what would be identified |
| `callsign scan` | List supported error locations; changes nothing |
| `callsign generate [--dry-run]` | Assign identifiers and update the registry |
| `callsign check` | Validate identifiers and registry; exit 1 on problems |
| `callsign inspect <code>` | Look up one identifier |
| `callsign list [--status active\|retired] [--file <prefix>]` | List registered identifiers |
| `callsign manifest --release <version> [--out file]` | Snapshot identifiers with file and line for a release. Refuses to run unless `check` passes |

Exit codes: `0` success, `1` validation failure or not found, `2` invalid configuration, invalid
registry, usage error or internal error.

## Using the identifier at runtime

```ts
import { findErrorCode, getErrorCode, createIncidentId } from "@callsign/runtime";

findErrorCode(err); // "APP-8F29C2A1", following `cause`; undefined if unregistered (never invented)
```

The runtime never throws, even for proxies, frozen objects or throwing getters, and only
reads identifiers stored directly on the error (not inherited through a prototype).

### Any framework: RFC 9457 problem details

```ts
import { problemResponse, toProblemDetails } from "@callsign/runtime/http";

return problemResponse(toProblemDetails(err));
// 500 application/problem+json
// { "type": "about:blank", "title": "Internal Server Error", "status": 500,
//   "code": "APP-8F29C2A1", "incidentId": "01M98Y1JXQXC2Y72EZ8C" }
```

Messages, stacks and source locations are never included unless you pass a `detail` yourself.

### Next.js (App Router)

```ts
// app/api/checkout/route.ts
import { withCallsign } from "@callsign/runtime/next";
export const POST = withCallsign(async (request) => { ... });
```

```ts
// instrumentation.ts
import { createOnRequestError } from "@callsign/runtime/next";
export const onRequestError = createOnRequestError();
```

- `withCallsign` turns thrown errors into problem+json responses with the code and an incident id,
  re-throws Next.js control errors (`redirect()`, `notFound()`), and accepts `problem` to map known
  errors to 4xx statuses and `rethrow: unstable_rethrow` for exact parity with your Next.js version.
- `withExposedErrorCode(() => loadData())` in a Server Component puts the code into the `digest`
  that `error.tsx` receives; `parseErrorDigest(error.digest)` reads it back on the client.
- `createOnRequestError()` logs every server error with its code and Next.js digest.

The adapter does not import `next`. See the [demo app](examples/nextjs-app), which proves the full
workflow against a production build.

## Configuration

`callsign.config.json` (all fields optional):

```json
{
  "namespace": "APP",
  "include": ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
  "exclude": ["**/*.test.*"],
  "registry": ".callsign/errors.json",
  "gitignore": true
}
```

Files ignored by `.gitignore` (root and nested, including negations) and `.git/info/exclude`
are skipped unless `gitignore` is `false`.

Callsign never reads or writes outside the project root. Absolute or `..` paths in `registry`
and `include` are rejected as invalid configuration. Symbolic links are not followed or rewritten,
and a registry or `--out` path that resolves outside the root (for example through a symlinked
directory) fails with exit code 2. `node_modules`, `dist`, `build`, `out`, `coverage`, `.next`, `.turbo`, `.vercel`, `*.d.ts` and
`*.min.js` are always excluded.

## Supported patterns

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

### Ambiguous locations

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

Wrap an ambiguous location by hand with `identify()` if it should have an identifier;
`generate` then registers it like any other.

### Limits of static analysis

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

If any file fails to parse, `generate` changes nothing and reports the file.

When `generate` adds the runtime import, it uses `import` for ES modules (import/export,
`import.meta`, top-level await, `.mjs`/`.mts`, TypeScript) and `require` for CommonJS (a call to
the global `require`, `.cjs`/`.cts`). Otherwise it follows the nearest `package.json` `type`.

## Agent skill

[`skills/callsign/SKILL.md`](skills/callsign/SKILL.md) tells coding agents how to inspect identifiers,
preserve them, and register new errors before finishing a task.
[`skills/callsign-setup/SKILL.md`](skills/callsign-setup/SKILL.md) tells them how to install Callsign
from GitHub Releases, configure it and upgrade it. Both ship in the Claude Code and Codex plugin
([`plugins/callsign`](plugins/callsign)) and through skills.sh. See [Install](#install).

## Does it help agents?

[`benchmark/`](benchmark) holds a reproducible agent effectiveness benchmark: 30 seeded bugs in a
small API, each investigated from a production error report by an agent that gets a generic error
(A), a conventional error code plus normal search (B), or a Callsign code with the CLI and skill
(C). It measures location accuracy, fix rate, time, tool calls and tokens. The tasks are
validated in CI without a model. An 8-run pilot found no difference between the groups: every
run succeeded. It confirmed that the harness works, but it is not evidence either way. See the
benchmark README for the methodology, the limitations and the planned deterministic maintenance
benchmark.

## Development

```bash
pnpm install
pnpm test           # builds the packages, then runs vitest
pnpm typecheck
pnpm example:build  # Next.js production build of the demo
pnpm example:e2e    # end-to-end workflow test against that build
pnpm pack:release   # build the release tarballs and SHA256SUMS into release/
pnpm verify:tarball --serve release  # install the demo from those tarballs by URL, build, e2e
pnpm plugins:sync   # copy skills/ into the agent plugin after editing a skill
```

See [RELEASING.md](RELEASING.md) for the release process and [CHANGELOG.md](CHANGELOG.md) for changes.

Requires Node.js 22.12 or newer.

## License

[MIT](LICENSE)
