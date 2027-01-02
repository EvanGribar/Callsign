# Compatibility and stability

**In short:** from 1.0, anything on the list below only changes in a way that keeps existing
projects, scripts and agents working, until the next major version. New things can be added in
any release, and a release can find errors an earlier one missed, so pin the version in CI. A change that breaks something on the list needs a major version and a migration
path. Every release made so far is replayed against the current build in CI, so the promise is
tested, not just written down.

Callsign is used by people, by CI jobs and by coding agents, and other tools may build on it. They
should be able to trust what follows. The promise covers every 1.x release. The 0.x releases followed
the same rules as a goal, and 1.0 still reads what every one of them wrote: see
[Upgrading from a 0.x release](install.md#upgrading-from-a-0x-release).

**Contents:** [What is covered](#what-is-covered) · [What may change](#what-may-change) ·
[Changing a file format](#changing-a-file-format) · [Deprecation](#deprecation) ·
[How it is tested](#how-it-is-tested) · [For tools that build on Callsign](#for-tools-that-build-on-callsign)

## What is covered

| Surface | The promise within a major version |
|---|---|
| **Identifiers** | A published code keeps meaning the same error site, and is never reused or renumbered. The syntax `NAMESPACE-8HEX` does not change. |
| **CLI commands and flags** | A command or flag that shipped is not removed or renamed, and keeps its meaning. Defaults do not change in a way that makes a passing project fail (better detection can: see [What may change](#what-may-change)). |
| **Exit codes** | `0` success, `1` a problem was found, `2` Callsign could not run. |
| **`--json` output** | The envelope (`schemaVersion`, `cliVersion`, `command`, `ok`, `error`) and every field that shipped stay, with the same JSON types. New fields may appear, so consumers must ignore fields they do not know. |
| **Error types** | The `error.type` values in the [CLI reference](cli.md#json-output) are not renamed or removed, and keep their exit code. New ones may be added, so handle an unknown one by its exit code. |
| **Issue types and fix actions** | `check` issue `type` values and fix `action` names are not renamed or removed. New ones may be added in a minor version, so handle an unknown one as "a problem to show". |
| **Files in your repository** | `callsign.config.json`, `.callsign/errors.json`, `.callsign/baseline.json` and release manifests written by any earlier release of the same major version are read by every later one, and reconciling them never changes a code. |
| **`@callsign-dev/runtime`** | Every export of every subpath (`.`, `/http`, `/next`, `/next/client`, `/observability`, `/express`, `/hono`, `/fastify`), in ESM and CommonJS, keeps its name and kind (function, class, constant). The attached code stays under `Symbol.for("callsign.code")`, and the runtime stays free of dependencies. |
| **Configuration** | Every option in [`config.schema.json`](../spec/schemas/config.schema.json) keeps its name, meaning and default. |
| **Native runtime libraries** | The documented functions and constants of the [Python, Go, Java/Kotlin, C#, PHP and Ruby libraries](languages.md) keep their names, parameters and package names. New optional parameters may appear. |
| **GitHub Action** | Every [input and output](github-action.md) keeps its name, meaning and default. |
| **MCP server** | The tools `callsign_inspect`, `callsign_context`, `callsign_check`, `callsign_diff` and `callsign_list` keep their names and arguments, and stay read-only. Fields in their results are not removed or renamed. |
| **HTTP responses** | The RFC 9457 body (`code`, `incidentId`) and the telemetry key `callsign.code`. |
| **The spec** | The rules in [the specification](spec.md) and the schemas in [`spec/schemas/`](../spec/schemas/). |

The machine-readable parts are the [JSON Schemas](../spec/README.md) in `spec/schemas/`
(configuration, registry, manifest, baseline, `inspect --json`, `check --json`, `diff --json`,
`exposure --json`, problem details). All of them are stable from 1.0. Other commands'
`--json` results follow the same rules but have no schema yet; their fields are protected by the
tests described below.

## What may change

These are not covered, and may change in any release:

- **Human-readable output** (text printed without `--json`, wording of messages and `instructions`).
  Scripts and agents should read `--json`.
- **What Callsign finds.** Detection gets better over time: a release may identify error sites that
  were ambiguous before, so a registry can gain `active` codes. It never removes or renumbers an
  existing code, and a site that already has a code keeps it. **`check` can then fail on a project that
  passed before,** because a newly found error has no code yet: run `callsign generate` when you
  upgrade, and pin the version in CI so this happens only when you choose to. See [Supported patterns](supported-patterns.md).
- **New fields, commands, flags, issue types, config options and runtime exports.** Adding is always
  allowed. Older Callsign versions reject config options they do not know, so a project that uses a
  new option needs that release or later; the registry, manifest and baseline formats have their
  own version number, described next.
- **Failure candidates** (`scan --failures` and its `failures` JSON object). The report is experimental: the classification, fields and wording may change. (Explicit
  [failure annotations](failure-annotations.md) are stable.)
- **`callsign annotate`**, its plan files and its `--json` result. It is experimental, like the
  candidates it works from. The annotations it writes are stable.
- **What the language server offers in an editor** (`callsign lsp`): the command stays, but which
  diagnostics, hovers and actions it provides may grow or change.
- **The `@callsign-dev/cli` library entry point** (`import ... from "@callsign-dev/cli"`). It exists for this
  repository's own tests and tools, and is not a stable API. Use the command line with `--json`.
- **Anything undocumented**, including internal file layouts under `.callsign/` that are not the
  registry, baseline or manifests, and the cache directories Callsign may create.
- **Supported Node.js versions.** Dropping a Node version that has reached end of life is a minor
  change and is announced in the changelog.

## Changing a file format

The registry and the manifest carry `schemaVersion`, and the baseline carries `version`. They are
`1` today, except a registry or manifest that holds an explicit [failure site](failure-annotations.md),
which is `2` (see below). The rules for changing them:

1. **Adding an optional field** to a command result needs no new version. Adding one to the
   registry, manifest or baseline (which reject unknown fields, on purpose) does need one, because
   an older Callsign would call the file invalid.
2. **A version bump only comes with a major release,** with one exception: a format that is bumped
   **lazily**, only for a project that turns on a new opt-in feature, may do so in a minor release.
   Failure sites are that case: a registry with none stays `1` and byte-identical, the first
   failure site makes it `2`, and it stays `2` permanently (even if every failure site is later
   retired). A release manifest uses `schemaVersion` 2 only when that release contains active
   failure sites, and reverts to `1` when none remain. Older releases refuse a `2` with
   "written by a newer Callsign: upgrade".
   Otherwise, a new major reads the previous format as
   well, for at least one full major version, so an upgrade never forces a project to convert first.
3. **Conversion is a command, not a hand edit.** A release that introduces a new format version
   ships `callsign migrate`, which converts the files in place, is safe to repeat, and changes no
   code. `callsign doctor` reports files that are in an older format and says to run it.
4. **A file from a newer Callsign is refused, not repaired.** If a file's version is higher than the
   running CLI knows, every command that reads it stops with "written by a newer Callsign: upgrade
   Callsign". The fix hint never suggests regenerating it, because that could discard history.
   (`check --json` reports `registry-invalid` or `baseline-invalid`; other commands exit `2`.)
5. **Codes are never reinterpreted.** No migration may drop a code, change a code's text, or turn a
   `retired` code `active` or back.

Rule 4 is already in force and tested. Rules 2 and 3 describe what a future format change must
ship; there is no `migrate` command yet because no format has changed.

## Deprecation

A command, flag, field or export that is going away is first marked deprecated for at least one
minor release: documented as deprecated here and in the changelog, and (for command line use)
printing a notice on stderr, never on stdout, so `--json` output stays clean. It is removed in the
next major version at the earliest. Older spellings that still work today, such as the config key
`"strict": true`, stay accepted.

## How it is tested

Four automated checks run on every pull request.

1. **Replay of every past release** (`packages/cli/test/compat.test.ts`). `compat/releases/<version>/`
   holds, for each release, what that release's own packages produced: a project with its config,
   registry, manifest and sources; the key path and JSON types of every `--json` result; and the
   exports of every runtime subpath. The records come from the published tarballs with
   `scripts/compat-capture.mjs`, and are never edited. The test replays all of them against the
   current build and fails if a code changed or went missing, if a `--json` field vanished or
   changed type, or if a runtime export disappeared.
   Every published release has a record except v0.3.0, which never had tarballs to install (v0.3.1
   replaced it the same day). The test also checks that a registry without failure sites stays
   `schemaVersion` 1, byte for byte, and that a version 2 registry is never downgraded.
2. **Command surface** (`scripts/skill-compat.mjs`, records in `compat/cli-surface/`). Every command
   and flag any release shipped must still exist.
3. **Every other public name** (`scripts/stable-surface.mjs`, recorded in
   `compat/stable-surface.json`): error types, exit codes, issue types, fix actions, configuration
   options with their values and defaults, MCP tools and arguments, Action inputs with their
   defaults, and the native libraries' functions. A missing or changed one fails the test, and a new
   one has to be recorded on purpose.
4. **The spec** (`packages/cli/test/spec.test.ts`). Everything the CLI writes and prints validates
   against the JSON Schemas, and the schema enums match the code.

Newer-format handling is covered by `packages/cli/test/format-versions.test.ts`.

The release workflow records each new release automatically (`compat-capture.mjs`), so the next
release is tested against this one.

If one of these fails because of a change you meant to make, that change is a breaking one: either
find a compatible way, or hold it for the next major version and add it to the migration notes.

## For tools that build on Callsign

- Read `--json`, check `schemaVersion`, and ignore fields you do not know.
- Treat unknown `check` issue types and fix actions as "a problem", and show the issue's `message`
  and `instructions`.
- Validate files against [`spec/schemas/`](../spec/schemas/) and refuse a `schemaVersion` you do not
  know, rather than guess.
- Pin a Callsign version in CI (see [Install and upgrade](install.md)), and upgrade deliberately.
- Do not parse text output or import `@callsign-dev/cli`.
