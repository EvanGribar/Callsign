# Architecture

**In short:** the CLI reads source, proves which expressions create errors, gives each a permanent
code and records it in a registry. The runtime is a small, dependency-free library that reads that
code off an error at run time. This page is the map for contributors and coding agents. For what
the tool does from a user's point of view, see [How Callsign works](how-it-works.md). This page
does not repeat the [CLI reference](cli.md), [runtime guide](runtime.md) or [specification](spec.md).

## The CLI pipeline

```mermaid
flowchart LR
  config["config.ts<br/>callsign.config.json"] --> discover
  discover["discover.ts<br/>files, nested projects"] --> scan["scan.ts"]
  scan --> js["parse-options.ts, scope.ts,<br/>errors.ts, packages.ts, aliases.ts<br/>(JavaScript / TypeScript)"]
  scan --> other["languages/: catalog, lexer,<br/>foreign, native/*<br/>(other languages)"]
  scan --> throws["throws.ts<br/>accounts for every throw"]
  scan --> marks["failure-marks.ts<br/>callsign:failure"]
  scan --> sites["sites.ts"]
  sites --> generate["generate.ts"]
  generate --> ids["ids.ts<br/>mint codes"]
  generate --> registry["registry.ts<br/>reconcile and write"]
  sites --> check["check.ts"]
  registry --> check
  check --> integrity["integrity.ts, baseline.ts,<br/>exposure.ts, hints.ts"]
  registry --> diff["diff.ts, manifests.ts"]
  registry --> context["context.ts"]
  registry --> recover["recover.ts"]
```

All source is in [`packages/cli/src`](../packages/cli/src).

| Area | Modules | Notes |
|---|---|---|
| Entry and output | `cli.ts`, `bin.ts`, `index.ts`, `github.ts`, `sarif.ts` | `--json` envelopes and exit codes are a [compatibility promise](compatibility.md). The `index.ts` library entry is not stable. |
| Project boundary | `boundary.ts`, `atomic-write.ts`, `target-paths.ts` | Nothing outside the project root is read or written, symlinks included. |
| Scanning | `scan.ts`, `scope.ts`, `errors.ts`, `throws.ts` | A site is changed only when the source proves it creates an error; otherwise it is reported as ambiguous. |
| Identity | `ids.ts`, `generate.ts`, `duplicates.ts` | Existing codes are never changed. |
| Registry and history | `registry.ts`, `integrity.ts`, `recover.ts`, `manifests.ts` | No line numbers in the registry. |
| Commands | `check.ts`, `doctor.ts`, `setup.ts`, `eject.ts`, `context.ts`, `diff.ts`, `annotate.ts`, `list.ts` | |
| Monorepos and git | `workspaces.ts`, `workspace-run.ts`, `changed.ts` | Each project has its own namespace, registry and baseline. |
| Editor support | `lsp/` | `callsign lsp`. |

## Runtime layers

[`packages/runtime/src`](../packages/runtime/src) has zero dependencies and ships ESM and CJS.

```mermaid
flowchart TB
  index["index.ts<br/>identify, codes, incident IDs"] --> http["http.ts<br/>RFC 9457 problem details"]
  http --> adapter["adapter.ts<br/>shared handler logic"]
  adapter --> frameworks["express.ts, hono.ts,<br/>fastify.ts, next.ts"]
  index --> client["next-client.ts"]
  index --> obs["observability.ts"]
```

Frameworks and monitoring tools are typed structurally, never imported as dependencies. See
[`packages/runtime/AGENTS.md`](../packages/runtime/AGENTS.md).

## Other languages

The CLI reads other languages at two levels, both defined in `languages/catalog.ts`: every listed
language supports `callsign:failure` marks in its own comment syntax, and the native ones (Python,
Go, Java, Kotlin, C#, PHP, Ruby) also have a detector and a runtime library in
[`runtimes`](../runtimes). `lexer.ts` separates code from comments and strings; `languages/native/`
holds the detectors (`cfamily.ts` covers Java, Kotlin, C# and PHP).

## Where to add things

| To add | Start in | Also |
|---|---|---|
| A language for annotations | `languages/catalog.ts` (comment and string rules) | `detect.ts` if the file type needs it; [languages](languages.md) |
| A native detector | `languages/native/<name>.ts`, registered in `languages/foreign.ts` | A runtime in `runtimes/`, the shared conformance suite, and [supported patterns](supported-patterns.md) |
| An error class or factory from a package | `BUILT_IN` in `packages.ts` | A test, and [supported patterns](supported-patterns.md). Projects can also use `packageErrors` in [configuration](configuration.md). |
| A framework adapter | `packages/runtime/src/<name>.ts` using `adapter.ts` | Add the subpath to `exports` and `typesVersions`, keep within size budgets (`pnpm bench:runtime:check`), update [runtime](runtime.md) and the `doctor` wiring checks (`wiring.ts`, `doctor.ts`) |
| A CLI command | `cli.ts`, with the logic in its own module | [CLI reference](cli.md), `--json` shape, tests, and `pnpm skills:check` if a skill names it |

Before changing `boundary.ts`, `registry.ts`, `ids.ts`, `generate.ts`, the schemas in
[`spec/schemas`](../spec/schemas) or release files, note that they need extra review (see
[AGENTS.md](../AGENTS.md)). Run `pnpm project:changes --base main` to see which checks apply.

## Decision records

Decisions live with the documents that describe them. This index points to them; add a row when a
change records a new, lasting decision.

| Decision | Record |
|---|---|
| Explicit failure sites and registry schema version 2 | [failure-sites-design.md](failure-sites-design.md) |
| What stays compatible across releases | [compatibility.md](compatibility.md) |
| Language-neutral file formats and conformance | [spec.md](spec.md) |
| AI-assisted development practices adopted | [ai-sdlc/adoption-matrix.md](ai-sdlc/adoption-matrix.md) |
| Security boundaries and release verification | [security.md](security.md) |
