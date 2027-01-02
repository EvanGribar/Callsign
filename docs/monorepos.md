# Monorepos and workspaces

**In short:** in a monorepo, give each app or package that throws errors its own
`callsign.config.json` with its own namespace (`WEB`, `API`, `ERR`). Each one then has its own
codes and registry, exactly like a separate repository. Run Callsign at the repository root and it
runs every one of them, so CI and agents need one command. When an app throws an error class from
a shared package (`import { NotFoundError } from "@acme/errors"`), Callsign follows the import
into that package's source, the same way it follows a relative import.

Callsign reads workspaces from `pnpm-workspace.yaml` (pnpm), the `workspaces` field of the root
`package.json` (npm, Yarn and Bun), `lerna.json` (Lerna), `nx.json` with `project.json` (Nx), or
`rush.json` (Rush).

## Two ways to set it up

| Setup | Codes look like | Choose it when |
|---|---|---|
| **One config per package** (recommended for several apps) | `WEB-8F29C2A1`, `API-3B07D1E4` | Apps ship and are monitored separately, or teams own different packages |
| **One config at the root** | `ACME-8F29C2A1` everywhere | A small monorepo that ships as one product |

Both are supported, and you can start with one and move later: a namespace is only text in each
code, so existing codes keep working wherever they are.

### One config per package (with shared root defaults)

```text
acme/
├── pnpm-workspace.yaml
├── callsign.config.json          { "exclude": ["**/*.test.*", "**/*.spec.*"] }
├── apps/
│   ├── web/  callsign.config.json  { "extends": "//", "namespace": "WEB" }  .callsign/errors.json
│   └── api/  callsign.config.json  { "extends": "//", "namespace": "API" }  .callsign/errors.json
└── packages/
    ├── errors/  callsign.config.json  { "extends": "//", "namespace": "ERR" }  .callsign/errors.json
    └── ui/      (no config: Callsign never changes it, but reads it when an app imports it)
```

Run `callsign setup` (or the release installer) once at the repository root:

```bash
pnpm exec callsign setup
```

At a workspace root, `callsign setup` creates a shared root `callsign.config.json`, writes a thin
`callsign.config.json` with `"extends": "//"` and a unique `namespace` in each discovered package
that has scannable source files (resolving colliding names deterministically with numeric suffixes),
runs `generate`, adds one root CI workflow and one root `AGENTS.md` section, and verifies everything
with `callsign check`. Re-running `callsign setup` is idempotent and never overwrites existing
package configs or namespaces.

The release installer (`callsign-install.mjs`) also understands workspace roots: it adds
`@callsign-dev/cli` at the repository root and `@callsign-dev/runtime` in each workspace package before
running `callsign setup`.

You can also initialize individual packages manually:

```bash
pnpm exec callsign --cwd apps/web init --namespace WEB --json
pnpm exec callsign --cwd apps/api init --namespace API --json
pnpm exec callsign generate --json    # at the root: every project
pnpm exec callsign check --json       # at the root: every project; put this in CI
```

Every project's registry, baseline and manifests live in that project's folder, and its paths are
relative to that folder. Use a different namespace for each project: `check` at the root fails with
a `namespace-conflict` issue when two projects share one, because their codes could not be told
apart in logs and monitoring.

### Shared root configuration (`extends`)

Nested package configs can inherit shared rules from the workspace root or a workspace-relative
base config using `"extends"`:

```json
{
  "extends": "//",
  "namespace": "API"
}
```

- `"extends": "//"` resolves to `callsign.config.json` at the nearest workspace root.
- Relative paths (such as `"../../callsign.base.json"`) resolve relative to the config file and must
  stay inside the workspace root. Paths that escape the workspace root or form inheritance cycles
  fail with a configuration error.
- **Inherited fields:** `exclude`, `gitignore`, `tsconfig`, `packageErrors`, `errorClasses`,
  `enforcement` (including legacy `strict`), and `exposure`. List/map fields (`exclude`,
  `packageErrors`, `errorClasses`) merge parent and package entries; scalar fields let the package
  override the parent.
- **Local-only fields:** `namespace`, `registry`, `baseline`, and `include` always stay local to
  each package and are never inherited from a parent config.
- A root `callsign.config.json` without a `namespace` acts purely as a shared base config and is
  not scanned as a separate project.

### One config at the root

Pass `--single-project` to `callsign setup` at a workspace root (or create a single
`callsign.config.json` with a `namespace` at the root and no per-package configs) to use one
namespace and one registry for the whole repository:

```bash
pnpm exec callsign setup --single-project
```

A single `callsign.config.json` at the root, with `include` covering the packages, is a plain
Callsign project: one namespace, one registry, every path relative to the root. Imports between
the packages inside it (`@acme/errors`) are followed to the files Callsign scans there.

If the root has a config **with a `namespace`** and some packages have their own, each package with
a config is its own project and the root project leaves its files alone (any folder below a project
with its own `callsign.config.json` is skipped). Running at the root then runs the root project and
every package project.

## Running at the root

When the folder Callsign runs in is a workspace root and at least one workspace package has a
`callsign.config.json`, commands run over every Callsign project, one after another:

