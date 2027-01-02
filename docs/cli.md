# CLI reference

**In short:** you mostly need four commands. `generate` adds codes to new errors, `check` (in CI)
makes sure nothing is missing, `inspect <code>` tells you where an error lives, and `manifest`
records every code's location when you ship a release (`diff` then shows what changed between
releases). `doctor` checks the whole setup and says how to fix what is missing. Every command can
print JSON for scripts and coding agents.

| Command | Purpose | Changes files? |
|---|---|---|
| [`callsign init`](#init) | Create `callsign.config.json` and report what Callsign would identify | Creates the config if missing |
| [`callsign setup`](#setup) | One step from "installed" to "`check` passes in CI": config, identifiers, a CI check and agent instructions | Yes |
| [`callsign scan`](#scan) | List every supported error location | No |
| [`callsign annotate`](#annotate) | Add [failure annotations](failure-annotations.md) after review (`--plan`, then `--apply`) | Yes with `--apply` (not with `--dry-run`) |
| [`callsign generate`](#generate) | Assign codes to new errors and update the registry | Yes (not with `--dry-run`) |
| [`callsign check`](#check) | Validate codes and registry, with a fix for each problem; exit 1 on problems | Only with `--fix` or `--sarif-file` |
| [`callsign doctor`](#doctor) | Check the whole setup (packages, config, registry, CI, agent instructions, monitoring, framework adapters) and say how to fix each problem | Only with `--fix` |
| [`callsign baseline`](#baseline) | Record existing ambiguous locations so only new ones fail ([baseline enforcement](#enforcement-levels)) | Yes (not with `--dry-run`) |
| [`callsign recover`](#recover) | Rebuild a lost or damaged registry from git history and release manifests, losing no code | Yes (not with `--dry-run`) |
| [`callsign inspect <code>`](#inspect) | Look up one code | No |
| [`callsign exposure`](#exposure) | Check, from source only, that each failure annotation's code is written in its function; exit 1 on violations or parse errors | No |
| [`callsign context [codes...]`](#context) | Everything to debug one or more codes in one answer: location, source, history, release and a telemetry event | No |
| [`callsign list`](#list) | List registered codes | No |
| [`callsign manifest`](#manifest) | Snapshot codes and their lines for a release | Only with `--out` |
| [`callsign diff <from> [to]`](#diff) | Show codes added, retired, relocated or modified between releases or branches | No |
| [`callsign eject`](#eject) | Remove Callsign: unwrap `identify()` calls, remove runtime imports, and clean up setup artifacts | Yes (not with `--dry-run`) |
| [`callsign lsp`](#lsp) | Start the Language Server Protocol (LSP) server over stdio for real-time editor diagnostics, quick fixes, hover, and definitions | Editor-driven (via workspace edits) |
| [`callsign mcp`](#mcp) | Start a local, read-only Model Context Protocol (MCP) server over stdio: `inspect`, `context`, `check`, `diff` and `list` for coding agents | Never (read-only) |

Run the CLI that is installed in your project: `npx --no -- callsign <command>` or
`pnpm exec callsign <command>` (see [why](install.md#why-npx---no)).

In a monorepo where packages have their own `callsign.config.json`, running at the workspace root
runs every package's project and groups the results by project; see [Monorepos](monorepos.md#running-at-the-root).

## Global options

| Option | Meaning |
|---|---|
| `--cwd <dir>` | Project root (default: the current directory). Callsign reads `callsign.config.json` from here and never touches files outside it. |
| `--json` | Print one machine-readable JSON document to stdout instead of text. Accepted by every command except the `lsp` and `mcp` servers. |
| `--compact` | With `--json`: print it on one line. `check` also lists each distinct fix once, in a top-level `fixes` map, and gives every issue a `fixKey` into it instead of its own `fix`. |
| `--version`, `-V` | Print the version |
| `--help`, `-h` | Print help for the CLI or a command |

## Exit codes

Exit codes are part of the public contract.

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | The command ran and found a problem: validation failed, a code was not found or is malformed, or `generate` could not finish cleanly |
| `2` | Callsign could not run: invalid configuration, unreadable or invalid registry, a path outside the project, a usage error, or an internal error |

## JSON output

Every `--json` result is one object with a shared envelope:

```json
{ "schemaVersion": 1, "cliVersion": "1.0.1", "command": "check", "ok": true, "...": "command-specific fields" }
```

`cliVersion` is the version of Callsign that printed the result.

- `schemaVersion` changes only on a breaking change to the output.
- `ok` matches the exit code: `true` for 0, `false` otherwise.
- Paths are relative to the project root and always use `/`.
- Lines and columns are 1-based.

When a command cannot run (exit code 2), the result carries an `error` instead:

```json
{
  "schemaVersion": 1,
  "cliVersion": "1.0.1",
  "command": "generate",
  "ok": false,
  "error": {
    "type": "config-invalid",
    "message": "callsign.config.json is invalid",
    "details": ["namespace: namespace must be 2-10 uppercase letters or digits, starting with a letter (e.g. APP)"]
  }
}
```

| `error.type` | Meaning |
|---|---|
| `config-invalid` | `callsign.config.json` is not valid JSON or fails validation |
| `registry-invalid` | The registry is not valid JSON or fails validation |
| `outside-project` | A configured or given path resolves outside the project root |
| `baseline-invalid` | The baseline file is not valid JSON or fails validation |
| `manifest-not-found` | (`inspect --manifest`/`--release`, `context --release`/`--manifest`) The manifest file or release cannot be found |
| `manifest-invalid` | (`inspect --manifest`/`--release`, `context --release`/`--manifest`, `diff`) The manifest file is not valid JSON or fails validation |
| `diff-source-not-found` | (`diff`) The `<from>` or `[to]` release, manifest file, or git revision cannot be found |
| `usage` | The command line itself is wrong (a missing required argument or option, an unknown flag, an invalid flag value, or conflicting flags), or a path the command needs cannot be read or written. With `--json` this is the same envelope, on stdout, and nothing is written to stderr |
| `event-invalid` | (`context --event`) The event file is missing, not a regular file, over 8 MB, or not a JSON object |
| `workspace-root` | (`annotate`, `manifest`) Run at a workspace root; run in a single package with `--cwd <package>` |
| `internal` | Anything else; please report it |
| `invalid-identifier` | (`inspect`, exit 1) The argument is not a well-formed code |
| `not-found` | (`inspect`, exit 1) The code is not in the registry |
| `not-in-manifest` | (`inspect --manifest`, exit 1) The code is not in the given release manifest |
| `no-code` | (`context`, exit 1) No code was given and the `--event` carries no Callsign code |
| `registry-inconsistent` | (`manifest`, exit 1) `check` does not pass; the `issues` field lists why |

### Error locations

Commands that report places in the source use this shape (a *site*):

```json
{
  "file": "lib/payments.ts",
  "line": 20,
  "column": 11,
  "symbol": "processPayment",
  "kind": "Error",
  "message": "Payment provider unavailable",
  "code": "SHOP-140FC1D9"
}
```

| Field | Meaning |
|---|---|
| `symbol` | The name of the enclosing function or method (`Class.method` for class methods, `default` for an anonymous default export), or `null` when there is none |
| `kind` | The error's class, such as `Error`, `TypeError` or a custom class like `PaymentDeclined` (for a factory call, the class it creates), or `null` when unknown |
| `message` | The message when it is a plain string literal, otherwise `null` |
| `messagePattern` | For a template literal with substitutions, its fixed text with each `${…}` left as a placeholder, for example `Order ${…} not found`; otherwise `null`. Nothing is evaluated. Read from source only: never stored in the registry or manifests, and `message` stays `null`. `inspect` shows it too (for active codes). |
| `code` | The code at this location, or `null` if it has none yet |

---

## init

```bash
callsign init [--namespace <NS>] [--json]
```

Creates `callsign.config.json` if it does not exist (namespace defaults to `APP`, test and spec
files excluded), then scans the project and reports what it found. An existing config is never
overwritten, and `--namespace` is ignored when one exists. Changes no source files.

Exit 1 if any file fails to parse. JSON fields: `configPath`, `configCreated`, `namespace`,
`summary` (the [`scan`](#scan) counts, without `sites`), `advice` and `languages`.

**Unproven throws.** Some `throw` statements look like they raise an error, but Callsign cannot
prove they create a new one (`throw new C("x")` where `C` is a variable, or a conditional
constructor). It leaves those alone, and by default [`check`](#check) passes over them. `init`
counts them so that the choice is made on day one rather than discovered later. `advice` has:

| Field | Meaning |
|---|---|
| `unprovenThrows` | How many throws are unproven (the `ambiguous` count of `summary.throwSummary`) |
| `examples` | The first five: `{ file, line, expression, reason }`. `callsign scan --json` lists all of them |
| `enforcement` | The level the config has now (`default`, `strict` or `baseline`) |
| `recommended` | The current enforcement level when there are none or the config already enforces (`strict` or `baseline`); `strict` for five or fewer (resolve them, then keep new ones out); `baseline` for more (accept today's, fail only on new ones) |
| `reason` | One sentence saying why |
| `nextSteps` | What to do to adopt the recommendation. Empty when there is nothing to change |

`init` never changes `enforcement` itself: it is a policy for the project owner to set. See
[enforcement levels](#enforcement-levels).

## setup

```bash
callsign setup [--namespace <NS>] [--ci auto|none] [--no-agents] [--single-project] [--allow-unverified-runtime] [--json]
```

Everything between "the CLI is installed" and "`callsign check` passes in CI", in one command.
Safe to run again: it never overwrites a file it did not create.

1. **Config:** runs [`init`](#init). The namespace is `--namespace`, else made from the project name
   in `package.json`, `pyproject.toml` or `go.mod` (`@acme/billing-api` becomes `BILLINGAPI`), else `APP`.
2. **Identifiers:** runs [`generate`](#generate), which changes source files (review with `git diff`).
   In a project in another language it first confirms that the language's runtime library is
   installed, because the inserted calls need it; `--allow-unverified-runtime` goes ahead without.
3. **CI:** unless CI already runs `callsign check`, adds `.github/workflows/callsign.yml`, which uses
   the [Callsign action](github-action.md) pinned to the running version. Only in a GitHub
   repository; elsewhere it tells you the command to add. `--ci none` skips this.
4. **Agent instructions:** adds the "Error codes (Callsign)" block to `AGENTS.md` (or `CLAUDE.md`
   when that is the file you have), written for your package manager or `.callsign/cli/callsign.js`. `--no-agents` skips this.
5. **Check and what is left:** runs [`check`](#check) and [`doctor`](#doctor), and lists the open
   warnings: unproven throws (with the recommended enforcement level), web framework adapters,
   monitoring helpers.

At a workspace root with member packages, `setup` sets up the whole workspace instead: it creates a
shared root `callsign.config.json`, writes a thin `callsign.config.json` with `"extends": "//"` and
a unique namespace in each package that has scannable source files, runs `generate` in every
package, adds one root CI workflow and one root `AGENTS.md` section, and verifies everything with
`check`. Re-running is idempotent and never overwrites existing package configs or namespaces.
`--single-project` treats the whole repository as one project with one namespace instead. See
[Monorepos](monorepos.md#two-ways-to-set-it-up).

Exit 1 when identifiers could not be generated or the final check fails. JSON fields for a single
project: `namespace`, `packageManager` (`null` when none is detected, for example in non-JavaScript
projects), `runner`, `steps` (`{ id, status: done|skipped|failed, message, files }`), `init`,
`generate`, `check` and `nextSteps`. At a workspace root: `workspace` (`{ root, source }`),
`packageManager`, `runner`, `steps`, `workspaces` (one `{ dir, name, namespace, configCreated,
generate }` per package), `check` and `nextSteps`.

## scan

```bash
callsign scan [--failures [--secondary] [--expected]] [--json]
```

Lists every supported error location and its code, if any. Changes nothing.

`--failures` also reports [failure candidates](failure-candidates.md): catch blocks that swallow a
failure, failed HTTP requests and 5xx responses, classified as failure candidates or expected
outcomes. It is report only and experimental. Swallowed failures are the main list; failures that are only wrapped, reported or shown to the user are a lower-priority tier, listed with `--secondary`. `--expected` lists the expected outcomes too. With
`--json` the output gains a `failures` object; without `--failures` the output is unchanged.

JSON fields:

| Field | Meaning |
|---|---|
| `filesAnalyzed` | Number of source files scanned |
| `errorLocations` | Number of supported error locations |
| `unidentified` | Locations without a code |
| `identified` | Locations with a code in the project's namespace |
| `invalidIdentifiers` | Locations whose code is malformed or uses another namespace |
| `duplicates` | Number of codes that appear in more than one location |
| `sites` | Every location, as [sites](#error-locations) |
| `ambiguous` | Locations that look like errors but could not be proven, left unchanged: `{ file, line, column, symbol, expression, reason }`. See [ambiguous locations](supported-patterns.md#ambiguous-locations). |
| `throws` | Every `throw` statement scanned and what became of it: `{ file, line, column, symbol, expression, outcome, skipKind, reason, codes }`. See [throw accounting](#throw-accounting). |
| `throwSummary` | Counts of those outcomes, as in [throw accounting](#throw-accounting) |
| `problems` | Files that could not be read or parsed: `{ file, message }` |

Exit 1 if `problems` is not empty. Ambiguous locations are reported but never cause a failure.

## annotate

Add [failure annotations](failure-annotations.md#marking-after-review-callsign-annotate-experimental-opt-in) after review. Exactly one of:

- `callsign annotate --plan [--file F]` writes a review file (default `.callsign/annotation-plan.json`) of primary failure candidates, each with an `intent` field (`"user-facing"`, `"internal"`, or `"unspecified"`). Changes no source. Existing decisions and intents in the file are kept while the site's code is unchanged. Text output also prints non-zero counts of already-marked, experimental, and unsupported sites omitted from the plan.
- `callsign annotate --apply [--dry-run] [--file F]` adds a `// callsign:failure <label>` comment (or `// callsign:failure[user-facing] <label>` / `// callsign:failure[internal] <label>` when `intent` is set) for each entry with `decision: "accept"`. Writes files by default; pass `--dry-run` to preview without writing. `--write` is accepted as a deprecated no-op alias (cannot be combined with `--dry-run`).

`--json` output (`schemaVersion` 1, `command: "annotate"`): for plan, `mode`, `file`, `entries`, `pending`, `accepted`, `rejected`, `skippedExperimental`, `skippedUnsupported`, `alreadyMarked`; for apply, `mode`, `write`, `dryRun`, `pending`, `rejected`, `outcomes` (`{ key, file, line, label, status: annotated | would-annotate | skipped, reason? }`). Exit `0` (`ok: true`) on success, `1` (`ok: false`) when `--apply` skips one or more accepted entries, and `2` for a bad plan or config.

## generate

```bash
callsign generate [paths... | --staged] [--dry-run] [--fix-duplicates] [--fix-reused] [--json]
```

Wraps each [supported error](supported-patterns.md) that has no code in
`identify(<error>, "<NS>-XXXXXXXX")`, adds the runtime import where needed, and rewrites the
registry to match the source: new codes are added, changed entries updated, codes no longer in
source retired, and retired codes found again reactivated. Existing codes are never changed.
`--dry-run` reports the same result without writing anything. **The codes it shows are provisional
previews**: codes are random, and a real run mints different ones. Text output marks each one
`(provisional)` and ends with a notice; JSON has `provisional: true`, a `provisionalNotice`, and
`provisional: true` on every entry of `assigned`, `recoded` and `recodedReused` (`false` on a real run). Never quote
or document a dry-run code; read the real ones from the output of `callsign generate`.

By default every file is covered. With `paths`, or with `--staged` for what is in the git index (useful in
a pre-commit hook), only those files are rewritten. `--staged` cannot be combined with paths.

Safety rules:

- If **any** file fails to parse, `generate` changes nothing and lists the files under `problems`.
  A partial scan could otherwise retire codes that still exist in the unreadable file.
- Malformed codes are reported, never fixed automatically.
- Duplicate codes are reported. They are only changed with `--fix-duplicates`, and only when the
  original is clear (see [Duplicate codes](#duplicate-codes)). A duplicate never moves the
  original's registry entry to a copy.
- A retired code is never brought back for a different error. If source carries one, `generate`
  leaves the retired record as it is and reports it under `reused` (exit 1); `--fix-reused` gives
  that error a new code instead (see [Retired codes](#retired-codes)).
- A location where the name `identify` is shadowed by a local declaration is skipped with a reason
  rather than wrapped incorrectly.
- If git left merge conflict markers in the registry, `generate` combines both sides, keeping every
  code from either side (an active entry wins over a retired one), then rebuilds it from the merged
  source as usual. The JSON output says so with `registry.resolvedConflict: true`. See [Merge
  conflicts](configuration.md#the-registry-callsignerrorsjson).

When it adds the runtime import, `generate` uses `import` in ES modules (files with
`import`/`export`, `import.meta`, top-level `await`, `.mjs`/`.mts`, or TypeScript) and `require` in
CommonJS (files that call the global `require`, `.cjs`/`.cts`). Otherwise it follows the `type`
field of the nearest `package.json`. If `identify` is already taken, it imports it under
`callsignIdentify` or `__callsignIdentify`.

JSON fields:

| Field | Meaning |
|---|---|
| `dryRun` | Whether this was a dry run |
| `scope` | What was scanned: `{ mode: "full" }`, `{ mode: "staged", stagedFiles }` or `{ mode: "paths", paths }` |
| `provisional` | `true` with `--dry-run`: every code shown is a preview, not the code a real run assigns |
| `provisionalNotice` | The notice printed with `--dry-run`, or `null` on a real run |
| `assigned` | Newly identified locations, as [sites](#error-locations) with their new `code` |
| `restored` | Errors whose code was dropped by an edit and who got the same one back, as [sites](#error-locations). Only when the registry still records the code as active, it is nowhere in source, and exactly one uncoded error matches its type, file, function, error class and full message. The function must be unambiguous: not top-level code, not an anonymous callback, not a name two functions share. JavaScript, TypeScript, Python and Go only. These codes are real, also with `--dry-run` |
| `preserved` | Number of locations that already had a code |
| `filesChanged` | Source files rewritten (or that would be) |
| `skipped` | Locations left alone: `{ file, line, reason }` |
| `duplicates` | Each code still found in more than one place: `{ code, sites, original, copies, fixable, reason }`. `original` is the location the registry identifies as the original (`null` when Callsign cannot tell), `copies` the others, `fixable` whether `--fix-duplicates` would fix it, and `reason` explains the decision |
| `recoded` | Copies given a new code by `--fix-duplicates`: a [site](#error-locations) with its new `code`, plus `from`, the duplicated code |
| `reused` | Errors carrying a code that was retired from a different error, as [sites](#error-locations) |
| `recodedReused` | Errors given a new code by `--fix-reused`: a site with its new `code`, plus `from`, the retired code |
| `invalid` | Locations with a malformed code or another namespace's code |
| `ambiguous` | Locations left unchanged because Callsign could not prove they create an error, as in [`scan`](#scan) |
| `throwSummary` | [Throw accounting](#throw-accounting) for the whole scan, as found before this run (`unregistered` are the throws that needed a code) |
| `registry` | `{ path, changed, changes, resolvedConflict }`; each change is `{ code, change, fields? }` where `change` is `added`, `updated`, `retired` or `reactivated` and `fields` lists what was updated |
| `problems` | Files that could not be read or parsed |

Exit 1 if there are `problems`, `duplicates`, `skipped`, `invalid` or `reused` entries (the rest of the work
is still done, except when there are `problems`). `ambiguous` entries never cause a failure.

### Retired codes

A retired code belongs to the error it was retired from, forever. A revert, or moving that throw
to another file, brings the same error back, and the code is reactivated. But if a retired code
turns up on a *different* error (a different error type, function and message: typically a copy
pasted from an old commit or a stale branch), Callsign will not reactivate it: that would rewrite
history and make an old ticket or alert point at the wrong error. `check` reports
`retired-code-reused`; `callsign generate --fix-reused` gives the error a new code (only the text
inside the code's string literal changes), and the retired record stays untouched.

### Duplicate codes

When code is copied, its `identify(..., "CODE")` comes along and the same code ends up in two
places. Callsign works out which one is the original from the registry, which still records the
file and function where the code was registered:

1. If exactly one location matches the registered file, function, error type and message, it is
   the original.
2. Otherwise, if exactly one location matches the registered file and function, it is the original.
3. Otherwise Callsign cannot tell, and says why: the code was never registered, several locations
   match (for example two identical copies in one function), or none does (the original was moved
   or renamed in the same change).

```bash
callsign generate --fix-duplicates --dry-run   # preview
callsign generate --fix-duplicates             # apply
```

With `--fix-duplicates`, the original keeps its code and each copy gets a new one; only the text
inside the code's string literal changes. Duplicates Callsign cannot settle stay in `duplicates`
with `fixable: false`, and nothing is changed for them: remove the `identify(...)` from the copy
by hand (`git log` usually shows which is newer), then run `generate`.

## check

```bash
callsign check [paths...] [--changed [base] | --staged] [--base <ref> [--allow-identifier-changes]] [--strict | --baseline] [--fix | --write] [--unsafe] [--dry-run] [--format text|json|sarif|github] [--sarif-file <path>] [--max-issues <n>] [--json]
```

Validates the project without modifying anything by default. Run it without `--fix` in CI. Exit 0
when everything is consistent, 1 otherwise. `--strict` and `--baseline` choose how ambiguous
locations are enforced (also `"enforcement"` in the config); see [Enforcement levels](#enforcement-levels).
Use `--format github` in custom GitHub Actions workflows to emit one escaped `::error` workflow
command per issue with repository-relative POSIX file paths and line numbers, `--format sarif` (or
`--sarif-file <path>`) for SARIF 2.1.0 output, or `--format json` (alias `--json`) for structured
JSON. `--json` cannot be combined with another `--format`. `--max-issues <n>` lists at most that many issues in the JSON, and `truncated`
then says how many were left out, by type. With `paths`, issues in other files are left out;
problems with the project as a whole, such as an invalid registry or a file that does not parse, are
always reported.

Pass `--fix` (or its alias `--write`) to apply safe automatic fixes in deterministic order and then
re-run `check`:

1. Restore lost or rewritten registry history (`recover --from <base>`) when `--base <ref>` is a valid revision.
2. Assign missing identifiers and reconcile the registry (`generate`).
3. Prune stale baseline entries (`baseline --prune`).

Add `--unsafe` (requires `--fix`) to also replace fixable duplicate identifiers and reused retired
codes during the `generate` step. Add `--dry-run` (requires `--fix`) to preview planned fixes and
provisional codes without writing any files. `--fix` cannot be combined with `--changed`,
`--staged` or paths. Under `--json`, `--fix` adds an `appliedFixes` array (and `dryRun` /
`provisional` / `provisionalNotice` / `preview` when previewing).

Retired codes on unrelated errors are always reported (`retired-code-reused`). With `--base <ref>`
(for example `--base origin/main`), `check` also compares the registry with the one committed at
the merge base of `<ref>` and HEAD, and protects the history of identifiers:

- `registry-code-removed`: a code that was in the registry at the base is gone (codes are retired, never deleted);
- `registry-history-modified`: a retired record, or the namespace, changed;
- `identifier-changed`: an error's code was replaced by a new one (it was active at the base, is no
  longer in source, and a brand-new code now sits on an error with the same file, function, type
  and message). If this is deliberate, pass `--allow-identifier-changes`.

If the base cannot be read (a missing branch, a shallow clone), `check` fails with
`integrity-base-unavailable` rather than passing silently; in GitHub Actions use
`actions/checkout` with `fetch-depth: 0`. A project that had no registry at the base has no history
to protect. The result's `integrity` says what was compared: `{ base, commit, compared }`.
`--base` can be combined with `--changed`; history problems are always reported.

```json
{
  "schemaVersion": 1,
  "command": "check",
  "ok": false,
  "autoFixable": true,
  "issues": [
    {
      "type": "missing-identifier",
      "file": "src/cart.ts",
      "line": 42,
      "message": "Missing error identifier",
      "fix": {
        "action": "generate",
        "command": "callsign generate --json",
        "autoFixable": true,
        "instructions": "Run generate to give this error a code and register it, then commit the source and registry together."
      }
    }
  ],
  "summary": { "filesAnalyzed": 128, "errorLocations": 35, "identified": 34, "ambiguous": 2 },
  "scope": { "mode": "full", "base": null, "fallbackReason": null },
  "enforcement": "default",
  "strict": false,
  "baseline": null,
  "integrity": null
}
```

| Issue `type` | Meaning | `fix.action` | Fix |
|---|---|---|---|
| `missing-identifier` | An error has no code | `generate` | Run `callsign generate` |
| `invalid-identifier` | A code is missing, dynamic, malformed or uses another namespace | `replace-invalid-identifier` | Remove the `identify()` wrapper by hand (add `// callsign-track` above if ambiguous), then `generate` |
| `duplicate-identifier` | The same code appears in more than one place (one issue per place) | `remove-duplicate-identifier` | Run `callsign generate --fix-duplicates`; if it reports the duplicate as not fixable, remove the `identify()` wrapper from the copy, then `generate` |
| `registry-missing` | Codes exist in source but the registry file does not | `generate` | Run `callsign generate` |
| `registry-invalid` | The registry cannot be read or fails validation | `restore-registry` | Restore the file from git and run `generate` |
| `registry-invalid` | The registry's namespace differs from the config | `fix-registry-namespace` | Make the two namespaces agree, then `generate` |
| `registry-out-of-date` | The registry does not match the source (a code was added, moved, retired or reactivated) | `generate` | Run `callsign generate` |
| `registry-conflict` | The registry has git merge conflict markers | `generate` | Run `callsign generate`, then `git add` the registry and finish the merge |
| `parse-error` | A file could not be read or parsed | `fix-syntax-or-exclude` | Fix the syntax error, or exclude the file |
| `unresolved-error` | (strict and baseline only) A location may raise an error, but Callsign cannot prove it creates one | `resolve-unresolved-error` | Make it provable (import the class or factory directly, or add the package to `packageErrors`), add `// callsign-track` and run `callsign generate`, or mark it `// callsign-ignore` |
| `baseline-stale` | (baseline only) A recorded location is gone, because it was fixed, moved or renamed | `prune-baseline` | Run `callsign baseline --prune` and commit the baseline |
| `baseline-missing` | (baseline only) The baseline file does not exist | `record-baseline` | Run `callsign baseline` once, when adopting baseline enforcement |
| `baseline-invalid` | (baseline only) The baseline file cannot be read | `restore-baseline` | Restore it from git |
| `retired-code-reused` | A retired code is on an error that is not the one it was retired from | `replace-reused-identifier` | Run `callsign generate --fix-reused` |
| `registry-code-removed` | (`--base` only) A code that was in the registry at the base is gone | `restore-registry-history` | Restore the registry from the base branch, then `generate` |
| `registry-history-modified` | (`--base` only) A retired record, or the namespace, differs from the base | `restore-registry-history` | Restore it from the base branch, then `generate` |
| `identifier-changed` | (`--base` only) An error's code was replaced by a new one | `revert-identifier-change` | Put the original code back; or accept it with `--allow-identifier-changes` |
| `stale-code-reference` | (`"exposure": "strict"` only) A failure annotation's function shows an older, retired code of the same failure and not its current one | `update-shown-code` | Put the code from the `callsign:failure` comment in the message in place of the retired one |
| `integrity-base-unavailable` | (`--base` only) The registry at the base could not be read | `fetch-base-history` | Fetch full history (`fetch-depth: 0`) or leave out `--base` |

Issues carry `file` and `line` when they point at source, and `code` when they concern one code.
`unresolved-error` and `baseline-stale` also carry `symbol` and `expression`, the same fields a
baseline entry stores.
For `registry-out-of-date`, `file` and `line` point at the code's place in the source, or, for a
code that is no longer in the source, `file` is the file the registry last named.

### Fix hints

Every issue has a `fix` object, so an agent can act without parsing the message:

| Field | Meaning |
|---|---|
| `action` | A stable name for the fix, from the table above |
| `command` | The Callsign command that applies or finishes the fix, or `null` when a file must be edited by hand first |
| `autoFixable` | `true` when running `command` alone fixes the issue |
| `instructions` | The same fix in one plain sentence |

The top-level `autoFixable` is `true` when there is at least one issue and every reported issue can
be resolved by safe remediation actions (`callsign check --fix`: `generate`, `baseline --prune`,
and `recover --from <base>` when `--base` is a valid revision). The human-readable output prints
each issue's instructions on a `Fix:` line.

### Throw accounting

Callsign never drops a `throw` statement without saying so. `scan` lists each one in `throws`, and
`scan`, `generate` and `check` (text and `--json`: `throwSummary`, or `summary.throws` for `check`)
count them by outcome:

| Outcome | Meaning |
| --- | --- |
| `registered` | The throw creates an error that already carries a code (`codes`) |
| `unregistered` | It creates an error that has no code yet; `callsign generate` gives it one |
| `ambiguous` | It looks like it raises an error, but Callsign cannot prove which one: `new Ctor("x")` where `Ctor` is a variable, `new (cond ? A : B)("x")`. Never transformed; see [ambiguous locations](supported-patterns.md#ambiguous-locations) |
| `skipped` | On purpose, with `skipKind`: `rethrow` (`throw err`), `primitive` (`throw "text"`, `throw 42`, which cannot carry a code), `ignored` (`// callsign-ignore`), `other` (a member read, an `await`, a call that returns an existing error) |

`scan` also lists the skips that are not plain rethrows, so a `throw "text"` is visible rather than
silent. Text output starts with a line such as
`9 throw statements scanned: 2 registered, 0 without a code, 2 ambiguous, 5 skipped`.

### Enforcement levels

`summary.ambiguous` counts the locations Callsign could not prove are errors (`callsign scan`
lists them with reasons). How `check` treats them is the enforcement level:

| Level | Flag | Ambiguous locations |
|---|---|---|
| `default` | none | Never fail the check; the human output says how many there are |
| `strict` | `--strict` | Each one is an `unresolved-error` issue |
| `baseline` | `--baseline` | Only ones not recorded in the baseline file are `unresolved-error` issues |

Set the level for every run with `"enforcement"` in `callsign.config.json`; a flag overrides it
for one run. The JSON output says which level ran in `enforcement`. `strict` is `true` for both
`strict` and `baseline` (ambiguous locations were reported), and `baseline` is
`{ "file", "entries", "covered", "stale" }` in baseline mode, otherwise `null`.

Every `unresolved-error` has the same three ways out: make the error provable (or add the package to
`packageErrors`), add `// callsign-track` on the line above it and run `callsign generate`, or put a
`// callsign-ignore` comment on the line above it.
See [Ambiguous locations](supported-patterns.md#ambiguous-locations). `--changed` filters these
like any other issue, so `check --changed --strict` only fails on unresolved errors in files you
touched.

**Strict** is for projects that want every error location in CI to either have a code or be
deliberately skipped. **Baseline** is for adopting that rule in an existing project without first
resolving every old location: record what exists today, and only new ones fail.

```bash
callsign baseline        # writes .callsign/baseline.json; commit it
callsign check --baseline
```

Then shrink the baseline over time. When a recorded location is fixed (or its file or function is
renamed), `check` reports a `baseline-stale` issue so the baseline never keeps allowing something
that is gone; `callsign baseline --prune` removes those entries without adding any. A renamed
location shows up as one `baseline-stale` and one `unresolved-error`: resolve it, or, if the
rename should stay allowed, run `callsign baseline` again.

### Checking only changed files

For CI providers other than GitHub and for git hooks, see [CI and git hook recipes](ci.md).
`--staged` reports only issues in files staged in the git index; it cannot be combined with
`--changed`, `--fix` or paths.

`--changed` reports only issues in files that changed, so a large project with older problems
does not bury the ones you just introduced. It is meant for agents and local use before
finishing a task. CI should keep running the full `callsign check`.

- `callsign check --changed` compares with `HEAD`: staged and unstaged edits, deletions and
  untracked files.
- `callsign check --changed main` compares with the point where the current branch left `main`
  (its merge base), plus any uncommitted changes. Use this for "everything on my branch".

Callsign still analyzes the whole project (error classes in one file decide what counts as an
error in another), then filters what it reports:

- Kept: issues whose `file` changed. A deleted file counts, so a code you removed shows up.
- Always kept: `parse-error`, `registry-invalid`, `registry-conflict`, `registry-missing`,
  `baseline-missing`, `baseline-invalid`, `registry-code-removed`, `registry-history-modified` and
  `integrity-base-unavailable`, because they make the
  result unreliable. If the registry file itself changed, every `registry-out-of-date` issue is
  kept too.
- Not shown: everything else, counted in `scope.hiddenIssues`.

`scope` says what was checked:

```json
{ "mode": "changed", "base": "main", "changedFiles": ["src/cart.ts"], "hiddenIssues": 3 }
```

When Callsign cannot tell what changed, it never guesses. It checks the whole project, reports
`"mode": "full"` with a `fallbackReason`, and prints that reason to stderr in human output.
This happens when the project is not in a git repository, git is not installed, the base does not
exist or shares no history with `HEAD`, `callsign.config.json` itself changed (a new
`include` or namespace can affect every file), or the configured baseline file changed (it can
affect `unresolved-error` and `baseline-stale` in any file).

## doctor

```bash
callsign doctor [--fix] [--json]
```

**In short:** one command that tells you (or your agent) whether Callsign is set up properly, and
what to do about anything that is not.

`check` answers "are the codes correct?". `doctor` answers "is Callsign itself set up?": it runs
`check` and also looks at the packages, CI, agent instructions and monitoring around it.

```text
Callsign doctor (1.0.1)

  ✓ Configuration valid
      callsign.config.json: namespace APP, enforcement default
  ✓ CLI installed
      @callsign-dev/cli 1.0.1 (devDependencies)
  ✓ Runtime installed
      @callsign-dev/runtime 1.0.1 (dependencies)
  ✓ Registry in sync with the source
      34 identified error locations in 128 files
  ! 3 ambiguous error locations are not enforced
      Fix: Make them provable (import the class or factory directly, or add the package to packageErrors), add `// callsign-track` ...
  ✓ CI runs callsign check
      .github/workflows/ci.yml
  ✓ Agent instructions found
      AGENTS.md
  ! Sentry is not sending callsign.code
      Fix: Import from @callsign-dev/runtime/observability and use sentryIntegration() in Sentry.init({ integrations }). ...

6 checks passed · 2 warnings
```

| Check `id` | Passes when | Otherwise |
|---|---|---|
| `config` | `callsign.config.json` exists and is valid | `warn` when it is missing (defaults are used), `fail` when it is invalid (then `check`, `ambiguous`, `exposure`, `monitoring` and `framework` are skipped) |
| `workspace` | In a pnpm, npm, Yarn or Bun workspace: no other Callsign project uses the same namespace | `fail` on a shared namespace; `skip` outside a workspace. Details list every project and its namespace ([Monorepos](monorepos.md)) |
| `cli` | `@callsign-dev/cli` is in `package.json` (the package's or the workspace root's) and installed | `warn`: CI and teammates may not have the same CLI |
| `runtime` | `@callsign-dev/runtime` is a regular dependency, installed, at the CLI's version | `fail` when source calls `identify()` but the runtime is missing; otherwise `warn` (missing, a dev dependency, or a different version) |
| `check` | `callsign check` passes, at the configured enforcement level | `fail`, with the issue counts by type |
| `ambiguous` | There are no ambiguous locations, or `strict`/`baseline` enforcement covers them | `warn` under default enforcement |
| `exposure` | Every failure annotation (`// callsign:failure`) has consistent code references with no parse errors, warnings, violations or diagnostics (source check only; visibility is unverified) | `warn` on parse errors, stale references, warnings or diagnostics; `skip` when there are no failure annotations (or when config is invalid) |
| `ci` | A CI file runs `callsign check` for this project, directly or through a `package.json` script (in a monorepo: from the project, or from a workspace root that lists it; a `--cwd`, `working-directory` or `--filter` for another package does not count) | `warn` |
| `agents` | `AGENTS.md` or `CLAUDE.md` has the [`## Error codes (Callsign)`](agents.md#add-callsign-to-your-agent-instructions) section | `warn` |
| `monitoring` | Each Sentry, OpenTelemetry, Pino or PostHog dependency has its [`@callsign-dev/runtime/observability`](runtime.md) helper in the scanned source | `warn` per tool without it; `skip` when the project uses none of them |
| `framework` | Each Next.js, Express, Hono or Fastify dependency has its [adapter](runtime.md#express-hono-and-fastify) (`@callsign-dev/runtime/next`, `/express`, `/hono`, `/fastify`) imported in the scanned source | `warn` per framework without it; `skip` when the project uses none of them |

`ci` and `agents` look in the project root and its parent folders up to the git repository root,
so a package inside a monorepo finds the repository's CI and `AGENTS.md`. `monitoring` looks for
the helper (`sentryIntegration`, `recordSpanError`, `pinoLogFormatter`, `errorAttributes`) in files
that import `@callsign-dev/runtime/observability`, among the files Callsign scans.

Exit code 0 when no check failed (warnings are allowed), 1 when one did, 2 when Callsign could
not run.

### Automatic fixes

`--fix` applies only the fixes that are safe to run without a person: the ones whose
`fix.autoFixable` is `true`. Today that is the `check` row, when `callsign generate` alone fixes
every `check` issue, or `callsign baseline --prune` alone does. Then `doctor` runs every check
again and reports what it changed in `fixed`. It never installs packages, edits CI, agent
instructions or the config, or picks a namespace: those come back as instructions. Review and
commit what `--fix` changed.

### JSON

```json
{
  "schemaVersion": 1,
  "command": "doctor",
  "ok": false,
  "version": "1.0.1",
  "checks": [
    {
      "id": "check",
      "status": "fail",
      "message": "callsign check fails with 2 issues",
      "details": ["1 missing-identifier", "1 registry-out-of-date"],
      "fix": {
        "action": "generate",
        "command": "callsign generate --json",
        "autoFixable": true,
        "instructions": "Run generate (or doctor --fix), then commit the source and registry together."
      }
    }
  ],
  "summary": { "passed": 5, "warnings": 2, "failed": 1, "skipped": 0 },
  "fixed": []
}
```

`status` is `pass`, `warn`, `fail` or `skip`. `fix` is `null` on a passing or skipped check, and
otherwise has the same shape as a [`check` fix hint](#fix-hints), plus an optional `docs`: a page
that explains the fix in more depth, as a URL pinned to the running release (for example
`https://github.com/EvanGribar/Callsign/blob/v1.0.1/docs/agents.md`). `instructions` is complete
without it and never points at a path inside this repository, because the project that runs
`doctor` has only the installed packages, not a copy of the repository. Its `action` is one of
`create-config`, `choose-namespace`, `fix-config`, `install-cli`, `install-runtime`, `match-versions`, `generate`,
`prune-baseline`, `fix-check-issues` (run `check --json` and follow each issue's fix),
`choose-enforcement`, `add-ci-check`, `add-agent-instructions`, `add-monitoring-helper` and `add-framework-adapter`.
`fixed` lists `{ id, action, command, summary }` for each fix `--fix` applied.

## recover

```bash
callsign recover [--from <ref>]... [--history [--max-commits <n>]] [--dry-run] [--json]
```

The registry is the one file that cannot be rebuilt from source: it remembers codes whose errors
are long gone. If it was deleted, truncated, corrupted or overwritten with an old version, its
records still exist in git and in release manifests. `recover` gathers them, keeps every code,
settles each code's status from the source as it is now, and writes the registry. It never
changes source files, and never removes a code.

It reads, best first:

1. each `--from <ref>` (a branch, tag or commit): its committed registry is authoritative for the codes it holds, so a rewritten retired record goes back to what it was there;
2. the registry on disk, if it can be read (an unreadable one is copied to `errors.json.corrupt` first, and `--dry-run` copies nothing);
3. the registry committed at `HEAD`;
4. with `--history`, the registry at every commit that changed it (newest first, up to `--max-commits`, default 500), which finds retired codes that were lost long ago;
5. release manifests (`callsign-manifest-*.json`, `.callsign/manifests/`), which work even without git.

Records with another namespace, and revisions that do not exist, are skipped and listed under
`skipped` (explicit `--from` or `--history` sources that fail to load are also listed under
`failures`). If any source file fails to parse, or an explicit `--from` or `--history` source fails
to load, `recover` changes nothing (exit 1), as `generate` does.
Afterwards run `callsign check`: errors that still have no code are fixed with `generate`.

| JSON field | Meaning |
|---|---|
| `dryRun` | Whether this was a dry run |
| `sources` | What was read: `{ kind, ref, codes }`, where `kind` is `from`, `working-tree`, `head`, `history` or `manifest` |
| `skipped` | Records that could not be used: `{ source, reason }` |
| `failures` | Explicit recovery sources (`--from` or `--history`) that failed to load: `{ source, reason }` |
| `recovered` | Codes that were not in the registry on disk: `{ code, status, from }` |
| `registry` | `{ path, changed, changes, total }` |
| `corruptCopy` | Where an unreadable registry was kept, or `null` |
| `problems` | Files that could not be read or parsed |
| `nextSteps` | What to do next |

The `restore-registry-history` fix hint of [`check --base`](#check) is this command:
`callsign recover --from <base>`.

## baseline

```bash
callsign baseline [--prune] [--dry-run] [--json]
```

Writes the baseline file (`.callsign/baseline.json`, or `"baseline"` in the config) for
[baseline enforcement](#enforcement-levels). Without `--prune`, it records every ambiguous location
in the project, keeping existing entries and adding new ones; that is how a project adopts
baseline mode, so run it deliberately, not to make a failing check pass. With `--prune`, it only
removes entries that no longer match a location, so it is always safe to run. It refuses to run
while a file fails to parse (exit code 2), because a partial scan would drop entries.

Entries have no line numbers. Like the registry, a location is matched by file, enclosing
function and expression text, so edits elsewhere in the file never invalidate it. Two identical
expressions in the same function are two entries.

```json
{
  "version": 1,
  "entries": [{ "file": "src/payments.ts", "symbol": "charge", "expression": "stripe.toError(res)" }]
}
```

`--json` prints `{ file, changed, dryRun, prune, entries, added, removed }`, where `added` and
`removed` are lists of entries and `entries` is the new total.

## inspect

```bash
callsign inspect <code> [--manifest <file|release> | --release <file|release>] [--json]
```

Looks up one code and resolves its **current** line from source. The code is case-insensitive.
With `--manifest` (or its alias `--release`), it also shows where the code was in an older release (see
[below](#errors-from-older-releases)). Passing both `--manifest` and `--release` with different
values exits with code 2 (`usage`).

```json
{
  "schemaVersion": 1,
  "command": "inspect",
  "ok": true,
  "code": "SHOP-140FC1D9",
  "status": "active",
  "kind": "Error",
  "message": "Payment provider unavailable",
  "messagePattern": null,
  "source": { "file": "lib/payments.ts", "line": 20, "column": 11, "symbol": "processPayment" },
  "sourceVerified": true
}
```

- `status` is `active` or `retired`. A retired code no longer exists in the current source: look
  it up in the [release manifest](configuration.md#release-manifest) of the version where it was
  seen, or in git history.
- `sourceVerified` is `false` when the registry says the code is active but it was not found in
  source; `line` and `column` are then `null`. The registry is stale: run `callsign check`.

Exit 1 if the code is malformed (`invalid-identifier`) or not registered (`not-found`).

### Errors from older releases

A user on version 1.4.0 reports `SHOP-140FC1D9`, but the code has moved since. Look it up in that
release's [manifest](#manifest):

```bash
callsign inspect SHOP-140FC1D9 --manifest 1.4.0
```

```
Error: SHOP-140FC1D9

In release 1.4.0 (commit accc8452c0e2):
  File:     lib/payments.ts:20
  Function: processPayment
  Type:     Error
  Message:  Payment provider unavailable
  Source:   git show accc8452c0e2:lib/payments.ts

Now:
  File:     lib/billing/charge.ts:41
  Function: processPayment
```

`--manifest` takes a path to a manifest file, or a release version. For a version, Callsign looks in
the project for `callsign-manifest-<version>.json`, `.callsign/manifests/<version>.json` and
`.callsign/manifests/callsign-manifest-<version>.json`, with and without a leading `v`.

```json
{
  "schemaVersion": 1,
  "command": "inspect",
  "ok": true,
  "code": "SHOP-140FC1D9",
  "manifest": { "path": "callsign-manifest-1.4.0.json", "release": "1.4.0", "commit": "accc8452c0e2e49c3cf2b46782807a67fafb52ee", "namespace": "SHOP" },
  "released": { "file": "lib/payments.ts", "line": 20, "symbol": "processPayment", "kind": "Error", "message": "Payment provider unavailable" },
  "current": { "code": "SHOP-140FC1D9", "status": "active", "kind": "Error", "message": "Payment provider unavailable", "source": { "file": "lib/billing/charge.ts", "line": 41, "column": 11, "symbol": "processPayment" }, "sourceVerified": true }
}
```

`released` is the location in that release. `current` is the normal `inspect` result for today, or
`null` if the code is not in the current registry; a code removed since the release shows
`status: "retired"`. Exit 1 when the code is not in that manifest (`not-in-manifest`); exit 2 when
the manifest cannot be found (`manifest-not-found`) or read (`manifest-invalid`).

## exposure

**In short:** for each failure annotation (`// callsign:failure`), checks whether its code is written
in its own function, where a message could show it. It only reads source and only reports. It
**cannot** prove that a person sees the code, so every result says `visibility: "unverified"`. It
covers failure annotations, not every error Callsign manages (throws are not covered).

```bash
callsign exposure [--json]
```

Exit code `0` (`ok: true`) when no violations or parse errors are found (warnings, `info` findings, and `invalid-intent` diagnostics are non-blocking), `1` (`ok: false`) when `problems` is non-empty or `summary.violations > 0`, and `2` when Callsign could not run. At a workspace root it reports every project, like [`check`](#check), and exits `1` (`ok: false`) if any project has problems or violations.

| Status | Meaning |
|---|---|
| `referenced` | The code is in a string, a template or a same-file constant in the function |
| `not-referenced` | No string in the function holds it. Codes built at runtime or kept in another file are invisible to static analysis. Expected for `[internal]` failures |
| `stale-reference` | The function shows an older, retired code that the registry records for **this same failure** (same file and function) and not its current code. The only `violation` |
| `ambiguous` | Callsign cannot tell, and says why: several marks in one function, the code only in a nested function, another registered code instead of its own, any other retired code (it may be a legitimate historical mapping, comparison or recovery path), a mark outside a function |
| `unassigned` | The mark has no code yet (`generate`) |

Severity is `ok`, `info`, `warning` or `violation`. A reference to another registered code is not an
error by itself, and a code that is in the project's namespace but not in the registry is only a
warning. Only `source` files the project already scans are read: never documentation, generated
files (`@generated` header), `.d.ts`, `.d.mts`, `.d.cts` files, dependencies or release manifests.

If a file with annotations cannot be parsed, the report lists it under `problems`, says it is
incomplete, and `doctor` does not report the check as passing. A misspelled intent bracket
(`[internl]`) appears under `diagnostics` as a non-blocking `invalid-intent` note; the mark counts
as `unspecified`. Brackets need 0.6.0 or newer (see
[failure annotations](failure-annotations.md)).

For Next.js projects it also lists the `error.*` and `global-error.*` files under `app/` and notes
which ones never read a Callsign code (`boundaries` in the JSON). Only a real call to a runtime reader counts; comments, strings and unused imports do not, and a namespace import, `require` or unparseable file is reported as `unclear`. That is a note only: it never
fails `check`, and reading a code is not showing it.

With `"exposure": "strict"` in `callsign.config.json`, `callsign check` fails on `stale-reference`
only (issue `stale-code-reference`). `check` is unchanged by default. `doctor` shows the same
information as "reference integrity".

## context

**In short:** `inspect` tells you where a code lives. `context` is the same lookup plus everything
an agent would otherwise fetch with five more commands: the surrounding source, the last commits
on that file, where the code was in the release the failure came from, and a short summary of the
telemetry event. It works offline. Nothing is sent anywhere and no Sentry token is needed.

```bash
callsign context <code>... [--release <file|release> | --manifest <file|release>] [--lines <n>] [--json]
callsign context --event <file|-> [--release <file|release> | --manifest <file|release>] [--lines <n>] [--json]
```

Pass one or more codes. With two or more, Callsign looks each one up and prints them separated by
`---`; `--json` returns `{ count, results }`, where each result is the single-code object below or
`{ code, ok: false, error }` for a code that failed. Exit 1 if any code fails. `--event` cannot be
combined with more than one code.

`--event` takes a telemetry event as JSON: a Sentry event (saved from the Sentry UI, fetched from
the Sentry API, or returned by a Sentry tool the agent already has), an OpenTelemetry span, a
PostHog event, a Pino log line, or an RFC 9457 problem-details response; `-` reads standard input.
Callsign detects the source (`source` in the JSON) and reads the Callsign code (`callsign.code`
tag, attribute, property or field, or `code` in problem details) and the event's `release`. Give a
`<code>` as well to override the event's. `--release` (or its alias `--manifest`) names a release
(or a manifest file) when the event has none; passing both with different values exits with code 2
(`usage`). `--lines` is how many lines of source to show on each side of the location (default 8;
0 to 200).

A release read from an event is treated only as a release name (letters, digits and `. _ + @ -`),
never as a file path; only `--release` / `--manifest` can point at a manifest file.

`--json` prints `{ code, type, inspect, excerpt, history, release, event, notes }` for one code
(and `{ count, results }` for two or more):

| Field | Meaning |
|---|---|
| `type` | `error`, or `failure-site` for an explicit [`// callsign:failure`](failure-annotations.md) mark |
| `inspect` | The same object `callsign inspect --json` prints (status, kind, message, `messagePattern`, source, `sourceVerified`) |
| `excerpt` | `{ file, lines: [{ line, text }] }` around the current location; `null` for a retired code |
| `history` | Up to 5 recent commits touching the file: `{ commit, date, subject }`; empty outside a git checkout |
| `release` | `reported` (the release asked for or read from the event), `status` (`not-reported`, `no-manifest`, `not-in-manifest` or `matched`), `manifest`, `released` (file, line and function in that release) and `releasedExcerpt` (that release's source, when its manifest commit is in this checkout) |
| `event` | `source` (`sentry`, `opentelemetry`, `posthog`, `pino`, `problem-details` or `unknown`), `eventId`, `release`, `environment`, `level`, `exception` (`type`, `value`) and the top 5 stack `frames` (Sentry only; empty for other sources); `null` without `--event` |
| `notes` | Plain-language warnings: the code moved since that release, no manifest was found, the code is retired, or it is a failure mark and not a thrown error |

Errors (exit 1): `no-code` (no argument and the event carries no Callsign code: it did not come
from a registered error, so read its stack trace), `invalid-identifier`, `not-found`. In a batch, a
failed code appears as `{ code, ok: false, error }` in `results` and the command exits 1. A file
that is not a JSON object, or a missing, oversized or unreadable event file, is `event-invalid`
(exit 2). An empty identifier argument is `invalid-identifier`, not `no-code`.

## list

```bash
callsign list [--status active|retired] [--file <prefix>] [--search <text>] [--symbol <name>] [--kind <name>] [--limit <n>] [--verbose] [--json]
```

Lists registered codes, sorted. `--file` keeps entries whose file starts with the given path
(`--file src/payments`). `--search` matches text in the code, file, symbol, kind or message,
`--symbol` matches part of the function name, and `--kind` matches the whole error class name; none
of them is case-sensitive. `--limit` stops after that many entries, and `--verbose` adds the kind and
message to text output. JSON fields: `count`, and `errors`, an array of registry entries with
their `code`. Always exits 0 when the registry is readable.

## manifest

```bash
callsign manifest --release <version> [--out <file>] [--json]
```

Writes a snapshot of every active code with its file and **line** for one release, so an error
reported from that version can still be found after the code has moved on. Without `--out` and
without `--json`, it prints the raw manifest JSON to stdout (suitable for redirecting to a file).
With `--json` and without `--out`, it prints the shared JSON envelope
`{ schemaVersion: 1, command: "manifest", ok: true, manifest }`. With `--out` it writes the file
(inside the project) and prints a short confirmation, `{ path, errors }` with `--json`.

It refuses to run unless `check` passes (exit 1, `registry-inconsistent`), so a manifest never
records missing, duplicated or stale codes. See the [manifest format](configuration.md#release-manifest).

A typical release step:

```bash
callsign manifest --release "$VERSION" --out "callsign-manifest-$VERSION.json"
```

Keep manifests with your release artifacts, or commit them (for example under
`.callsign/manifests/`), so [`inspect --manifest`](#errors-from-older-releases) can find them later.
Parent folders of `--out` are created if needed.

## diff

```bash
callsign diff <from> [to] [--markdown | --json]
```

**In short:** shows how your error codes changed between two points in time: which codes are new,
which errors were removed (retired), which moved to another file or function (relocated), and which
kept their code but changed their type or message (modified). Use it in release notes, or in CI so
reviewers see error changes on every pull request.

`<from>` and `[to]` can each be:

| Value | Reads |
|---|---|
| `current` (the default for `[to]`) | The registry in the working tree (`.callsign/errors.json`) |
| A manifest path or a release version, like `1.2.0` | That [release manifest](#manifest), found the same way as [`inspect --manifest`](#errors-from-older-releases) |
| A git branch, tag or commit, like `main` | The registry committed at that revision |

A manifest wins over a git tag of the same name. When `<from>` is a git revision and `[to]` is
`current`, Callsign compares with the point where your branch split off (`git merge-base`, like
[`check --changed`](#checking-only-changed-files)), so work merged into `main` later is not shown
as removed. A revision with no registry yet counts as having no codes.

Only active codes are compared, by code. Line numbers are ignored (like the registry), so moving an
error within its file is not a change. A code that changed `file` or `symbol` is **relocated**; one
whose `kind` or `message` changed is **modified** (even if it also moved).

```bash
callsign diff 1.2.0 1.3.0       # between two releases
callsign diff 1.3.0             # last release vs. the working tree
callsign diff origin/main       # this branch vs. main, for a pull request
```

```text
Callsign diff: release 1.0.0 → working tree
1 added, 0 retired, 1 relocated, 1 modified, 0 unchanged
  + APP-032B051D  src/c.ts (c)  "c"
  → APP-41526B30  src/a.ts (a) → src/a.ts (aa)
  ~ APP-922515EE  src/a.ts (b): message "b" → "bee"
```

`--markdown` prints GitHub-flavored Markdown with a summary table and one table per category, ready
for a pull request comment or a job summary. `--markdown` and `--json` are mutually exclusive;
passing both exits with code 2 (`usage`). For example, in GitHub Actions (fetch enough history
for the base branch):

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- env:
    BASE_REF: ${{ github.base_ref }}
  run: npx --no -- callsign diff "origin/$BASE_REF" --markdown >> "$GITHUB_STEP_SUMMARY"
```

JSON fields: `from` and `to` (each `{ ref, type: "manifest" | "git" | "current", path, release,
commit, namespace }`), `summary` (counts of `added`, `retired`, `relocated`, `modified`,
`unchanged`), `added` and `retired` (arrays of `{ code, file, symbol, kind, message }`),
`relocated` and `modified` (arrays of `{ code, changed, from, to }`, where `changed` lists the
fields that differ), and `notes` (for example a namespace change). `diff` reports and never fails
on changes: it exits 0, or 2 when a side cannot be found (`diff-source-not-found`) or read
(`manifest-invalid`, `registry-invalid`).

## eject

```bash
callsign eject [--dry-run] [--keep-artifacts] [--remove-comments] [--json]
```

**In short:** reverses `callsign setup` and `callsign generate` across JavaScript/TypeScript and
all seven native languages (Python, Go, Java, Kotlin, C#, PHP, Ruby), as well as monorepo
workspaces.

- Unwraps every `identify(<expr>, "CODE")` call back to `<expr>`, including aliased and namespace calls.
- Removes Callsign runtime imports when no other Callsign helper remains used in the file, and
  prunes only `identify` from mixed imports while listing remaining helpers as manual follow-ups.
- Unless `--keep-artifacts` is set, removes `callsign.config.json`, `.callsign/`,
  `.github/workflows/callsign.yml` (only when it contains no custom non-Callsign jobs), and the
  `## Error codes (Callsign)` section in `AGENTS.md` or `CLAUDE.md` (deleting the file only if
  removing that section leaves it empty).
- By default, strips assigned codes from `callsign:failure` comments and reports remaining
  comment annotations; pass `--remove-comments` to delete `callsign:failure` and `callsign-ignore`
  comments across all catalog languages.
- Verifies every rewritten source file parses cleanly with zero remaining `identify` calls before
  writing. Never runs package manager uninstall commands automatically; prints the exact uninstall
  commands for detected packages instead.

## `mcp`

Starts a local, read-only [Model Context Protocol](https://modelcontextprotocol.io) server over
stdio (newline-delimited JSON-RPC 2.0), so MCP-native agents and editors can look up error codes
without shelling out and parsing text.

```bash
callsign mcp
callsign --cwd apps/web mcp
```

| Tool | Runs | Arguments |
| --- | --- | --- |
| `callsign_inspect` | `inspect <code> --json` | `code`, optional `release` |
| `callsign_context` | `context <codes...> --json` | `codes` (1-10), optional `release`, `lines` |
| `callsign_check` | `check --json` | optional `paths`, `changed`, `base`, `maxIssues` |
| `callsign_diff` | `diff <from> [to] --json` | `from`, optional `to` |
| `callsign_list` | `list --json` | optional `status`, `file`, `search`, `symbol`, `kind`, `limit` |

- **Same output as the CLI:** each tool runs the matching command in-process and returns its JSON
  unchanged (as text and as `structuredContent`), so the [JSON contract](agents.md#the-json-contract)
  and exit statuses apply. A `check` that finds issues is a normal answer, not a tool error.
- **Read-only and offline:** there are no tools that write, generate, fix, annotate or recover, and
  no option reaches `--fix`, `--write` or `--event`. No network and no model calls. Every tool is
  marked `readOnlyHint`.
- **Fails closed:** unknown tools or arguments, malformed codes, options passed as values (`--x`),
  revision ranges, absolute or `..` paths and manifests outside the project root are rejected, and
  the project boundary checks of the CLI still apply.
- **No cost elsewhere:** the server code loads only for `callsign mcp`; other commands start as fast
  as before. It adds no dependency and does not touch `@callsign-dev/runtime`.
- Run the server with the project's own CLI (see [Running the CLI](agents.md#running-the-cli)). It
  speaks protocol versions 2025-06-18, 2025-03-26 and 2024-11-05, and logs only to stderr.

## `lsp`

Starts a Language Server Protocol (LSP) server over stdio (`Content-Length` JSON-RPC 2.0) so any
LSP-capable editor gets real-time diagnostics, quick fixes, hover cards, and Go to Definition
without leaving the editor.

```bash
callsign lsp
callsign --cwd apps/web lsp
```

- **Diagnostics:** Publishes inline diagnostics on open, debounced edit, and save for
  `missing-identifier`, `duplicate-identifier`, `invalid-identifier`, `retired-code-reused`,
  `unresolved-error` (under `strict` or `baseline` enforcement), `stale-code-reference` (under
  `exposure: "strict"`), and `parse-error`.
- **Code actions:** Provides `quickfix` actions to assign codes to unidentified errors, recode
  fixable duplicate copies, or replace reused retired codes, plus `source.fixAll` /
  `source.fixAll.callsign` to fix all issues in a file and update the registry in one atomic
  workspace edit.
- **Hover and Go to Definition:** Hovering over any Callsign code in a string literal or
  `callsign:failure` comment shows its status, error kind, enclosing symbol, location, and message
  or template pattern; Go to Definition jumps directly to the error site in source.
- **Workspaces & watching:** Automatically discovers single projects and monorepo workspace
  packages, enforces project root path boundaries, and watches `callsign.config.json`, the
  registry, and the baseline for external changes.

