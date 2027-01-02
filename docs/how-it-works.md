# How Callsign works

**In short:** Callsign writes a short, permanent code next to each error in your source, keeps a
list of those codes in your repository, and checks on every change that the two agree. Because the
code lives next to the error itself, it follows the error wherever the code moves.

This page explains the ideas behind that. For the exact list of errors Callsign recognizes, see
[Supported patterns](supported-patterns.md).

## The three pieces

| Piece | What it is | Where it lives |
|---|---|---|
| **Error code** (identifier) | A short name like `APP-8F29C2A1` for one place in the code that raises an error | In your source, inside an `identify(...)` call |
| **Registry** | A JSON list of every code, whether it is active or retired, and what it currently points to | `.callsign/errors.json`, committed to your repository |
| **CLI** | The `callsign` command that finds errors, assigns codes, checks consistency and looks codes up | A dev dependency (`@callsign-dev/cli`) |

A fourth, tiny piece, the **runtime** (`@callsign-dev/runtime`), ships with your app. It attaches the
code to the error object when the error happens, so your app can show it to a user, return it from
an API or write it to a log. See [Runtime and frameworks](runtime.md).

## What a code looks like

```text
APP-8F29C2A1
│   └─ 8 random hexadecimal characters (32 bits), unique within the project
└───── the namespace you choose, 2 to 10 characters: a capital letter, then capitals or digits
```

The random part is deliberately meaningless. It does not encode a file, a line or a category, so
nothing about it goes stale when the code changes. Codes are case-insensitive when you look them up
(`callsign inspect app-8f29c2a1` works).

## The source is the source of truth

When `callsign generate` labels an error, it rewrites the expression in place:

```ts
// before
throw new Error("Payment processing failed");

// after
import { identify } from "@callsign-dev/runtime";
throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");
```

The code now travels with the error. Cut and paste the function into another file, rename the
file, reword the message or add a hundred lines above it: the `identify(...)` call goes along, and
the next scan finds the same code in its new home. The registry is rebuilt from what the scan
finds, so it always describes the source as it is now.

That is why the registry stores no line numbers. It records the file, the enclosing function
(the *symbol*), the error type (the *kind*) and the message when it is a plain string, all of which
are refreshed on every `generate`. Line numbers are worked out fresh whenever you run `inspect`,
and frozen only in a [release manifest](configuration.md#release-manifest).

## The lifecycle, step by step

| Event | How Callsign notices | What happens |
|---|---|---|
| A new error is added | The scan finds an error with no `identify(...)` around it | `generate` assigns a fresh code and adds it to the registry as `active`. `check` fails until that happens. |
| Code moves or is edited | The scan finds the same code at a new file, symbol or message | `generate` updates the registry entry. The code does not change. |
| A wrapper is dropped | A rewrite leaves an error without its `identify(...)` (or a failure comment without its code), and the registered code is nowhere in source | `generate` gives the same code back when exactly one error matches the record: same type, file, function, error class and message. Otherwise (a changed or interpolated message, a moved file, two candidates, a route handler or other anonymous callback, a function name used twice, or a language other than JavaScript, TypeScript, Python and Go) it assigns a new code and retires the old one. |
| A code is copied | The scan finds the same code in two places | Both `generate` and `check` report a duplicate, and the registry entry stays on the original. `generate --fix-duplicates` keeps the code on the location that still matches the registry (same file and function) and gives every copy a new code. If that does not single out one location, for example two identical copies in the same function, Callsign changes nothing and explains why, so you fix it by hand. |
| An error is deleted | A registered code is no longer in source | `generate` marks it `retired`. It stays in the registry forever and is never assigned again, so an old code in an old ticket can never point to the wrong error. |
| A retired code comes back (for example, a revert) | A retired code appears in source again | If it is the same error (same type, and the same function or message), `generate` marks it `active` again. If it is a *different* error, `check` fails with `retired-code-reused`, `generate` leaves the retired record alone, and `generate --fix-reused` gives that error a new code. |
| History is damaged (a code deleted, a retired record edited, a code swapped) | `check --base origin/main` compares the registry with the base branch | Fails with `registry-code-removed`, `registry-history-modified` or `identifier-changed`, each with the fix. Retired codes, once recorded, are never edited. |
| A release ships | You run `callsign manifest --release 1.4.0` | Callsign writes a snapshot of every active code with its file and line in that release. Later, `callsign inspect <code> --manifest 1.4.0` shows where an error reported from that version was raised, and where it is now. It refuses to run unless `check` passes. |
| Every change | `callsign check` in CI | Fails (exit code 1) if any error is missing a code, any code is duplicated or malformed, or the registry does not match the source. It never modifies files unless you pass `--fix`. |

## What happens at runtime

`identify(error, code)` stores the code on the error object under a hidden, non-enumerable symbol
(`Symbol.for("callsign.code")`) and returns the same object. So:

- the error's type, message, stack trace and `cause` are untouched, and `instanceof` still works;
- control flow is unchanged: `throw identify(x, ...)` throws exactly what `throw x` did;
- the code does not appear in `JSON.stringify(error)` or when you loop over its properties;
- `identify()` never throws. If the value cannot hold the code (a string, a frozen object), it is
  returned as is. If the error already has a code, it keeps the first one.

Later, anywhere in your app, `findErrorCode(err)` reads the code back, following the `cause` chain
when errors are wrapped. It returns `undefined` for errors Callsign never registered. Callsign
never invents a code for an error it does not know.

## Design principles

- **Persistent by design.** A code, once assigned, names one error for good. It survives
  refactors, and retired codes are never recycled.
- **Deterministic.** Callsign parses your code with Babel and resolves names through lexical scope.
  It does not match text, and it does not use AI. The same input always gives the same output, and
  the registry is written in a stable order so diffs stay small.
- **Local-first.** Your source and one JSON file in your repository are the whole system. Callsign
  never reads or writes outside the project root.
- **Agent-first.** Every command has stable `--json` output and documented exit codes, and an
  [agent skill](agents.md) teaches coding agents the workflow. People get the same information in
  plain text.
- **Invisible at runtime.** The runtime has no dependencies, never throws and never changes how an
  error behaves.
- **Safe by default.** The HTTP and Next.js helpers return only the code and an incident id to
  clients, never messages, stack traces or file paths.
- **Honest about limits.** If Callsign cannot prove that an expression creates an error, it leaves
  it alone. See [Limits of static analysis](supported-patterns.md#limits-of-static-analysis).

## Codes and incident ids

The two are different and work together:

| | Error code | Incident id |
|---|---|---|
| Example | `APP-8F29C2A1` | `01M98Y1JXQXC2Y72EZ8C` |
| Identifies | *Where* in the code a failure comes from | *One occurrence* of a failure |
| Created | Once, by `callsign generate` | Each time an error is handled, by `createIncidentId()` |
| Use it to | Find the line with `callsign inspect` | Find the matching entry in your logs |

Incident ids are 20 characters: 10 encode the time and 10 are random (Crockford base32, similar to
a ULID), so they sort by time.