| Command | At the workspace root |
|---|---|
| `scan`, `generate`, `baseline`, `diff`, `exposure` | Run in every project; results are grouped by project |
| `check` | Runs in every project, adds the `namespace-conflict` check, and lists every issue with a path from the root |
| `inspect <code>` | Goes to the project whose namespace the code has (`WEB-…` to `apps/web`) |
| `list` | Lists every project's codes; `--file` takes a path from the root |
| `doctor` | Runs in every project |
| `recover` | Runs in every project; results are grouped by project |
| `context [codes...]` | Goes to the project whose namespace each code has, like `inspect` |
| `setup` | Creates a shared root `callsign.config.json`, thin per-package configs with `"extends": "//"` and unique namespaces, generates error codes, writes one root CI workflow and `AGENTS.md` section, and runs `check`; pass `--single-project` to give the whole repository one namespace |
| `annotate` | Stops with exit code 2 (`workspace-root`): run it inside one package (`callsign --cwd apps/web annotate --plan`) |
| `manifest` | Stops with exit code 2 (`workspace-root`): a manifest is one project's release, so run it in the package being released (`callsign --cwd apps/web manifest --release 1.4.0 --out callsign-manifest-1.4.0.json`) |
| `init` | Unchanged: creates a config in the folder it runs in |

Run any command in one package with `--cwd <package dir>` (or from inside that folder): it then
behaves exactly as in a single repository.

### JSON at the root

Results for each project are under `workspaces`, each with `dir` (from the root), `name` (from its
`package.json`), `namespace`, and the fields that command returns for one project:

```json
{
  "schemaVersion": 1,
  "command": "generate",
  "ok": true,
  "workspaces": [
    { "dir": "apps/api", "name": "api", "namespace": "API", "ok": true, "assigned": [], "...": "..." },
    { "dir": "apps/web", "name": "web", "namespace": "WEB", "ok": true, "assigned": [], "...": "..." }
  ]
}
```

`check` also has `issues` for the whole workspace, with `file` relative to the root and
`workspace` naming the project, plus `autoFixable` (running `callsign generate` at the root fixes
them all) and a `summary` with totals:

```json
{
  "ok": false,
  "autoFixable": true,
  "issues": [
    { "type": "missing-identifier", "workspace": "apps/web", "file": "apps/web/src/page.ts", "line": 12, "fix": { "action": "generate", "...": "..." } }
  ],
  "summary": { "projects": 3, "filesAnalyzed": 210, "errorLocations": 96, "identified": 95, "ambiguous": 4 },
  "workspaces": [ "..." ]
}
```

`inspect` and `context` add `workspace` to their results, and each `list` entry has `workspace`
with `file` relative to that project.

## Errors shared between packages

Workspace packages import each other by name. Callsign follows those imports like relative ones:

- **The package is inside the same project** (one config at the root): the import goes to that
  package's scanned files.
- **The package is a separate project, or has no config:** Callsign reads its source (never
  changes it), with that package's own config when it has one, and asks whether the imported name
  is an error class or factory. A package without a config is read with the default settings.

Callsign finds the source from the package's `package.json`: `exports` (including subpaths such as
`@acme/errors/http` and `./*` patterns, preferring the `source`, `development` and `types`
conditions), then `source`, `module`, `main` and `types`. Build output is mapped back to source:
`dist/index.js` or `dist/index.d.ts` is looked for as `src/index.ts` too, and so are `build/`,
`lib/`, `out/`, `esm/` and `cjs/`. Without a match it tries `src/index` and `index`.

Where the code goes follows from where the error is created:

- `throw new NotFoundError()` in `apps/web`, with the class from `@acme/errors`: the code is
  `WEB-…`, in `apps/web`'s registry. Each app that throws it gets its own code for each place.
- `throw notFound()` in `apps/web`, with a factory from `@acme/errors`: the call site in
  `apps/web` gets a `WEB-…` code, as with a factory in the same project.
- `throw new Error()` inside a function of `@acme/errors`: the code is `ERR-…`, in that package's
  registry, wherever the function is called from.
- A shared factory that already wraps its error in `identify()` keeps its own code; call sites in
  the apps are left alone.

When Callsign cannot follow an import (the source file is not found, a package is excluded, or
workspace packages import each other in a cycle), the location is reported as
[ambiguous](supported-patterns.md#ambiguous-locations), with a reason that names the package.
[`packageErrors`](configuration.md#package-errors) still works for a shared package and is used
when its source cannot be read.

## Doctor

`callsign doctor` has a `workspace` check: which workspace the project is in, every Callsign
project in it with its namespace, and a `fail` when another project uses the same namespace. A
`@callsign-dev/cli` dev dependency in the workspace root's `package.json` counts for every package.
`@callsign-dev/runtime` must be a dependency of each package that calls `identify()`, since that
package imports it at run time.

## Limits

- Workspaces come from `pnpm-workspace.yaml`, `package.json` `workspaces`, `lerna.json`, `nx.json`
  with `project.json`, or `rush.json`. Non-JS workspace layouts without those manifests are not
  discovered automatically; use `--cwd` in each project instead.
- A package is matched by its `name` in `package.json` (or `project.json` in Nx workspaces).
  TypeScript path aliases that point at another package work too (see
  [path aliases](configuration.md#path-aliases)), within one project.
- Callsign only reads files inside the workspace root. Packages from `node_modules` are never read.
