# Callsign

Monorepo for Callsign (`pnpm@10.28.0`, Node >=22.12, TypeScript 5.9, Vitest 5): deterministic lifecycle management for persistent software error codes. Distributed via GitHub Releases and agent plugins (not npm).

## Layout
- `packages/cli/` — `@callsign/cli` (AST discovery, registry, `check`/`generate`/`inspect`/`doctor`)
- `packages/runtime/` — `@callsign/runtime` (zero-dependency runtime + framework/observability adapters)
- `runtimes/` — native runtime libraries (Python, Go, Java/Kotlin, .NET, PHP, Ruby)
- `skills/` — source of truth for distributed agent skills (`callsign`, `callsign-setup`)
- `plugins/callsign/` — self-contained plugin copy synced from `skills/`
- `examples/`, `benchmark/`, `scripts/`, `spec/`, `docs/`

Scoped instructions live in `packages/cli/CLAUDE.md`, `packages/runtime/CLAUDE.md`, and `runtimes/CLAUDE.md`.

## Commands
- `pnpm build` — build `packages/*`
- `pnpm typecheck` — typecheck `packages/*`
- `pnpm test` — build and run Vitest
- `pnpm skills:check` — build, check skill compat, plugin sync, and agent docs
- `pnpm plugins:sync` / `pnpm skills:sync` — sync `plugins/callsign/skills/` and versioned URLs after editing `skills/`
- `node scripts/check-workflows.mjs` — check GitHub Actions SHA pinning, `permissions:`, and injection safety
- `pnpm bench:runtime:check` — runtime size budgets & zero-dependency check
- `pnpm bench:maintenance:check` — deterministic maintenance benchmark regression check

## Invariants
- **Keep agent docs & plugin in sync:** When editing `skills/`, `docs/agents.md`, or `packages/cli/src/agents-snippet.ts`, keep the `callsign:agents-snippet` block identical and run `pnpm skills:sync`.
- **Keep workflows hardened:** Every third-party `uses:` in `.github/workflows/*.yml` and `action.yml` must be pinned to a full 40-char commit SHA. Every workflow must declare top-level `permissions:`. Never use `pull_request_target` or interpolate `${{ github.event.* }}` / `github.head_ref` directly into `run:`.
- **Keep versions aligned:** `package.json`, `packages/cli/package.json`, `packages/runtime/package.json`, plugin manifests, and `runtimes/python/` versions must match (managed by release-please + `scripts/check-plugins.mjs`).
- **Maintain determinism:** Error-code assignment, registry diffs, and benchmarks must remain deterministic with no AI model or network calls.
