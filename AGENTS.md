# Callsign

Monorepo for Callsign (`pnpm@10.28.0`, Node `^22.18.0 || >=24.11.0`, TypeScript 7, Vitest 5): deterministic lifecycle management for persistent software error codes. Distributed via GitHub Releases, npm (`@callsign-dev/cli`, `@callsign-dev/runtime` via OIDC Trusted Publishing with provenance), and agent plugins.

## Layout
- `packages/cli/` — `@callsign-dev/cli` (AST discovery, registry, `check`/`generate`/`inspect`/`doctor`)
- `packages/runtime/` — `@callsign-dev/runtime` (zero-dependency runtime + framework/observability adapters)
- `runtimes/` — native runtime libraries (Python, Go, Java/Kotlin, .NET, PHP, Ruby)
- `skills/` — source of truth for distributed agent skills (`callsign`, `callsign-setup`)
- `plugins/callsign/` — self-contained plugin copy synced from `skills/`
- `examples/`, `benchmark/`, `scripts/`, `spec/`, `docs/`

Scoped instructions live in `packages/cli/AGENTS.md`, `packages/runtime/AGENTS.md`, and `runtimes/AGENTS.md`.

## Commands
- `pnpm prepare` — configure local Git hooks (`core.hooksPath` -> `.githooks`); runs automatically on `pnpm install` outside CI
- `pnpm build` — build `packages/*`
- `pnpm typecheck` — typecheck `packages/*`
- `pnpm test` — build and run Vitest
- `pnpm verify` — fast local development gate (`typecheck`, `test`, `skills:check` including pinned release validation, script unit tests, workflow security check)
- `pnpm verify:full` — comprehensive locally supported gate (`verify`, CLI-scale smoke, maintenance benchmark check, compatibility benchmark tests, runtime size/zero-dep check, lifecycle e2e, public demo test); does not replace cross-OS, Next.js matrix, or native-runtime CI
- `pnpm plugins:sync` / `pnpm skills:sync` — sync `plugins/callsign/skills/` and versioned URLs after editing `skills/`
- `pnpm project:changes --base origin/nightly` — deterministic change projection (risk class, critical paths, required checks)
- `node scripts/check-workflows.mjs` — check GitHub Actions SHA pinning, `permissions:`, and injection safety

Knowledge index, invariant-to-evidence map, and AI-native SDLC governance live in `docs/knowledge/` and `docs/ai-sdlc/`.

## Branches
- `nightly` is staging: branch from it, and open every pull request against it (`--base nightly`), squash-merged.
- `main` is production. It only takes `nightly` promotions (merge commit, never squash) and `hotfix/*`. The release-please PR merges into `nightly`; promoting it to `main` publishes the release. See `RELEASING.md`.

## Invariants
- **Do not skip Git hooks:** `pnpm install` (or manual `pnpm prepare`) configures repository-local `core.hooksPath` to `.githooks`. `.githooks/pre-commit` automatically runs path-scoped checks on staged files (`check-workflows.mjs`, `check-agent-docs.mjs`, `check-plugins.mjs`, `pinned-release.mjs`, and `pnpm typecheck`). Never bypass pre-commit checks with `git commit --no-verify` (`-n`); fix the underlying error instead.
- **Keep agent docs & plugin in sync:** When editing `skills/`, `docs/agents.md`, or `packages/cli/src/agents-snippet.ts`, keep the `callsign:agents-snippet` block identical and run `pnpm skills:sync`.
- **Keep workflows hardened:** Every third-party `uses:` in `.github/workflows/*.yml` and `action.yml` must be pinned to a full 40-char commit SHA. Every workflow must declare top-level `permissions:` and `concurrency:` with group and cancellation policy. Set `timeout-minutes:` on each runner job. Every `actions/checkout` step must set `persist-credentials: false`. Never use `pull_request_target` or interpolate `${{ github.event.* }}` / `github.head_ref` directly into `run:`.
- **Keep versions aligned:** `package.json`, `packages/cli/package.json`, `packages/runtime/package.json`, plugin manifests, and `runtimes/python/` versions must match (managed by release-please + `scripts/check-plugins.mjs`).
- **Maintain determinism:** Error-code assignment, registry diffs, and benchmarks must remain deterministic with no AI model or network calls.
- **Extra review required:** Changes touching security boundaries (`boundary.ts`, `action/`, `.github/workflows/`), registry integrity/schema (`registry.ts`, `spec/schemas/`, `compat/`), identity generation (`ids.ts`, `generate.ts`), or release infrastructure (`release.yml`, `release-please.yml`, `scripts/pack-release.mjs`, `scripts/pinned-release.mjs`) require extra review.
