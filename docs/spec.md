# The Callsign specification

**In short:** Callsign is an idea first and a TypeScript tool second. The idea: every place in a
program that creates an error gets a short, random, permanent code. The code is written next to the
error in the source, listed in a committed file, carried on the error at runtime, and attached to
whatever reports the error (an API response, a log line, a trace). This page describes exactly
what any implementation, in any language, has to do to be compatible. The TypeScript tools in this
repository are the reference implementation. If you only want to use Callsign, you do not need this
page.

Machine-readable parts live in [`spec/`](../spec/): JSON Schemas in `spec/schemas/` and test data
in `spec/conformance/`. This repository's test suite checks the schemas against what the reference
implementation actually writes and prints, so the spec cannot drift from the code unnoticed.

The words "must", "should" and "may" are used in the usual RFC 2119 sense. Where this page says
"the reference implementation", it describes what it does today, not something it plans to do.

**Contents:** [Why a spec](#why-a-spec) · [Identifiers](#1-identifiers) · [Registry](#2-the-registry) ·
[Lifecycle](#3-lifecycle) · [Finding errors](#4-finding-errors-and-the-provably-fresh-rule) ·
[Carrying a code](#5-carrying-a-code-at-runtime) · [Responses and telemetry](#6-responses-and-telemetry) ·
[Check](#7-check-and-fix-hints) · [Manifests and diff](#8-manifests-and-diff) ·
[Versioning](#9-versioning-and-compatibility) · [Conformance](#10-conformance)

## Why a spec

Codes are only useful if they mean the same thing everywhere: in a Python service and a
TypeScript front end, in last year's release and this year's, to a person and to an agent. The
spec pins down the parts that have to agree (code syntax, file formats, lifecycle rules, field
names) and leaves everything else (how you find errors in your language, how you rewrite source) to
each implementation.

## 1. Identifiers

An identifier (a "code") is `<NAMESPACE>-<SUFFIX>`.

- **Namespace:** 2 to 10 characters from `A-Z0-9`, starting with a letter. It names an app or
  package (`APP`, `SHOP`, `API2`). Chosen by the project, stored in the configuration and the
  registry. In a monorepo each package may have its own namespace.
- **Suffix:** exactly 8 characters from `0-9A-F`, upper case (32 bits).
- **Whole code:** matches `^([A-Z][A-Z0-9]{1,9})-([0-9A-F]{8})$`. Implementations must be strict:
  lower case, other lengths and surrounding whitespace are not codes.

```text
APP-8F29C2A1      SHOP-140FC1D9
```

**Generation.** The suffix must be random, from a cryptographically secure source, and must not be
derived from the file, function, message or position of the error. This is deliberate: a code that
depends on where the error is would change when the code moves, which defeats its purpose. A
generator draws again until the code collides with no code the project has ever used (see
[Lifecycle](#3-lifecycle)); the reference implementation gives up after 1000 draws.

**Persistence.** Once assigned, a code never changes and is never reused, even after the error is
deleted.

**Meaning.** A code identifies one error site, not one occurrence. Occurrences are told apart by an
*incident id*, which is separate and optional (see [section 5](#5-carrying-a-code-at-runtime)).

## 2. The registry

The registry is a JSON file committed with the source (`.callsign/errors.json` by default).
Schema: [`registry.schema.json`](../spec/schemas/registry.schema.json).

```json
{
  "schemaVersion": 1,
  "namespace": "SHOP",
  "errors": {
    "SHOP-140FC1D9": {
      "status": "active",
      "file": "lib/payments.ts",
      "symbol": "processPayment",
      "kind": "Error",
      "message": "Payment provider unavailable"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `schemaVersion` | `1`, or `2` once the registry holds a failure site (see below) |
| `namespace` | The project's namespace. Every code must start with it (see the monorepo note below). |
| `errors` | Object keyed by code |
| `status` | `active` (the code is in the source) or `retired` (it is not) |
| `type` | Optional. Absent for errors; `failure-site` for an explicitly marked failure site. Only in `schemaVersion` 2 |
| `file` | Project-relative path, forward slashes |
| `symbol` | The enclosing function or method name, or `null` |
| `kind` | The error class name, such as `Error` or `PaymentDeclined`, or `null` |
| `message` | The message when it is plain static text, else `null` |

**Failure sites and version 2.** A registry whose entries are all errors is `schemaVersion` 1 and
is byte-identical to what earlier releases wrote. The first failure site (an explicit
`// callsign:failure` mark, see [Failure annotations](failure-annotations.md)) makes a writer use
`schemaVersion` 2 and set `type: "failure-site"` on that entry. A registry that is version 2 stays
version 2 for good, even after every failure site is retired: it is never downgraded, and retired
failure sites are kept like retired error codes. A version 1 file with a `type` is invalid. A reader
that only knows version 1 stops with "written by a newer Callsign: upgrade". Failure sites use the
same code format, lifecycle and rules as errors; their `kind` is `annotation` and `message` is the
label text of the mark.

**Line independence.** The registry must not contain line numbers or character offsets.
Inserting a line above an error must not change the file. This keeps merges clean and keeps the
file stable between commits. (Line numbers appear only in release manifests, which are never
edited; see [section 8](#8-manifests-and-diff).)

**Deterministic serialization.** Codes sorted in plain string order, fixed field order, two-space
indent, trailing newline. Writing an unchanged registry must produce byte-identical output, and
must not touch the file.

**Unknown content.** The reference implementation rejects unknown fields in the registry. A
registry that does not validate is an error, not something to repair silently.

**Merge conflicts.** Because the registry is one file edited on many branches, a conflicted file
is handled by combining both sides: every code from either side is kept (so none can be reused),
and where both sides have a code, `active` beats `retired`. Then the registry is rebuilt from the
merged source. The namespace may not differ between the two sides.

**Monorepos.** One registry per package, each with its own namespace; codes from different
packages never collide because namespaces differ. See [Monorepos](monorepos.md).

## 3. Lifecycle

Every code in the registry is in one of two states.

| State | Meaning |
|---|---|
| `active` | The code is present in the source at the location the registry names |
| `retired` | The code was once active, and no site carries it now |

The rules, which an implementation must follow when it reconciles source with the registry
(`generate` in the reference implementation):

1. A code found in source and not in the registry is added as `active`.
2. A code found in source and in the registry stays `active`; its `file`, `symbol`, `kind` and
   `message` are updated to match the source. (A move or an edit keeps the code.)
3. A code in the registry and no longer in source becomes `retired`. It is **never deleted**.
4. A retired code that reappears in source becomes `active` again (for example after a revert).
5. A retired code is never handed out again. New codes must avoid every code in the registry,
   active or retired.
6. If one code appears at several sites (a copy-paste), it is a **duplicate**. The registry keeps
   its record at the original site. Duplicates are reported as problems, never silently
   accepted. A repair gives the copies new codes and leaves the original alone; when the original
   cannot be determined with certainty, the repair declines and a person decides.

A file or function rename is therefore not a lifecycle event: the code stays `active`, and only its
`file` or `symbol` changes. Retirement means the error itself is gone.

## 4. Finding errors and the provably fresh rule

How an implementation finds errors depends on the language, so the spec does not prescribe a
parser. It does prescribe one principle, which is what makes codes trustworthy:

> **A site gets a code only if it provably creates a new error object each time it runs.**

A code is attached to an error *object* at runtime. If a site might return a shared or cached
error object, or might re-throw one made elsewhere, then attaching a code there would give a
single object a second, wrong identity, or put a code on an error someone else owns. So an
implementation must be conservative:

- A site that provably creates a fresh error (a constructor call on a known error class, a call to
  a factory whose every path returns a new error, and so on) is **identified**.
- A site that looks like it raises an error but cannot be proven fresh (a re-throw, a call to an
  unknown function, a value that may have been assigned twice) is **ambiguous**. It is reported,
  never given a code and never rewritten, and by default never fails a check.
- Code not analyzed (excluded files, files that fail to parse) is reported, not guessed about.

**Enforcement levels.** A project chooses what ambiguity means for its checks:
`default` reports ambiguous sites without failing; `strict` fails on every one; `baseline` fails
only on ambiguous sites not already recorded in the baseline file ([schema](../spec/schemas/baseline.schema.json)).
A baseline entry is `{file, symbol, expression}`: like the registry, it has no line numbers. It is
matched by those three values, and identical entries count individually. An entry that no longer
matches anything is stale and is reported.

What the TypeScript implementation recognizes is listed in [Supported patterns](supported-patterns.md).
Another implementation may recognize more or fewer patterns; it must follow the rule above for the
patterns it does recognize.

**Opt-out.** A site may be marked as intentionally unlabelled (the reference implementation uses a
`// callsign-ignore` comment). Such sites are neither identified nor ambiguous.

**Where the code lives in source.** The code is written at the error site, wrapping the
expression that creates the error. In TypeScript:

```ts
throw identify(new PaymentError("Card declined"), "SHOP-33D3BBEB");
```

Another language may use whatever fits it (a decorator, an annotation, a constructor argument), as
long as: the literal code is visible in the source next to the error, the rewrite does not change
the error's type, message, stack or behavior, and the wrapped expression still evaluates to the
same error.

## 5. Carrying a code at runtime

A runtime library lets a program read the code back from an error. Requirements:

- **Attach:** `identify(error, code)` stores the code on the error and returns the *same* error.
  It must not change the error's type, message, stack or `cause`. It must never throw: if the
  error cannot carry a property (it is frozen, a primitive, or exotic), it returns the error
  unchanged.
- **Empty codes are ignored:** calling `identify(error, "")` (or a `null`/non-string code where
  permitted by the host language) is a no-op that returns `error` unchanged, leaves `isIdentified`
  false, and does not lock the error against a later non-empty code.
- **First code wins:** an error that already carries a non-empty code keeps it.
- **Read:** `getErrorCode(error)` returns the non-empty code stored directly on the error, or
  nothing. It must never invent a code and never throw. A code inherited from a prototype,
  produced by a getter, or stored as an empty string does not count.
- **Find through causes and multi-error containers:** `findErrorCode(error)` checks the current
  error first, then its primary cause or context (`cause` in JavaScript/Ruby, `__cause__` or
  unsuppressed `__context__` in Python, `Unwrap() error` in Go, `InnerException` in .NET,
  `getCause()` in JVM, `getPrevious()` in PHP), and then multi-error container children in
  declared order where the language has standard multi-error containers (`AggregateError.errors`
  in JavaScript, `BaseExceptionGroup.exceptions` in Python, `Unwrap() []error` in Go,
  `AggregateException.InnerExceptions` in .NET).
- **Depth limit and cycle protection:** `findErrorCode(error)` bounds traversal to a default
  depth of `10` (inspecting depths `0..10` and stopping before depth `11`), tracks visited error
  objects by identity so cycles terminate without infinite recursion or looping, and never throws
  or panics on exotic objects or throwing getters.
- **Invisible:** the code must not appear in the error's enumerable properties or in its JSON
  form, so adding Callsign does not change what a serialized error looks like.
- **No dependencies.** The runtime must be small enough to ship to browsers and edge runtimes, and
  must not pull in third-party code.

In JavaScript the code is stored under the global symbol `Symbol.for("callsign.code")` as a
non-enumerable, own data property. Because the symbol is global, two copies of the package in one
app still agree.

An **incident id** names one occurrence, as opposed to one error site. It is optional, generated
at runtime and never stored in the registry. The reference format is 20 characters of Crockford
base32: 10 encode the time in milliseconds, 10 are random, so ids sort by time
(`^[0-9A-HJKMNP-TV-Z]{20}$`).

## 6. Responses and telemetry

**HTTP error responses** use RFC 9457 (Problem Details for HTTP APIs), with the code in a `code`
extension member and the incident id in `incidentId`:

```json
{
  "type": "about:blank",
  "title": "Internal Server Error",
  "status": 500,
  "code": "SHOP-140FC1D9",
  "incidentId": "01KC9Z3Q5RA8M2T4V6W7"
}
```

Schema: [`problem-details.schema.json`](../spec/schemas/problem-details.schema.json). Requirements:

- Content type `application/problem+json`; `status` is an HTTP error status (400 to 599).
- `code` is present only when the error (or something in its cause chain) is registered; it is
  never made up. `incidentId` is optional.
- A public response carries only what is safe for a client: status, a generic title, the code and
  the incident id. The error's own message, stack and source location must not be included unless
  the application explicitly adds them.

**Telemetry.** Wherever a system records an error, the code goes under the one name
**`callsign.code`**: a span attribute, an event tag, a log field, an event property. A consumer
can then filter every signal with the same key. The reference implementation provides helpers for
Sentry (tag, optionally the grouping fingerprint), OpenTelemetry (span attribute), Pino (log
field) and PostHog (event property). Helpers must never throw and must never drop or alter the
event they annotate beyond adding the attribute.

## 7. Check and fix hints

A conforming tool can verify that source, registry and baseline agree, and say how to fix what
does not. The reference command is `callsign check`; its machine-readable result is
[`check-result.schema.json`](../spec/schemas/check-result.schema.json).

Issue kinds (`type`):

| Type | Meaning |
|---|---|
| `parse-error` | A file could not be parsed |
| `missing-identifier` | A provably fresh error has no code yet |
| `duplicate-identifier` | One code appears at more than one site |
| `invalid-identifier` | A code in source is malformed or has the wrong namespace |
| `registry-missing` | There is no registry |
| `registry-invalid` | The registry does not validate, or its namespace disagrees with the configuration |
| `registry-conflict` | The registry has unresolved merge conflict markers |
| `registry-out-of-date` | The registry does not match the source (a code to add, update, retire or reactivate) |
| `unresolved-error` | An ambiguous site, reported under `strict` or, if not baselined, `baseline` enforcement |
| `baseline-missing` | `baseline` enforcement is on but there is no baseline file |
| `baseline-invalid` | The baseline file does not validate |
| `baseline-stale` | A baseline entry no longer matches any ambiguous site |
| `retired-code-reused` | A retired code is on an error that is not the one it was retired from |
| `registry-code-removed` | (compared with a base) A code that was in the registry at the base is missing now |
| `registry-history-modified` | (compared with a base) A retired record, or the namespace, differs from the base |
| `identifier-changed` | (compared with a base) A code that was active at the base was replaced by a new code on the same error |
| `integrity-base-unavailable` | A base was requested but its registry could not be read |
| `stale-code-reference` | (exposure `strict` only) A failure annotation's function shows an older, retired code of the same failure and not its current one |

A check passes (`ok: true`) only when it reports no issues. Every issue carries a **fix hint**:

| Field | Meaning |
|---|---|
| `action` | A stable name for the fix, such as `generate`, `remove-duplicate-identifier`, `restore-registry`, `prune-baseline` |
| `command` | The command that applies the fix, or `null` when a file has to be edited first |
| `autoFixable` | `true` when running `command` alone fixes the issue |
| `instructions` | The same thing in one sentence, readable by a person or an agent |

At the top level of the result, `autoFixable` is `true` only when every issue is fixed by the
reconcile step alone (the `generate` action). Issue types and action names are stable: new ones may
be added in a minor version, and existing ones are not renamed or removed within a major version.

**Registry history is append-only.** A code is never deleted, never rewritten once retired, and
never given to a different error. A conforming tool refuses a retired code on an error that is not
the same one (same type, and the same function or the same message; a moved file is the same
error). Given a base revision, it also compares the registry with the one committed at the merge
base and reports removed codes, edited retired records or namespace, and an error whose code was
swapped for a new one. The result's `integrity` property names what was compared.

**A fix must never mask a problem.** Hints for a missing or damaged registry or baseline say to
restore it from version control, never to regenerate it to make the check pass; hints for
ambiguous sites say to make the error provable or mark it, never to baseline it to get green.

Other properties of the reference result: `scope` says whether the whole project or only files
changed since a git revision were reported (a changed-only check falls back to a full one, and
says why, when it cannot list changes), `enforcement` echoes the level used, and `summary` counts
files, error sites, identified and ambiguous sites.

**Exit codes** are part of the CLI contract: `0` success, `1` the command ran and found a problem,
`2` the tool could not run (invalid configuration, unreadable registry, usage error).

## 8. Manifests and diff

A **release manifest** is a frozen snapshot of the active codes at one release. Schema:
[`manifest.schema.json`](../spec/schemas/manifest.schema.json).

```json
{
  "schemaVersion": 1,
  "namespace": "SHOP",
  "release": "1.4.0",
  "commit": "6e75885a1b2c3d4e5f60718293a4b5c6d7e8f901",
  "errors": {
    "SHOP-140FC1D9": { "file": "lib/payments.ts", "line": 42, "symbol": "processPayment", "kind": "Error", "message": "Payment provider unavailable" }
  }
}
```

A manifest is `schemaVersion` 1, or 2 when it records a failure site (then those entries carry `type: "failure-site"`). A manifest adds `line` to each entry, because a manifest is written once and never edited, so line
numbers cannot cause merge conflicts and are useful when someone later asks "where was this code in
1.4.0?". A tool must refuse to write a manifest unless the check passes, so a manifest never
records an unregistered, duplicated or stale code. `commit` is the source revision, or `null` when
it is unknown.

A **diff** compares two sets of codes (two manifests, two git revisions of the registry, or one of
those against the working tree) and sorts every code into one of: **added**, **retired**,
**relocated** (moved to another file or function, same kind and message), **modified** (kind or
message changed, possibly also moved) or unchanged. Schema:
[`diff-result.schema.json`](../spec/schemas/diff-result.schema.json).

## 9. Versioning and compatibility

- Every file format and JSON result has a `schemaVersion` (the baseline calls it `version`) that is
  `1` today, except the registry and release manifests, which are `2` once they hold a failure site. A change that makes old files invalid raises it. Readers must refuse a version they do
  not know rather than guess: a version newer than the reader's means "written by a newer
  implementation, upgrade", and the reader must not rewrite or regenerate the file.
- A new version is introduced only with a new major version of the spec, together with a documented
  migration, and the previous version stays readable for at least one major version. The full
  policy, including what the reference implementation promises about its CLI, JSON output, runtime
  exports and configuration, is in [Compatibility and stability](compatibility.md).
- Within a version, new optional fields may appear in command results. Consumers must ignore
  unknown properties of command results. The registry, manifest and baseline files are strict:
  they have a fixed set of fields.
- Codes are forever. A new version of the spec may change how codes are found, never what a
  published code refers to.
- This spec is versioned together with the reference implementation, and is **stable from 1.0**: for
  all of 1.x the rules here, the file formats and the schemas in `spec/schemas/` change only by the
  additions this section allows. `schemaVersion` 1 and 2 are both final. Parts marked experimental
  elsewhere (failure candidates) are not in this spec.

## 10. Conformance

An implementation is compatible when it:

1. Reads and writes registries, manifests and baselines that validate against the schemas in
   `spec/schemas/`, with the serialization rules above.
2. Accepts and rejects the identifier vectors in `spec/conformance/identifiers.json`.
3. Follows the lifecycle rules in section 3 and the provably-fresh rule in section 4.
4. Carries the code through `identify`, `getErrorCode`, `isIdentified` and `findErrorCode` as in
   section 5, passing the applicable vectors in `spec/conformance/runtime-contract.json`, and uses
   the field names in section 6.
5. Reports the issue kinds and fix-hint shape in section 7 if it offers a check.

`spec/conformance/valid/` and `spec/conformance/invalid/` hold example documents, named by the
schema they belong to (`registry-…`, `manifest-…`, `baseline-…`, `inspect-result-…`,
`check-result-…`, `diff-result-…`, `problem-details-…`, `exposure-result-…`). A valid file must pass its schema and an invalid one must
fail it. Any JSON Schema 2020-12 validator will do; the reference implementation uses Ajv. To add a
case, drop a file in the right folder; the test in `packages/cli/test/spec.test.ts` picks it up.

What the spec does not cover: how source is parsed, how a language is rewritten, what the CLI's
other commands (`init`, `doctor`, `list`) print, and any hosted service. Callsign has no server;
everything above works from files in your repository.
