# Configuration and registry

**In short:** Callsign uses two small JSON files in your repository. `callsign.config.json` says
which files to scan and which prefix to use for codes, and optionally which package errors to
recognize and how strictly CI should treat errors Callsign cannot prove. `.callsign/errors.json`, the registry, lists
every code Callsign has ever assigned and what it points to. You edit the first by hand if you need
to; Callsign maintains the second. Commit both.

## `callsign.config.json`

Lives at the project root. Every field is optional. `callsign init` writes one like this:

```json
{
  "$schema": "https://raw.githubusercontent.com/EvanGribar/Callsign/main/spec/schemas/config.schema.json",
  "namespace": "APP",
  "include": ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
  "exclude": ["**/*.test.*", "**/*.spec.*"],
  "registry": ".callsign/errors.json"
}
```

| Field | Default | Meaning |
|---|---|---|
| `extends` | none | Inherit shared settings from the nearest workspace root config (`"//"`) or a path relative to this config file that stays inside the workspace root. See [Shared root configuration](monorepos.md#shared-root-configuration-extends) |
| `namespace` | `"APP"` | Prefix of every code: 2 to 10 characters, a capital letter followed by capitals or digits |
| `include` | `["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"]` | Glob patterns of files to scan, relative to the project root |
| `exclude` | `[]` | Glob patterns to skip, added to the built-in exclusions below |
| `registry` | `".callsign/errors.json"` | Where the registry lives, relative to the project root |
| `gitignore` | `true` | Skip files ignored by git (see below) |
| `tsconfig` | nearest `tsconfig.json` | Where [path aliases](#path-aliases) come from, or `false` to not follow them |
| `packageErrors` | `{}` | Extra [error classes, factories and class factories from packages](#package-errors) |
| `enforcement` | `"default"` | How `check` treats ambiguous locations: `"default"`, `"strict"` or `"baseline"` ([enforcement levels](cli.md#enforcement-levels)) |
| `baseline` | `".callsign/baseline.json"` | Where `callsign baseline` records existing ambiguous locations for `"enforcement": "baseline"` |
| `exposure` | `"report"` | `"strict"` makes `check` fail when a failure annotation shows an older, retired code of the same failure and not its current one. Never fails on warnings or ambiguity ([`exposure`](cli.md#exposure)) |
| `errorClasses` | `{}` | Exception classes from libraries, per language, for [Python, Kotlin and Ruby](languages.md#which-names-are-exception-classes): `{ "python": ["requests.HTTPError"] }` |
| `strict` | none | Older spelling of `"enforcement": "strict"`; cannot be combined with another level |
| `$schema` | none | JSON Schema URL or local path for editor autocomplete and validation (ignored by Callsign at runtime). `callsign init` sets `"https://raw.githubusercontent.com/EvanGribar/Callsign/main/spec/schemas/config.schema.json"`. For offline or version-pinned validation, use the bundled `@callsign-dev/cli/config.schema.json` export (e.g. `"./node_modules/@callsign-dev/cli/config.schema.json"`) |

`include` also decides which [other languages](languages.md) are read: a file in one of them is
scanned when a pattern matches it (`"app/**/*.py"`). `callsign init` writes patterns for the
languages it finds.

Unknown fields are rejected, so typos fail loudly (exit code 2) instead of being ignored. Without a
config file, Callsign uses the defaults.

**Always excluded:** `.callsign`, `node_modules`, `.venv`, `venv`, `__pycache__`, `dist`, `build`, `out`, `coverage`, `.next`, `.turbo` and
`.vercel` directories, `*.d.ts`, `*.d.mts`, `*.d.cts` and `*.min.js` files, and the release installer
(`callsign-install.mjs`), unless 1.0.0 or older already put codes in it.

**Git ignores:** with `gitignore: true`, files matched by the root `.gitignore`, nested
`.gitignore` files (including `!` negations) and `.git/info/exclude` are skipped.

**Staying inside the project:** Callsign never reads or writes outside the project root. Absolute
paths and `..` in `registry` and `include` are rejected as invalid configuration. Symbolic links are
not followed or rewritten, and a registry or `--out` path that resolves outside the root (for
example through a symlinked directory) fails with exit code 2.

## Path aliases

Callsign follows TypeScript path aliases (`compilerOptions.paths` and `baseUrl`) so that
`import { NotFound } from "@/lib/errors"` is read like a relative import. By default each file uses
the nearest `tsconfig.json` or `jsconfig.json` in its folder or a parent folder inside the project,
with anything it inherits through a relative `extends`. You rarely need to set anything:

```json
{ "tsconfig": "tsconfig.app.json" }
```

uses that one file (relative to the project root) for every source file, and `"tsconfig": false`
turns aliases off. Configs from packages and files outside the project are never read.

## Package errors

Callsign knows the error classes and factories of a few popular packages (see [Errors from
packages](supported-patterns.md#errors-from-packages)), and reads the source of packages in your
own workspace (see [Monorepos](monorepos.md)). Add others with `packageErrors` (names listed here
win over what Callsign reads from a workspace package's source):

```json
{
  "packageErrors": {
    "commander": { "classes": ["InvalidArgumentError"] },
    "@acme/errors": {
      "classes": ["AcmeError", "NotFoundError"],
      "factories": ["createError", "default.notFound"],
      "classFactories": ["defineError"]
    }
  }
}
```

Commander stays opt-in. Verify the named export in your installed version before
adding it. This setting also follows local import aliases. It grants no trust to other
Commander exports or similarly named classes from another module.

Keys are the module name exactly as imported. Each list says what an export does:

| List | The export… | Example | Recognized |
| --- | --- | --- | --- |
| `classes` | is an error class | `new NotFoundError()` | `new X(…)` |
| `factories` | returns a new error each time it is called | `createError(404)` | `f(…)` |
| `classFactories` | returns a new error class, which is then used with `new` | `const Oops = defineError("OOPS")`, then `new Oops()` | `new Oops(…)` where `Oops` is a `const` (or a property of a `const` object) holding the result |

A class from a class factory gets the name it is stored under as its kind (`Oops`). Calling it
without `new` (`throw Oops()`) stays ambiguous for packages you add, because Callsign can't tell
whether the class allows that; the built-in `@fastify/error` rule allows it, since its classes do.

A name is a named export
(`AcmeError`), the default export (`default`), or a property of an export (`default.notFound` for
`import errors from "@acme/errors"; errors.notFound()`). Namespace imports and `require()` use the
names without `default.`. Only list exports that really create a new error on every call: Callsign
trusts this list instead of reading the package.

## The registry: `.callsign/errors.json`

The registry is Callsign's memory. It records every code ever assigned, so retired codes are never
handed out again and anyone can look a code up without scanning. `callsign generate` writes it;
you should not need to edit it.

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
    },
    "SHOP-2B7E01A4": {
      "status": "retired",
      "file": "lib/legacy-cart.ts",
      "symbol": "applyCoupon",
      "kind": "RangeError",
      "message": null
    }
  }
}
```

| Field | Meaning |
|---|---|
| `schemaVersion` | Format version: `1`, or `2` once the registry holds a failure site (an explicit [failure annotation](failure-annotations.md)). Never downgraded |
| `namespace` | Must match the config's `namespace`, or `check` reports `registry-invalid` |
| `errors` | One entry per code, keyed by code |
| `status` | `active` (present in source) or `retired` (removed from source; kept forever and never reused) |
| `file` | File where the code currently lives, or last lived if retired |
| `symbol` | Enclosing function or method, or `null` |
| `kind` | Error class, such as `Error`, `TypeError` or a custom class name, or `null` |
| `message` | The message when it is a plain string literal, otherwise `null` |

Things to know:

- **No line numbers.** Lines change with every unrelated edit, so storing them would make the
  registry churn. `callsign inspect` finds the current line from source, and a [release
  manifest](#release-manifest) records lines for a specific release.
- **Stable output.** Codes are sorted and fields are written in a fixed order with a trailing
  newline, so the diff of a change shows only what actually changed.
- **Merge conflicts.** If two branches both add codes, git may report a conflict in the registry
  (about 5% of the time with 30 or so codes, under 1% with 100 or more). Don't edit it by hand: run
  `callsign generate`. It reads both sides of the conflict, keeps every code from either side (so a
  retired code can never be reused), rebuilds the registry from the merged source, and writes it
  without the markers. Then `git add` it and finish the merge. Until then, `check` fails with
  `registry-conflict`. Codes are random, so two branches will not assign the same one in practice,
  and `check` catches it if they ever do.
- **Rebases, cherry-picks and reverts.** The same rule applies at every conflicted step: run
  `callsign generate`, `git add` the registry, then `git rebase --continue` (or
  `git cherry-pick --continue`). A cherry-pick that carries only the source change leaves
  `check` reporting `registry-out-of-date`; `generate` registers the picked code unchanged. Reverting
  the commit that retired a code reactivates it with the same code. These workflows are tested with
  real git in `packages/cli/test/git-workflows.test.ts`.
- **Silent losses are caught.** Merge strategies such as `-X ours`, or a conflict settled by hand,
  can drop registry records without any conflict marker. In CI, run
  [`check --base`](cli.md#check) against the target branch: it fails when a code was removed,
  a retired record was edited or an error's code was replaced, and says to restore the registry from the base.
- **Validated on read.** A registry that is not valid JSON or does not match the format above
  stops every command with exit code 2 (`registry-invalid`) rather than being silently
  overwritten.

## Recovering a lost registry

Never recreate the registry by deleting it and running `generate`: that would forget every retired
code and could hand one out again. Instead:

| What happened | What to run |
|---|---|
| Deleted, or uncommitted changes you want to undo | `git checkout -- .callsign/errors.json`, or `callsign recover` (restores from `HEAD`) |
| Unreadable (`registry-invalid`) | `callsign recover`: keeps a copy as `errors.json.corrupt`, rebuilds from `HEAD` |
| Records lost in a merge or reset (`check --base` says `registry-code-removed` or `registry-history-modified`) | `callsign recover --from origin/main` |
| Lost long ago, in a commit that is already merged | `callsign recover --history` |
| No git, but you kept release manifests | `callsign recover` reads them |

Use `--dry-run` first to see what would come back. `recover` only adds and restores; review the
result with `git diff` and commit it. See [`recover`](cli.md#recover).

## Release manifest

`callsign manifest --release <version>` writes a snapshot for one release. Unlike the registry, it
records **line numbers** and the git commit, so an error reported from an old version can still be
traced to the code as it was then.

```json
{
  "schemaVersion": 1,
  "namespace": "SHOP",
  "release": "1.4.0",
  "commit": "accc8452c0e2e49c3cf2b46782807a67fafb52ee",
  "errors": {
    "SHOP-140FC1D9": {
      "file": "lib/payments.ts",
      "line": 20,
      "symbol": "processPayment",
      "kind": "Error",
      "message": "Payment provider unavailable"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `release` | The version you passed with `--release` |
| `commit` | Output of `git rev-parse HEAD`, or `null` outside a git repository |
| `errors` | Every **active** code, with `file`, `line`, `symbol`, `kind` and `message` |

The command refuses to run unless `callsign check` passes. See [`manifest`](cli.md#manifest) for
how to run it in a release step, and [`inspect --manifest`](cli.md#errors-from-older-releases) to
look a code up in it later.
